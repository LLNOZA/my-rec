//! 会議の見張り（CONTRACTS.md 17.13）：detect の決めたことを、右上の知らせ・記録の開始と停止につなぐ
use super::*;
use crate::detect::{Action, Ctx, Prompt, UrlCheck};

/// タブを調べられるブラウザ（ヘルパーの supportedURLBrowsers と同じ）
const URL_BROWSERS: &[&str] = &["Google Chrome", "Microsoft Edge", "Arc", "Safari"];
/// 「終わったようです」から自動で止めるまで
const END_COUNTDOWN_S: u64 = 20;
/// 「自動で記録」で、始めるまでの猶予
const AUTO_COUNTDOWN_S: u64 = 5;
/// 始まりの知らせを出しておく時間（ホバー中は画面側で延ばす）
const START_SHOW_S: u64 = 15;

/// 会議 URL の比べる部分（Meet の会議コード、それ以外は ? と # を除いた URL）
fn meeting_key(u: &str) -> String {
    let u = u.trim().to_ascii_lowercase();
    let u = u.split(['?', '#']).next().unwrap_or("").trim_end_matches('/').to_string();
    match u.strip_prefix("https://meet.google.com/") {
        Some(code) => code.split('/').next().unwrap_or("").to_string(),
        None => u,
    }
}

/// いま始まった会議に当たる予定：開始の 15 分前から終わりまで、開始が 10 分後まで。URL が同じものを先に
pub(crate) fn match_event(evs: &[CalendarEvent], now: chrono::DateTime<chrono::Utc>, url: Option<&str>) -> Option<CalendarEvent> {
    let parse = |s: &str| chrono::DateTime::parse_from_rfc3339(s).ok().map(|d| d.with_timezone(&chrono::Utc));
    let mut cands: Vec<(&CalendarEvent, i64)> = evs
        .iter()
        .filter_map(|e| {
            let (st, en) = (parse(&e.start)?, parse(&e.end)?);
            let to_start = (st - now).num_seconds();
            (to_start <= 600 && now <= en && (now - st).num_seconds() <= 4 * 3600 && to_start >= -(en - st).num_seconds().max(900)).then_some((e, to_start.abs()))
        })
        .collect();
    if let Some(u) = url {
        let k = meeting_key(u);
        if let Some((e, _)) = cands.iter().find(|(e, _)| e.url.as_deref().is_some_and(|x| meeting_key(x) == k)) {
            return Some((*e).clone());
        }
        // URL が別の会議を指す予定は除く
        cands.retain(|(e, _)| e.url.is_none());
    }
    cands.sort_by_key(|(_, d)| *d);
    cands.first().map(|(e, _)| (*e).clone())
}

fn prompt_title(kind: &str) -> &'static str {
    match kind {
        "huddle" => "ハドルが始まったようです",
        "call" => "通話が始まったようです",
        _ => "会議が始まったようです",
    }
}

impl Core {
    fn now_ms(&self) -> u64 {
        self.t0.elapsed().as_millis() as u64
    }

    pub(super) fn set_call_prompt(&self, p: Option<CallPrompt>) {
        let payload = p.as_ref().map(|p| p.payload.clone()).unwrap_or(Value::Null);
        *self.call_prompt.lock().unwrap() = p;
        self.sink.emit("call_prompt", payload);
    }

    /// 画面（右上の窓）が開いたときに、今の知らせを取る
    pub fn call_prompt_state(&self) -> Value {
        self.call_prompt.lock().unwrap().as_ref().map(|p| p.payload.clone()).unwrap_or(Value::Null)
    }

    /// 17.21 会議の 3 分前：右上に「参加する・参加して記録する・ボットを呼ぶ」。会議の見張りの知らせが出ていれば出さない
    pub(crate) fn show_join_prompt(&self, e: &CalendarEvent, secs: i64) {
        if self.call_prompt.lock().unwrap().as_ref().is_some_and(|p| p.kind != "join") {
            return;
        }
        let Ok(st) = chrono::DateTime::parse_from_rfc3339(&e.start) else { return };
        let time = st.with_timezone(&chrono::Local).format("%H:%M");
        let mins = ((secs + 59) / 60).max(1);
        let id = clock::new_id();
        let payload = json!({
            "id": id, "type": "join", "title": "まもなく会議が始まります",
            "body": format!("{time}「{}」（あと {mins} 分）", e.title),
            "url": e.url, "eventId": e.id, "bundle": "",
            "event": {"id": e.id, "title": e.title, "start": e.start, "end": e.end},
            "showFor": 240,
        });
        self.set_call_prompt(Some(CallPrompt { id, kind: "join", detect: None, event: Some(e.clone()), payload }));
    }

    pub(crate) async fn detect_tick(self: &Arc<Self>) {
        let (enabled, modes) = {
            let s = self.settings.read().unwrap();
            (s.detect_enabled, s.detect_modes.clone())
        };
        if !enabled {
            return;
        }
        let apps = self.call_apps.lock().unwrap().clone();
        let recording = self.has_open_meeting();
        let now = self.now_ms();
        let acts = self.call_detect.lock().unwrap().observe(now, &apps, &Ctx { recording, modes: &modes });
        for a in acts {
            self.on_detect(a).await;
        }
    }

    async fn on_detect(self: &Arc<Self>, a: Action) {
        match a {
            Action::CheckUrl { bundle, browser } => {
                if !URL_BROWSERS.contains(&browser) {
                    self.call_detect.lock().unwrap().url_checked(&bundle, UrlCheck::Unavailable);
                    return;
                }
                let Some(h) = self.helper() else { return };
                let me = self.clone();
                crate::rt::spawn(async move {
                    let r = match h.call("find_meeting_url", json!({"browser": browser}), Duration::from_secs(15)).await {
                        Ok(v) => match v["url"].as_str() {
                            Some(u) => UrlCheck::Found(u.to_string()),
                            None if v["reason"].as_str().is_some_and(|r| r.contains("not authorized") || r.contains("applescript")) => UrlCheck::Unavailable,
                            None => UrlCheck::NotFound,
                        },
                        Err(_) => UrlCheck::Unavailable,
                    };
                    crate::alog!("detect: {browser} meeting tab {r:?}");
                    me.call_detect.lock().unwrap().url_checked(&bundle, r);
                });
            }
            Action::Prompt(p) => {
                crate::alog!("detect: prompt {} ({}) url={:?} auto={}", p.app, p.bundle, p.url, p.auto);
                let calendar = self.settings.read().unwrap().calendar_enabled;
                let mut evs: Vec<CalendarEvent> = vec![];
                if calendar {
                    evs = self.list_upcoming_events().await;
                    if evs.is_empty() {
                        evs = self.events_cache.lock().unwrap().values().cloned().collect();
                    }
                }
                let ev = match_event(&evs, chrono::Utc::now(), p.url.as_deref());
                let title = prompt_title(p.kind);
                let body = match (&p.browser, &p.url) {
                    (Some(_), Some(u)) if u.contains("meet.google.com") => format!("{} で Google Meet に参加しています", p.app),
                    (Some(_), Some(u)) if u.contains("zoom.us") => format!("{} で Zoom に参加しています", p.app),
                    (Some(_), Some(u)) if u.contains("teams.") => format!("{} で Teams に参加しています", p.app),
                    (Some(_), Some(_)) => format!("{} で会議に参加しています", p.app),
                    _ => format!("{} がマイクを使っています", p.app),
                };
                let id = clock::new_id();
                let payload = json!({
                    "id": id, "type": "start", "title": title, "body": body,
                    "app": p.app, "key": p.key, "bundle": p.bundle, "url": p.url,
                    "event": ev.as_ref().map(|e| json!({"id": e.id, "title": e.title, "start": e.start, "end": e.end})),
                    "auto": p.auto, "countdown": if p.auto { AUTO_COUNTDOWN_S } else { 0 }, "showFor": START_SHOW_S,
                });
                self.set_call_prompt(Some(CallPrompt { id, kind: "start", detect: Some(p), event: ev, payload }));
            }
            Action::Ended { bundle, app } => {
                let mode = self.settings.read().unwrap().detect_end.clone();
                let Some(mid) = self.active_meeting() else { return };
                crate::alog!("detect: {app} ({bundle}) seems ended; mode={mode}");
                match mode.as_str() {
                    "off" => {}
                    "auto" => {
                        let _ = self.stop_transcription(&mid).await;
                        self.notices.raise("call_ended", Some(&mid), "会議が終わったようなので記録を止めました", &format!("{app} がマイクを使い終えたためです。"), &[("dismiss", "閉じる")]);
                    }
                    _ => {
                        let id = clock::new_id();
                        let payload = json!({
                            "id": id, "type": "end", "title": "会議が終わったようです",
                            "body": format!("{app} がマイクを使い終えました。記録を止めますか？"),
                            "app": app, "bundle": bundle, "meetingId": mid, "countdown": END_COUNTDOWN_S,
                        });
                        self.set_call_prompt(Some(CallPrompt { id, kind: "end", detect: None, event: None, payload }));
                    }
                }
            }
            Action::Close { bundle } => {
                let cur = self.call_prompt.lock().unwrap().as_ref().map(|p| (p.kind, p.payload["bundle"].as_str() == Some(bundle.as_str())));
                if let Some((_, true)) = cur {
                    self.set_call_prompt(None);
                }
            }
        }
    }

    /// 右上の知らせのボタン。id が今の知らせと違えば（もう下げた）何もしない
    pub async fn call_prompt_action(self: &Arc<Self>, id: &str, action: &str) -> Result<()> {
        let cur = self.call_prompt.lock().unwrap().clone();
        let Some(cur) = cur.filter(|c| c.id == id) else { return Ok(()) };
        let bundle = cur.payload["bundle"].as_str().unwrap_or("").to_string();
        let key = cur.payload["key"].as_str().unwrap_or("").to_string();
        match action {
            "start" | "auto_app" => {
                if action == "auto_app" {
                    self.set_detect_mode(&key, "auto")?;
                }
                self.call_detect.lock().unwrap().closed(&bundle);
                let Some(p) = cur.detect.clone() else { return Ok(()) };
                self.set_call_prompt(None);
                if let Err(e) = self.start_from_detect(&p, cur.event.as_ref()).await {
                    crate::alog!("detect: start failed: {e:#}");
                    let id = clock::new_id();
                    let payload = json!({"id": id, "type": "error", "title": "記録を始められませんでした", "body": format!("{e:#}")});
                    self.set_call_prompt(Some(CallPrompt { id, kind: "error", detect: None, event: None, payload }));
                    return Err(e);
                }
            }
            "dismiss" | "timeout" => {
                if cur.kind == "start" {
                    self.call_detect.lock().unwrap().closed(&bundle);
                }
                self.set_call_prompt(None);
            }
            "mute_app" => {
                self.set_detect_mode(&key, "off")?;
                self.call_detect.lock().unwrap().closed(&bundle);
                self.set_call_prompt(None);
            }
            "stop" => {
                self.set_call_prompt(None);
                if let Some(m) = self.active_meeting() {
                    self.stop_transcription(&m).await?;
                }
            }
            "keep" => self.set_call_prompt(None),
            // 17.21 参加の知らせ：URL を開くのは画面側（main.rs）。ここでは記録・ボットを始める
            "join" => self.set_call_prompt(None),
            "join_record" | "join_bot" => {
                self.set_call_prompt(None);
                let Some(ev) = cur.event.clone() else { return Ok(()) };
                self.cache_event(ev.clone());
                self.start_from_event(&ev.id, action == "join_record", action == "join_bot").await?;
            }
            _ => bail!("unknown action: {action}"),
        }
        Ok(())
    }

    fn set_detect_mode(self: &Arc<Self>, key: &str, mode: &str) -> Result<()> {
        if key.is_empty() {
            return Ok(());
        }
        let mut s = self.get_settings();
        s.detect_modes.insert(key.to_string(), mode.to_string());
        self.save_settings(s)?;
        self.sink.emit("settings_changed", json!({}));
        Ok(())
    }

    /// 見つけた会議を記録する：予定があればその名前と参加者で会議を作り、相手の音はそのアプリから取る
    async fn start_from_detect(self: &Arc<Self>, p: &Prompt, ev: Option<&CalendarEvent>) -> Result<Meeting> {
        if self.active_meeting().is_some() {
            bail!("すでに記録しています");
        }
        let url = p.url.as_deref().or(ev.and_then(|e| e.url.as_deref()));
        let m = self.create_meeting(ev.map(|e| e.title.as_str()), url)?;
        if let Some(e) = ev {
            self.attach_attendees(&m.id, &e.attendees);
            self.apply_event_prep(&m.id, e).await;
            self.link_event(&m.id, e);
            self.notices.dismiss(&format!("upcoming:{}", e.id));
        }
        let target = match p.browser {
            Some(name) => (name.to_string(), vec![], true),
            None => (p.app.clone(), p.capture.clone(), false),
        };
        *self.capture_override.lock().unwrap() = Some(target);
        if let Err(e) = self.start_transcription(&m.id, None).await {
            self.capture_override.lock().unwrap().take();
            return Err(e);
        }
        self.call_detect.lock().unwrap().attach(&p.bundle);
        crate::alog!("detect: recording {} from {}", m.id, p.app);
        Ok(m)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(id: &str, start: &str, end: &str, url: Option<&str>) -> CalendarEvent {
        CalendarEvent { id: id.into(), title: id.into(), start: start.into(), end: end.into(), url: url.map(Into::into), calendar: None, calendar_id: None, uid: None, attendees: vec![] }
    }

    #[test]
    fn event_matching() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-02T10:02:00Z").unwrap().with_timezone(&chrono::Utc);
        let evs = vec![
            ev("past", "2026-12-02T08:00:00Z", "2026-12-02T09:00:00Z", None),
            ev("now", "2026-12-02T10:00:00Z", "2026-12-02T10:30:00Z", None),
            ev("meet", "2026-12-02T10:05:00Z", "2026-12-02T10:30:00Z", Some("https://meet.google.com/abc-defg-hij?authuser=0")),
            ev("later", "2026-12-02T11:00:00Z", "2026-12-02T12:00:00Z", None),
        ];
        assert_eq!(match_event(&evs, now, None).unwrap().id, "now");
        assert_eq!(match_event(&evs, now, Some("https://meet.google.com/abc-defg-hij")).unwrap().id, "meet");
        // 別の会議の URL：URL のない予定から選ぶ
        assert_eq!(match_event(&evs, now, Some("https://meet.google.com/zzz-zzzz-zzz")).unwrap().id, "now");
        assert!(match_event(&evs[3..], now, None).is_none());
    }
}
