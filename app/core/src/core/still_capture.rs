//! 静止画の選択規則。画面取得や個人データに依存せず試験する。
use serde_json::Value;
use crate::detect::{classify, meeting_window_score, Tier};

#[derive(Default)]
pub(super) struct CaptureSelection {
    meeting: String,
    pub generation: u64,
    pub target: Option<Value>,
    pub needs_pick: bool,
}
impl CaptureSelection {
    pub fn scope(&mut self, meeting: &str) {
        if self.meeting != meeting {
            self.generation += 1;
            self.meeting = meeting.to_owned();
            self.target = None;
            self.needs_pick = false;
        }
    }
    pub fn reconcile(&mut self, list: &[Value]) {
        if let Some(t) = self.target.as_ref() {
            if !list.iter().any(|w| same_window(t, w) && w["onScreen"] == true) {
                self.needs_pick = true;
                self.target = None;
            }
        }
    }
    pub fn clear(&mut self) {
        self.generation += 1;
        self.meeting.clear();
        self.target = None;
        self.needs_pick = false;
    }
}

pub(super) fn same_window(a: &Value, b: &Value) -> bool {
    a["kind"] == b["kind"] && a["id"] == b["id"] && a["bundleId"] == b["bundleId"]
}

pub(super) fn select(list: &[Value], audio: Option<&str>, attached: Option<&str>, url: Option<&str>) -> Option<Value> {
    // 未録音・開始直後で実際の音声対象がまだ決まっていない間は手動選択する。
    let audio = audio?;
    let service = url.and_then(|u| u.strip_prefix("https://")).and_then(|u| {
        let h = u.split('/').next()?.split(':').next()?;
        if h == "meet.google.com" { Some("meet") }
        else if h == "zoom.us" || h.ends_with(".zoom.us") { Some("zoom") }
        else if h == "teams.microsoft.com" || h == "teams.live.com" { Some("teams") }
        else { None }
    });
    let candidates: Vec<_> = list.iter().filter(|t| {
        if t["kind"] != "window" || t["onScreen"] != true { return false; }
        let bundle = t["bundleId"].as_str().unwrap_or("");
        let c = classify(bundle, t["app"].as_str().unwrap_or(""));
        if c.label != audio && c.browser != Some(audio) { return false; }
        if let Some(a) = attached { if classify(a, "").label != c.label { return false; } }
        let title = t["title"].as_str().unwrap_or("");
        if c.tier == Tier::Meeting || c.tier == Tier::Chat {
            return service.map_or(true, |s| s == c.key) && meeting_window_score(&c.key, title) > 0;
        }
        if c.tier != Tier::Browser { return false; }
        let title = title.to_lowercase();
        // ブラウザの任意の「会議」という題名には頼らない。サービスが分からなければ選択を求める。
        let token = url.and_then(|u| u.split('?').next()).and_then(|u| u.trim_end_matches('/').rsplit('/').next());
        if !token.map_or(false, |id| id.len() >= 6 && title.contains(&id.to_lowercase())) { return false; }
        match service {
            Some("meet") => title.contains("meet"),
            Some("zoom") => title.contains("zoom") && (title.contains("meeting") || title.contains("ミーティング")),
            Some("teams") => title.contains("teams") && (title.contains("meeting") || title.contains("会議")),
            _ => false,
        }
    }).collect();
    if candidates.len() == 1 { Some(candidates[0].clone()) } else { None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn win(id: i32, bundle: &str, title: &str, visible: bool) -> Value {
        json!({"kind":"window", "id":id, "bundleId":bundle, "title":title, "onScreen":visible})
    }
    #[test]
    fn scope_does_not_carry_manual_selection() {
        let mut s = CaptureSelection::default(); s.scope("one"); s.target = Some(json!({"id":1}));
        s.scope("two"); assert!(s.target.is_none());
        s.target = Some(json!({"id":2})); s.clear(); s.scope("two"); assert!(s.target.is_none());
    }
    #[test]
    fn missing_manual_window_requires_pick_even_if_another_is_available() {
        let mut s = CaptureSelection::default();
        s.scope("one"); s.target = Some(win(1,"us.zoom.xos","Zoom Meeting",true));
        s.reconcile(&[win(2,"us.zoom.xos","Zoom Meeting",true)]);
        assert!(s.target.is_none()); assert!(s.needs_pick);
        s.reconcile(&[win(1,"us.zoom.xos","Zoom Meeting",true)]);
        assert!(s.needs_pick);
    }
    #[test]
    fn missing_auto_window_also_requires_pick() {
        let mut s = CaptureSelection::default();
        s.scope("one");
        let mut target = win(1, "us.zoom.xos", "Zoom Meeting", true);
        target["auto"] = json!(true);
        s.target = Some(target);
        s.reconcile(&[win(2, "us.zoom.xos", "Zoom Meeting", true)]);
        assert!(s.target.is_none());
        assert!(s.needs_pick);
        s.reconcile(&[win(1, "us.zoom.xos", "Zoom Meeting", true)]);
        assert!(s.needs_pick);
    }
    #[test]
    fn window_id_reused_by_another_app_is_not_the_manual_target() {
        assert!(!same_window(&win(1,"us.zoom.xos","Zoom Meeting",true), &win(1,"com.google.Chrome","Meet",true)));
    }
    #[test]
    fn excludes_home_chat_hidden_and_unrelated_browser() {
        let list = vec![win(1,"us.zoom.xos","Zoom Workplace",true), win(2,"com.microsoft.teams2","Chat | Microsoft Teams",true), win(3,"com.google.Chrome","Meet",false), win(4,"com.microsoft.edgemac","Meet",true)];
        assert!(select(&list,Some("Zoom"),None,None).is_none());
        assert!(select(&list,Some("Microsoft Teams"),None,None).is_none());
        assert!(select(&list,Some("Google Chrome"),None,Some("https://meet.google.com/abc-defg-hij")).is_none());
    }
    #[test]
    fn same_service_different_meeting_is_not_selected() {
        assert!(select(&[win(1,"com.google.Chrome","Meet - other-code",true)], Some("Google Chrome"), None, Some("https://meet.google.com/abc-defg-hij")).is_none());
        assert!(select(&[win(1,"us.zoom.xos","Zoom Meeting",true)], Some("Zoom"), None, Some("https://meet.google.com/abc-defg-hij")).is_none());
    }
    #[test]
    fn requires_unique_consistent_target() {
        let a = win(1,"com.google.Chrome","Meet - abc-defg-hij",true);
        let u = Some("https://meet.google.com/abc-defg-hij");
        assert!(select(&[a.clone()],None,None,u).is_none());
        assert!(select(&[a.clone()],Some("Google Chrome"),Some("us.zoom.xos"),u).is_none());
        assert!(select(&[a.clone(),win(2,"com.google.Chrome","Meet - abc-defg-hij",true)],Some("Google Chrome"),None,u).is_none());
        assert_eq!(select(&[a],Some("Google Chrome"),None,u).unwrap()["id"],1);
    }
}
