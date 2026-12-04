//! 状態とエラーの通知（設計書 9章、ワイヤー「状態とエラー」）
use crate::events::Sink;
use crate::model::{Notice, NoticeAction};
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Notices {
    list: Arc<Mutex<Vec<Notice>>>,
    sink: Sink,
}

impl Notices {
    pub fn new(sink: Sink) -> Self {
        Notices { list: Default::default(), sink }
    }

    /// 同じ種類・同じ会議の通知は置き換える
    pub fn raise(&self, kind: &str, meeting_id: Option<&str>, title: &str, body: &str, actions: &[(&str, &str)]) -> Notice {
        self.raise_id(&format!("{kind}:{}", meeting_id.unwrap_or("-")), kind, meeting_id, title, body, actions)
    }

    /// ID を指定して出す（予定の通知など、会議に属さないもの）
    pub fn raise_id(&self, id: &str, kind: &str, meeting_id: Option<&str>, title: &str, body: &str, actions: &[(&str, &str)]) -> Notice {
        let n = Notice {
            id: id.to_string(),
            kind: kind.to_string(),
            meeting_id: meeting_id.map(str::to_string),
            title: title.to_string(),
            body: body.to_string(),
            actions: actions.iter().map(|(id, label)| NoticeAction { id: id.to_string(), label: label.to_string() }).collect(),
        };
        {
            let mut l = self.list.lock().unwrap();
            l.retain(|x| x.id != n.id);
            l.push(n.clone());
        }
        self.sink.emit("notice", serde_json::to_value(&n).unwrap());
        n
    }

    pub fn clear(&self, kind: &str, meeting_id: Option<&str>) {
        let id = format!("{kind}:{}", meeting_id.unwrap_or("-"));
        self.dismiss(&id);
    }

    pub fn dismiss(&self, id: &str) {
        let removed = {
            let mut l = self.list.lock().unwrap();
            let before = l.len();
            l.retain(|x| x.id != id);
            before != l.len()
        };
        if removed {
            // 画面は actions が空・title が空の notice を「消えた」と扱う
            self.sink.emit("notice", serde_json::json!({"id": id, "kind": "dismissed", "meetingId": null, "title": "", "body": "", "actions": []}));
            // 画面は meeting_changed で通知一覧を取り直す（UI の README 参照）
            self.sink.emit("meeting_changed", serde_json::json!({"meetingId": null}));
        }
    }

    pub fn get(&self, id: &str) -> Option<Notice> {
        self.list.lock().unwrap().iter().find(|n| n.id == id).cloned()
    }

    pub fn list(&self) -> Vec<Notice> {
        self.list.lock().unwrap().clone()
    }
}
