//! コアから画面への事件（CONTRACTS.md 3.3）。Tauri では emit、試験では記録する。
use serde_json::Value;
use std::sync::{Arc, Mutex};

pub trait EventSink: Send + Sync {
    fn emit(&self, name: &str, payload: Value);
}

/// 何もしない
pub struct NullSink;
impl EventSink for NullSink {
    fn emit(&self, _name: &str, _payload: Value) {}
}

/// 試験用：事件を記録する
#[derive(Default, Clone)]
pub struct RecordingSink {
    pub events: Arc<Mutex<Vec<(String, Value)>>>,
}
impl EventSink for RecordingSink {
    fn emit(&self, name: &str, payload: Value) {
        self.events.lock().unwrap().push((name.to_string(), payload));
    }
}
impl RecordingSink {
    pub fn named(&self, name: &str) -> Vec<Value> {
        self.events.lock().unwrap().iter().filter(|(n, _)| n == name).map(|(_, v)| v.clone()).collect()
    }
}

pub type Sink = Arc<dyn EventSink>;
