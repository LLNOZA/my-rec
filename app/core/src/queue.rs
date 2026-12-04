//! 送信キュー（設計書 5.5、9章）。区間をエンジンに送り、発言として確定する。
//! 失敗しても区間は消えず、再送しても ID で upsert するので重複しない。
use crate::clock;
use crate::db::{Db, SegmentRow};
use crate::echo;
use crate::engine::{Engine, EngineError};
use crate::events::Sink;
use crate::model::*;
use crate::notices::Notices;
use serde_json::json;
use std::collections::HashMap;
use std::path::Path;

/// 17.34 ボットの録音の発言が、ライブの字幕と「重なる」とみなす前後の余裕（録音とライブの時刻のずれ）
const BOT_REPLACE_MARGIN_MS: i64 = 500;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio::sync::Notify;

pub const MAX_INFLIGHT: usize = 6;

/// 17.32 Mac の音声認識が固まったときに呼ぶ（補助プロセスを起動し直す）
pub type StallHook = Arc<dyn Fn() + Send + Sync>;

pub struct Queue {
    pub db: Db,
    pub sink: Sink,
    pub notices: Notices,
    pub notify: Arc<Notify>,
    pub engines: RwLock<HashMap<&'static str, Arc<dyn Engine>>>,
    pub settings: Arc<RwLock<Settings>>,
    inflight: HashMap<&'static str, Arc<AtomicUsize>>,
    mac_timeouts: Mutex<Vec<std::time::Instant>>,
    stall_hook: RwLock<Option<StallHook>>,
}

fn key(e: EngineId) -> &'static str {
    e.as_str()
}

impl Queue {
    pub fn new(db: Db, sink: Sink, notices: Notices, settings: Arc<RwLock<Settings>>) -> Arc<Queue> {
        let mut inflight = HashMap::new();
        inflight.insert("mac", Arc::new(AtomicUsize::new(0)));
        inflight.insert("openai", Arc::new(AtomicUsize::new(0)));
        Arc::new(Queue { db, sink, notices, notify: Arc::new(Notify::new()), engines: RwLock::new(HashMap::new()), settings, inflight, mac_timeouts: Mutex::new(Vec::new()), stall_hook: RwLock::new(None) })
    }

    pub fn set_engine(&self, id: EngineId, e: Option<Arc<dyn Engine>>) {
        let mut m = self.engines.write().unwrap();
        match e {
            Some(e) => {
                m.insert(key(id), e);
            }
            None => {
                m.remove(key(id));
            }
        }
        drop(m);
        self.notify.notify_one();
    }

    pub fn set_stall_hook(&self, h: StallHook) {
        *self.stall_hook.write().unwrap() = Some(h);
    }

    pub fn has_engine(&self, id: EngineId) -> bool {
        self.engines.read().unwrap().contains_key(key(id))
    }

    /// キューを回し続ける（tokio のタスクとして起動する）
    pub async fn run(self: Arc<Self>) {
        loop {
            self.pump();
            tokio::select! {
                _ = self.notify.notified() => {},
                _ = tokio::time::sleep(Duration::from_millis(500)) => {},
            }
        }
    }

    /// 空いている枠の数だけ区間を取り出して送る
    pub fn pump(self: &Arc<Self>) {
        for id in [EngineId::Mac, EngineId::Openai] {
            let Some(engine) = self.engines.read().unwrap().get(key(id)).cloned() else { continue };
            let counter = self.inflight[key(id)].clone();
            let free = MAX_INFLIGHT.saturating_sub(counter.load(Ordering::SeqCst));
            if free == 0 {
                continue;
            }
            let segs = match self.db.claim_segments(id, clock::wall_ms(), free) {
                Ok(s) => s,
                Err(e) => {
                    crate::alog!("claim: {e}");
                    continue;
                }
            };
            for seg in segs {
                counter.fetch_add(1, Ordering::SeqCst);
                let q = self.clone();
                let engine = engine.clone();
                let counter = counter.clone();
                crate::rt::spawn(async move {
                    let lang = q.settings.read().unwrap().language.clone();
                    let r = engine.transcribe(Path::new(&seg.wav_path), &lang).await;
                    q.finish(&seg, r);
                    counter.fetch_sub(1, Ordering::SeqCst);
                    q.notify.notify_one();
                });
            }
        }
    }

    fn emit_pending(&self, meeting_id: &str) {
        if let Ok(n) = self.db.pending_count(meeting_id) {
            self.sink.emit("queue", json!({"meetingId": meeting_id, "pending": n}));
        }
    }

    pub fn finish(&self, seg: &SegmentRow, r: Result<crate::engine::Transcript, EngineError>) {
        match r {
            Ok(t) => {
                if let Err(e) = self.complete(seg, &t.text, &t.engine) {
                    crate::alog!("complete {}: {e}", seg.id);
                    let _ = self.db.segment_retry(&seg.id, &e.to_string(), clock::wall_ms() + 2000);
                }
                if seg.engine == EngineId::Openai {
                    self.notices.clear("openai_key", None);
                }
            }
            Err(EngineError::Retryable { message, retry_after }) => {
                // 17.32 Mac の音声認識が答えない（120 秒で打ち切り）が 5 分で 3 回：固まったとみなし、補助プロセスを起動し直す
                if seg.engine == EngineId::Mac && message.contains("helper timeout (transcribe)") {
                    let stalled = {
                        let mut t = self.mac_timeouts.lock().unwrap();
                        let now = std::time::Instant::now();
                        t.retain(|x| now.duration_since(*x) < Duration::from_secs(300));
                        t.push(now);
                        let s = t.len() >= 3;
                        if s {
                            t.clear();
                        }
                        s
                    };
                    if stalled {
                        crate::alog!("queue: mac engine stalled (3 timeouts in 5 min); restarting helper");
                        if let Some(h) = self.stall_hook.read().unwrap().clone() {
                            h();
                        }
                    }
                }
                let backoff = retry_after.unwrap_or_else(|| Duration::from_secs((1u64 << seg.attempts.min(6)).min(60)));
                let _ = self.db.segment_retry(&seg.id, &message, clock::wall_ms() + backoff.as_millis() as i64);
            }
            Err(EngineError::Fatal { message }) => {
                let _ = self.db.segment_hold(&seg.id, &message);
                self.on_fatal(seg, &message);
            }
        }
        self.emit_pending(&seg.meeting_id);
    }

    fn on_fatal(&self, seg: &SegmentRow, message: &str) {
        match seg.engine {
            EngineId::Mac => {
                let fallback = self.settings.read().unwrap().fallback_to_openai;
                if fallback && self.has_engine(EngineId::Openai) {
                    let _ = self.db.release_held(Some(&seg.meeting_id), EngineId::Openai);
                    self.notify.notify_one();
                    return;
                }
                self.notices.raise(
                    "engine_unavailable",
                    Some(&seg.meeting_id),
                    "Mac 内蔵の音声認識が使えません",
                    &format!("日本語の音声モデルが入っていないか、音声認識が許可されていません。OpenAI に切り替えて続けられます。（{message}）"),
                    &[("use_openai", "OpenAI で続ける"), ("open_settings", "設定を開く")],
                );
            }
            EngineId::Openai => {
                self.notices.raise(
                    "openai_key",
                    Some(&seg.meeting_id),
                    "API キーを確認してください",
                    &format!("OpenAI に送れませんでした。区間は保存してあり、キーを直すと送り直します。（{message}）"),
                    &[("open_settings", "設定を開く")],
                );
            }
        }
    }

    /// 文字になった区間を発言として確定する。回り込みの判定もここで行う
    pub fn complete(&self, seg: &SegmentRow, text: &str, engine: &str) -> anyhow::Result<()> {
        // 17.14：前に AI が見つけた聞き間違いは、ここで直してから出す
        let fixed = {
            let s = self.settings.read().unwrap();
            if s.learned_fixes.is_empty() { text.trim().to_string() } else { crate::core::apply_learned(text.trim(), &s.learned_fixes, &s.vocabulary) }
        };
        let text = fixed.as_str();
        // 句読点だけ（「。」など）は、雑音や小さな声を認識しただけなので発言にしない
        if text.is_empty() || !text.chars().any(char::is_alphanumeric) {
            // 雑音だけの区間：発言は作らない
            self.db.segment_done(&seg.id)?;
            let _ = std::fs::remove_file(&seg.wav_path);
            return Ok(());
        }
        let speaker = seg.track.speaker();
        let mut hidden = None;
        let mut also_hide: Vec<(String, &str)> = vec![];
        let from_bot = crate::core::is_bot_segment(&seg.id);
        if from_bot {
            // 17.34 ボットの録音から文字になった発言：時間が重なるライブの字幕（自分・相手とも）を置き換えとして隠す
            for sp in [Speaker::Me, Speaker::Browser] {
                for u in self.db.overlapping(&seg.meeting_id, sp, seg.start_ms, seg.end_ms, BOT_REPLACE_MARGIN_MS)? {
                    if !u.hidden && !crate::core::is_bot_segment(&u.id) {
                        also_hide.push((u.id, "bot"));
                    }
                }
            }
        } else { match speaker {
            Speaker::Me => {
                for b in self.db.overlapping(&seg.meeting_id, Speaker::Browser, seg.start_ms, seg.end_ms, echo::MARGIN_MS)? {
                    if echo::is_echo(text, &b.text) {
                        hidden = Some("echo");
                        break;
                    }
                }
            }
            Speaker::Browser => {
                for m in self.db.overlapping(&seg.meeting_id, Speaker::Me, seg.start_ms, seg.end_ms, echo::MARGIN_MS)? {
                    if !m.hidden && m.revision == 0 && echo::is_echo(&m.text, text) {
                        also_hide.push((m.id, "echo"));
                    }
                }
            }
        } }
        let u = Utterance {
            id: seg.id.clone(),
            meeting_id: seg.meeting_id.clone(),
            speaker,
            start_ms: seg.start_ms,
            end_ms: seg.end_ms,
            text: text.to_string(),
            engine: engine.to_string(),
            finalized_at: clock::utc_now(),
            revision: 0,
            hidden: hidden.is_some(),
        };
        let saved = self.db.upsert_utterance(&u, hidden)?;
        self.db.segment_done(&seg.id)?;
        let _ = std::fs::remove_file(&seg.wav_path);
        self.sink.emit("utterance", serde_json::to_value(&saved)?);
        for (id, reason) in also_hide {
            if let Some(h) = self.db.set_hidden(&id, Some(reason))? {
                self.sink.emit("utterance", serde_json::to_value(&h)?);
            }
        }
        // 回り込みが1会議で3回以上 → イヤホンを案内する
        if self.db.echo_count(&seg.meeting_id)? >= 3 {
            self.notices.raise(
                "echo",
                Some(&seg.meeting_id),
                "相手の声がマイクに入っています",
                "スピーカーの音がマイクに回り込んでいる可能性があります。イヤホンを使うと字幕の重複を防げます。",
                &[("dismiss", "閉じる")],
            );
        }
        Ok(())
    }
}
