//! 音声ヘルパー（Swift の別プロセス）との通信（CONTRACTS.md 2）。JSON Lines。
use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot};

pub struct HelperClient {
    next: AtomicU64,
    stdin: mpsc::UnboundedSender<String>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, HelperError>>>>>,
    events: Mutex<Option<mpsc::UnboundedReceiver<Value>>>,
    pub ready: Value,
    _child: Mutex<Option<Child>>,
}

#[derive(Debug, Clone)]
pub struct HelperError {
    pub kind: String,
    pub message: String,
}
impl std::fmt::Display for HelperError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.kind, self.message)
    }
}

impl HelperClient {
    /// ヘルパーを起動し、ready を待つ
    pub async fn spawn(exe: &Path) -> Result<Arc<HelperClient>> {
        Self::spawn_with(exe, &[]).await
    }

    /// 環境変数を足して起動する（画面のキャプチャ用：MYREC_HELPER_NO_DISCLAIM で myrec 本体の許可で動かす）
    pub async fn spawn_with(exe: &Path, envs: &[(&str, &str)]) -> Result<Arc<HelperClient>> {
        let mut cmd = Command::new(exe);
        for (k, v) in envs {
            cmd.env(k, v);
        }
        let mut child = cmd
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .with_context(|| format!("spawn helper {}", exe.display()))?;
        let stdout = child.stdout.take().context("helper stdout")?;
        let stderr = child.stderr.take().context("helper stderr")?;
        let mut stdin = child.stdin.take().context("helper stdin")?;

        let (in_tx, mut in_rx) = mpsc::unbounded_channel::<String>();
        crate::rt::spawn(async move {
            while let Some(line) = in_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });
        crate::rt::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                crate::alog!("[helper] {l}");
            }
        });

        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, HelperError>>>>> = Default::default();
        let (ev_tx, ev_rx) = mpsc::unbounded_channel::<Value>();
        let (ready_tx, ready_rx) = oneshot::channel::<Value>();
        let p2 = pending.clone();
        crate::rt::spawn(async move {
            let mut ready_tx = Some(ready_tx);
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                let Ok(v) = serde_json::from_str::<Value>(&l) else {
                    crate::alog!("[helper] bad line: {}", l.chars().take(200).collect::<String>());
                    continue;
                };
                match v.get("t").and_then(Value::as_str) {
                    Some("ready") => {
                        if let Some(tx) = ready_tx.take() {
                            let _ = tx.send(v);
                        }
                    }
                    Some("ack") | Some("error") => {
                        let id = v.get("id").and_then(Value::as_str).unwrap_or_default().to_string();
                        let tx = p2.lock().unwrap().remove(&id);
                        if let Some(tx) = tx {
                            let r = if v["t"] == "ack" {
                                Ok(v)
                            } else {
                                Err(HelperError {
                                    kind: v.get("kind").and_then(Value::as_str).unwrap_or("retryable").into(),
                                    message: v.get("message").and_then(Value::as_str).unwrap_or("").into(),
                                })
                            };
                            let _ = tx.send(r);
                        }
                    }
                    // log 事件は同じ文が stderr にも出る（上で記録している）ので、ここでは書かない
                    Some("log") => {}
                    _ => {
                        let _ = ev_tx.send(v);
                    }
                }
            }
            // 終了：待っている命令をすべて失敗にする
            for (_, tx) in p2.lock().unwrap().drain() {
                let _ = tx.send(Err(HelperError { kind: "retryable".into(), message: "helper exited".into() }));
            }
            let _ = ev_tx.send(json!({"t":"helper_exited"}));
        });

        let ready = tokio::time::timeout(Duration::from_secs(10), ready_rx).await.map_err(|_| anyhow!("helper did not become ready"))??;
        Ok(Arc::new(HelperClient {
            next: AtomicU64::new(1),
            stdin: in_tx,
            pending,
            events: Mutex::new(Some(ev_rx)),
            ready,
            _child: Mutex::new(Some(child)),
        }))
    }

    /// 事件（audio・track_state など）の受け口。1回だけ取り出せる
    /// 17.32 補助プロセスを止める（音声認識が固まったとき。止まると helper_exited が来て、起動し直す）
    pub fn kill(&self) {
        if let Some(c) = self._child.lock().unwrap().as_mut() {
            let _ = c.start_kill();
        }
    }

    pub fn take_events(&self) -> Option<mpsc::UnboundedReceiver<Value>> {
        self.events.lock().unwrap().take()
    }

    pub async fn call(&self, cmd: &str, mut args: Value, timeout: Duration) -> Result<Value, HelperError> {
        let id = self.next.fetch_add(1, Ordering::Relaxed).to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id.clone(), tx);
        if !args.is_object() {
            args = json!({});
        }
        args["id"] = json!(id);
        args["cmd"] = json!(cmd);
        if self.stdin.send(args.to_string()).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err(HelperError { kind: "retryable".into(), message: "helper not running".into() });
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(HelperError { kind: "retryable".into(), message: "helper dropped request".into() }),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(HelperError { kind: "retryable".into(), message: format!("helper timeout ({cmd})") })
            }
        }
    }

    pub fn analyzer_available(&self) -> bool {
        self.ready.get("analyzer_available").and_then(Value::as_bool).unwrap_or(false)
    }
}
