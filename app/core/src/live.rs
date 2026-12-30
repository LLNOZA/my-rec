//! 会議中の同期（CONTRACTS.md 17.11）：画面に出す出来事のうち会議の中身に関わるものを、
//! 同じアカウントのほかの端末へすぐ流す（POST /v1/live/:id → サーバーが WebSocket で配る）。
//! ほかの端末から届いた変化は手元の会議に取り込み、画面に知らせる（流し返さないよう `_remote` の印を付ける）。
use crate::events::{EventSink, Sink};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

/// (会議 ID, 種類, 中身)
pub type LiveItem = (String, String, Value);

/// 本物の Sink の前に挟む。会議の中身に関わる事件を、流す列にも入れる
pub struct LiveSink {
    inner: Sink,
    tx: Mutex<Option<mpsc::UnboundedSender<LiveItem>>>,
}

impl LiveSink {
    pub fn new(inner: Sink) -> Arc<LiveSink> {
        Arc::new(LiveSink { inner, tx: Mutex::new(None) })
    }
    pub fn set_sender(&self, tx: mpsc::UnboundedSender<LiveItem>) {
        *self.tx.lock().unwrap() = Some(tx);
    }
}

/// 画面の事件 → 流す (種類, 中身)。流さないものは None
pub fn to_live(name: &str, p: &Value) -> Option<(String, String, Value)> {
    if p.get("_remote").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    let mid = p.get("meetingId").and_then(Value::as_str)?.to_string();
    match name {
        "utterance" => {
            // 共有窓用の識別情報・表示可否はこの Mac の中でだけ使う。
            let mut data = p.clone();
            if let Some(fields) = data.as_object_mut() {
                for key in ["runId", "sourceLocale", "captionEligible"] {
                    fields.remove(key);
                }
            }
            Some((mid, "utterance".into(), data))
        }
        "extra_changed" => Some((mid, "extra".into(), json!({"key": p["key"], "value": p["value"]}))),
        "issues_changed" => Some((mid, "extra".into(), json!({"key": "issues", "value": p["issues"]}))),
        "captures_changed" => Some((mid, "extra".into(), json!({"key": "captures", "value": p["captures"]}))),
        "highlights_changed" => Some((mid, "extra".into(), json!({"key": "highlights", "value": p["highlights"]}))),
        "title_changed" => Some((mid, "title".into(), json!({"title": p["title"]}))),
        "status_changed" => Some((mid, "status".into(), json!({"status": p["status"], "endedAt": p["endedAt"]}))),
        "run_state" => Some((mid, "run".into(), p["run"].clone())),
        "speaking" => Some((mid, "speaking".into(), json!({"speaker": p["speaker"], "active": p["active"]}))),
        "gap" => Some((mid, "gap".into(), p["gap"].clone())),
        _ => None,
    }
}

impl EventSink for LiveSink {
    fn emit(&self, name: &str, payload: Value) {
        if let Some(item) = to_live(name, &payload) {
            if let Some(tx) = self.tx.lock().unwrap().as_ref() {
                let _ = tx.send(item);
            }
        }
        self.inner.emit(name, payload);
    }
}

/// 端末の ID（流した変化が自分のものか見分ける）。データのフォルダに 1 度だけ作る
pub fn device_id(data_dir: &std::path::Path) -> String {
    let p = data_dir.join("device-id");
    if let Ok(s) = std::fs::read_to_string(&p) {
        let s = s.trim().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    let id = format!("mac-{}", crate::clock::new_id());
    let _ = std::fs::create_dir_all(data_dir);
    let _ = std::fs::write(&p, &id);
    id
}
