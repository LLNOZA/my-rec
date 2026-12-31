//! 共有用の字幕。原文の保存・同期と分け、このMacで許可された区間だけを扱う。
use super::*;
use myrec_core::clock;
use serde_json::json;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tauri::WebviewWindow;
use tauri::ipc::Channel;

#[derive(Default)]
pub struct Captions {
    board: Mutex<Board>,
    // 音声入力の切替中も隠す操作はこのロックを待たない。
    transition: tokio::sync::Mutex<()>,
}
impl Captions {
    fn lock(&self) -> MutexGuard<'_, Board> {
        self.board.lock().unwrap()
    }
}

struct Row {
    id: String,
    start: i64,
    end: i64,
    joined: Option<String>,
    lane: usize,
    from: &'static str,
    text: String,
    translated: String,
    status: &'static str,
    received: Instant,
}

#[derive(Default)]
struct Board {
    label: String,
    meeting: String,
    run: String,
    target: String,
    start: i64,
    epoch: u64,
    seq: u64,
    state: &'static str,
    locale: String,
    theme: String,
    scale: String,
    channel: Option<Channel<Value>>,
    last_status: Option<Value>,
    rows: Vec<Row>,
    // 各入力につき同時1件。直後の短い発言は待ち行列へ。
    sending: [bool; 2],
    failures: u8,
    error: Option<&'static str>,
    backoff: Option<Instant>,
    cancel: tokio::sync::watch::Sender<u64>,
}

impl Board {
    fn change(&mut self, state: &'static str) {
        self.epoch += 1;
        self.cancel.send_replace(self.epoch);
        self.rows.clear();
        self.state = state;
        self.sending = [false; 2];
        self.failures = 0;
        self.error = None;
    }
    fn status(&self) -> Value {
        json!({"state":if self.label.is_empty() {"closed"} else {self.state},
          "meetingId":self.meeting,"micLocale":self.locale,"theme":self.theme,
          "scale":self.scale,"error":self.error})
    }
    fn frame(&mut self) -> Value {
        self.seq += 1;
        let rows: Vec<_> = self
            .rows
            .iter()
            .map(|r| {
                let (ja, en) = if r.from == "ja" {
                    (&r.text, &r.translated)
                } else {
                    (&r.translated, &r.text)
                };
                json!({"rowKey":r.id,"who":if r.lane==0 {"A"}else{"B"},"from":r.from,
                "ja":ja,"en":en,"status":if r.status=="waiting" {"pending"} else {r.status}})
            })
            .collect();
        json!({"epoch":self.epoch,"sequence":self.seq,"state":self.state,
              "theme":self.theme,"scale":self.scale,"rows":rows})
    }

    // 隠れた発言は後からでも取り消す。既存履歴、同期由来、別の録音回は入れない。
    fn receive(&mut self, p: &Value) -> bool {
        if self.state != "live" || p["meetingId"] != self.meeting {
            return false;
        }
        let Some(id) = p["id"].as_str().filter(|x| !x.is_empty()) else {
            return false;
        };
        if p["hidden"] == true || p["revision"] != 0 {
            let len = self.rows.len();
            self.rows.retain(|r| r.id != id && r.joined.as_deref() != Some(id));
            return len != self.rows.len();
        }
        if p["_remote"] == true || p["runId"] != self.run || p["captionEligible"] != true || p["hidden"] != false {
            return false;
        }
        let Some(start) = p["startMs"].as_i64() else {
            return false;
        };
        // 表示開始をまたぐ発話は出し、開始までに終わった発話は除く。
        let end = p["endMs"].as_i64().unwrap_or(start);
        if end <= self.start {
            return false;
        }
        let lane = match p["speaker"].as_str() {
            Some("me") => 0,
            Some("browser") => 1,
            _ => return false,
        };
        let from = match p["sourceLocale"].as_str() {
            Some("ja-JP") => "ja",
            Some("en-US") => "en",
            _ => return false,
        };
        if (from == "ja") != ((self.locale == "ja-JP") == (lane == 0)) {
            return false;
        }
        let Some(text) = p["text"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            return false;
        };
        if self.rows.iter().any(|r| r.id == id || r.joined.as_deref() == Some(id)) {
            return false;
        }
        let idx = self.rows.partition_point(|r| (r.start, r.lane) <= (start, lane));
        if idx == 0 && self.rows.len() >= 9 {
            return false;
        }
        self.rows.insert(
            idx,
            Row {
                id: id.into(),
                start,
                end,
                joined: None,
                lane,
                from,
                text: text.into(),
                translated: String::new(),
                status: "pending",
                received: Instant::now(),
            },
        );
        if self.rows.len() > 9 {
            self.rows.remove(0);
        }
        true
    }

    // 意味を決められなかった文は同じ音声の直後の一区間とだけつないで再判定する。
    fn continue_sentence(&mut self, lane: usize) {
        let Some(i) = self.rows.iter().position(|r| r.lane == lane && r.status == "waiting") else {
            return;
        };
        let Some(j) = (i + 1..self.rows.len()).find(|&j| self.rows[j].lane == lane) else {
            return;
        };
        let (r, n) = (&self.rows[i], &self.rows[j]);
        let separator = if r.from == "en" { " " } else { "" };
        if n.status != "pending"
            || n.start - r.end > 2000
            || r.received.elapsed() > Duration::from_secs(7)
            || r.text.chars().count() + n.text.chars().count() + separator.len() > 500
        {
            self.rows[i].status = "error";
            return;
        }
        let n = self.rows.remove(j);
        let r = &mut self.rows[i];
        r.text.push_str(separator);
        r.text.push_str(&n.text);
        r.joined = Some(n.id);
        r.received = n.received;
        r.end = n.end;
        r.status = "pending";
    }

    fn expire_fragments(&mut self) -> bool {
        let mut changed = false;
        for r in &mut self.rows {
            if r.status == "waiting" && r.received.elapsed() > Duration::from_secs(7) {
                r.status = "error";
                changed = true;
            }
        }
        changed
    }

    fn mute(&mut self) {
        self.rows.retain(|r| r.lane != 0 || !matches!(r.status, "pending" | "waiting"));
    }

    fn take_request(&mut self, lane: usize) -> Option<(String, Value)> {
        if self.state != "live" || self.sending[lane] {
            return None;
        }
        self.continue_sentence(lane);
        let waiting = self.backoff.is_some_and(|t| Instant::now() < t);
        let mut n = 0;
        for r in self.rows.iter_mut().rev().filter(|r| r.lane == lane && r.status == "pending") {
            n += 1;
            if waiting || n > 3 || r.received.elapsed() > Duration::from_secs(4) || r.text.chars().count() > 500 {
                r.status = "error";
            }
        }
        let i = self.rows.iter().position(|r| r.lane == lane && r.status == "pending")?;
        let r = &self.rows[i];
        let context: Vec<_> = self.rows[..i]
            .iter()
            .rev()
            .take(2)
            .rev()
            .filter(|r| r.text.chars().count() <= 150)
            .map(|r| json!({"lang":r.from,"text":r.text}))
            .collect();
        let body = json!({"requestId":clock::new_id(),"from":r.from,"to":if r.from=="ja" {"en"} else {"ja"},
           "text":r.text,"continuing":!r.text.ends_with(['。','！','？','?','!','.']),"context":context});
        self.sending[lane] = true;
        Some((r.id.clone(), body))
    }

    fn finish(&mut self, epoch: u64, lane: usize, id: &str, response: Result<Value, (u16, u64)>) {
        if self.epoch != epoch || self.state != "live" {
            return;
        }
        self.sending[lane] = false;
        let Some(r) = self.rows.iter_mut().find(|r| r.id == id && r.status == "pending") else {
            return;
        };
        if let Ok(v) = &response {
            if let Some(t) = v["translation"]
                .as_str()
                .map(str::trim)
                .filter(|t| v["status"] == "ok" && !t.is_empty() && t.chars().count() <= 1500)
            {
                r.translated = t.into();
                r.status = "ok";
                self.failures = 0;
                self.error = None;
                return;
            }
            if v["status"] == "need_more" {
                r.status = if r.joined.is_none() { "waiting" } else { "error" };
                return;
            }
        }
        r.status = "error";
        let (code, wait) = response.err().unwrap_or((502, 0));
        self.failures += 1;
        let reason = match code {
            401 | 403 => "翻訳の認証を確認してください。",
            429 => "翻訳の利用上限に達しました。しばらく待ってから再開してください。",
            _ => "翻訳を取得できませんでした。ネットワークとClaudeの設定を確認してください。",
        };
        if code == 429 {
            self.backoff = Some(Instant::now() + Duration::from_secs(wait.clamp(1, 86400)));
        }
        if self.failures >= 3 || matches!(code, 401 | 403 | 429) {
            self.change("hidden");
        }
        self.error = Some(reason);
    }
}

fn publish(app: &AppHandle) {
    let hub = app.state::<Captions>();
    let (channel, frame, state) = {
        let mut b = hub.lock();
        let current = b.status();
        let state = if b.last_status.as_ref() == Some(&current) {
            None
        } else {
            b.last_status = Some(current.clone());
            Some(current)
        };
        (b.channel.clone(), b.frame(), state)
    };
    if let Some(ch) = channel {
        let _ = ch.send(frame);
    }
    if let Some(state) = state {
        let _ = app.emit_to("main", "caption_state", state);
    }
}

fn drive(app: &AppHandle) {
    let hub = app.state::<Captions>();
    for lane in 0..2 {
        let job = {
            let mut b = hub.lock();
            b.take_request(lane).map(|(id, body)| (b.epoch, id, body, b.cancel.subscribe()))
        };
        let Some((epoch, id, body, mut cancel)) = job else { continue };
        let a = app.clone();
        tauri::async_runtime::spawn(async move {
            let core = a.state::<Arc<Core>>();
            let hub = a.state::<Captions>();
            let active = {
                let b = hub.lock();
                if epoch != b.epoch {
                    return;
                }
                b.rows.iter().any(|r| r.id == id && r.status == "pending")
            };
            let response = if active {
                tokio::select! {
                    biased;
                    _=cancel.changed()=>return,
                    result=core.translate_caption(&body)=>result,
                }
            } else {
                Err((0, 0))
            };
            hub.lock().finish(epoch, lane, &id, response);
            drive(&a);
        });
    }
    publish(app);
}

// 音声・DBのスレッドをHTTPや描画で待たせない。
pub fn event(app: &AppHandle, name: &str, p: &Value) {
    if !matches!(
        name,
        "utterance" | "run_state" | "caption_invalidated" | "audio_target_changed" | "mic_muted" | "status_changed"
    ) {
        return;
    }
    let Some(hub) = app.try_state::<Captions>() else { return };
    let mut b = hub.lock();
    if b.label.is_empty() || b.state == "ended" {
        return;
    }
    if name == "audio_target_changed" {
        if b.state != "live" || p["target"] == b.target {
            return;
        }
        b.change("hidden");
        b.error = Some("音声の対象が変わりました。対象を確認して再開してください。");
    } else {
        if p["meetingId"] != b.meeting {
            return;
        }
        match name {
            "utterance" => {
                if !b.receive(p) {
                    return;
                }
            }
            "mic_muted" if p["muted"] == true && b.state == "live" => {
                b.mute();
            }
            "run_state" if p["_remote"] != true && matches!(p["run"]["state"].as_str(), Some("stopped" | "stopping" | "failed")) => {
                b.change("ended")
            }
            "status_changed" if p["status"] == "ended" => b.change("ended"),
            "caption_invalidated" => {
                b.change("hidden");
                b.error = Some("音声の接続が変わりました。確認して再開してください。");
            }
            _ => return,
        }
    }
    drop(b);
    let a = app.clone();
    tauri::async_runtime::spawn(async move {
        drive(&a);
    });
}

pub fn hide(app: &AppHandle) {
    let hub = app.state::<Captions>();
    let mut b = hub.lock();
    if b.label.is_empty() || b.state == "ended" {
        return;
    }
    b.change("hidden");
    drop(b);
    publish(app);
}

fn release(app: &AppHandle, label: &str) {
    let hub = app.state::<Captions>();
    let mut b = hub.lock();
    if b.label != label {
        return;
    }
    let mid = b.meeting.clone();
    let restore = !b.run.is_empty() && b.state != "ended";
    b.change("closed");
    b.label.clear();
    b.run.clear();
    b.channel = None;
    drop(b);
    publish(app);
    if restore {
        let a = app.clone();
        tauri::async_runtime::spawn(async move {
            let hub = a.state::<Captions>();
            let _guard = hub.transition.lock().await;
            if !hub.lock().run.is_empty() {
                return;
            }
            let _ = a.state::<Arc<Core>>().set_caption_mode(&mid, None).await;
        });
    }
}

pub fn window_event(w: &tauri::Window, ev: &WindowEvent) {
    match ev {
        WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed => release(w.app_handle(), w.label()),
        WindowEvent::Resized(_) if w.is_minimized().unwrap_or(false) => hide(w.app_handle()),
        _ => {}
    }
}

#[tauri::command]
pub fn caption_ready(window: WebviewWindow, hub: State<'_, Captions>, channel: Channel<Value>) -> R<Value> {
    let mut b = hub.lock();
    if window.label() != b.label {
        return Err("字幕ウィンドウを確認できません".into());
    }
    if b.channel.is_some() && b.state == "live" {
        b.change("hidden");
    }
    b.channel = Some(channel);
    let frame = b.frame();
    drop(b);
    publish(window.app_handle());
    Ok(frame)
}

fn caption_url(url: &tauri::Url) -> bool {
    // Tauriはindex.htmlを省略するため、macOSの本番URLは末尾の / もない。
    let own = url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none();
    let dev = cfg!(debug_assertions) && url.scheme() == "http" && url.host_str() == Some("localhost") && url.port() == Some(5173);
    (own || dev)
        && matches!(url.path(), "" | "/" | "/index.html")
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
}

async fn create_window(app: &AppHandle, label: &str) -> R<()> {
    let w = tauri::WebviewWindowBuilder::new(app, label, tauri::WebviewUrl::App("index.html".into()))
        .title("myrec 字幕")
        .initialization_script("Object.defineProperty(window,'__MYREC_CAPTION__',{value:true})")
        .inner_size(1120., 650.)
        .min_inner_size(480., 360.)
        .resizable(true)
        .minimizable(false)
        .incognito(true)
        .disable_drag_drop_handler()
        .on_navigation(caption_url)
        .build()
        .map_err(|_| "字幕ウィンドウを開けませんでした。")?;
    let _ = w.set_focus();
    Ok(())
}

#[tauri::command]
pub async fn caption_control(
    app: AppHandle,
    window: WebviewWindow,
    core: State<'_, Arc<Core>>,
    hub: State<'_, Captions>,
    action: String,
    meeting_id: String,
    mic_locale: Option<String>,
    theme: Option<String>,
    scale: Option<String>,
) -> R<Value> {
    if window.label() != "main" {
        return Err("本体から操作してください".into());
    }
    if action == "status" {
        return Ok(hub.lock().status());
    }
    if action == "hide" {
        hide(&app);
        return Ok(hub.lock().status());
    }
    let _guard = hub.transition.lock().await;
    if action != "open" && {
        let b = hub.lock();
        b.label.is_empty() || b.meeting != meeting_id
    } {
        return Err("先に字幕の別窓を開いてください".into());
    }
    let locale = mic_locale.as_deref().unwrap_or("ja-JP");
    if !matches!(locale, "ja-JP" | "en-US") {
        return Err("認識言語を確認してください".into());
    }
    if action == "open" {
        if core.active_meeting().as_deref() != Some(&meeting_id) {
            return Err("このMacで文字起こしを開始してください。".into());
        }
        let (old, same) = {
            let b = hub.lock();
            (b.label.clone(), b.meeting == meeting_id && b.state != "ended")
        };
        if let Some(w) = app.get_webview_window(&old) {
            if same {
                let _ = w.unminimize();
                let _ = w.set_focus();
                return Ok(hub.lock().status());
            }
            let _ = w.destroy();
        }
        let label = format!("caption-{}", clock::new_id());
        {
            let mut b = hub.lock();
            b.change("ready");
            b.meeting = meeting_id.clone();
            b.label = label.clone();
            b.run.clear();
            b.channel = None;
            b.locale = locale.into();
            b.theme = "dark".into();
            b.scale = "normal".into();
        }
        if let Err(e) = create_window(&app, &label).await {
            release(&app, &label);
            return Err(e);
        }
    } else if action == "begin" {
        let epoch = {
            let b = hub.lock();
            if b.state == "live" {
                return Ok(b.status());
            }
            if b.state == "ended" || b.channel.is_none() {
                return Err("字幕の別窓の準備をお待ちください。".into());
            }
            if b.backoff.is_some_and(|t| t > Instant::now()) {
                return Err("翻訳の利用制限中です。しばらく待ってください。".into());
            }
            b.epoch
        };
        core.caption_available().await.map_err(e)?;
        if hub.lock().epoch != epoch {
            return Err("表示開始を取り消しました。".into());
        }
        let info = core.set_caption_mode(&meeting_id, Some(locale.into())).await.map_err(e)?;
        let activated = {
            let mut b = hub.lock();
            if b.epoch != epoch {
                None
            } else {
                b.change("live");
                b.locale = locale.into();
                b.run = info["runId"].as_str().unwrap_or_default().into();
                b.target = info["target"].as_str().unwrap_or_default().into();
                b.start = info["startMs"].as_i64().unwrap_or(i64::MAX);
                Some(b.epoch)
            }
        };
        let Some(active) = activated else {
            let _ = core.set_caption_mode(&meeting_id, None).await;
            return Err("表示開始を取り消しました。".into());
        };
        watch(app.clone(), active);
    } else if action == "end" {
        let restore = {
            let mut b = hub.lock();
            let restore = !b.run.is_empty();
            b.change("ended");
            restore
        };
        publish(&app);
        if restore && core.active_meeting().as_deref() == Some(&meeting_id) {
            core.set_caption_mode(&meeting_id, None).await.map_err(e)?;
        }
        hub.lock().run.clear();
    } else if action != "style" {
        return Err("操作を確認してください".into());
    }
    {
        let mut b = hub.lock();
        if action == "style" && matches!(b.state, "ready" | "hidden") {
            b.locale = locale.into();
        }
        if let Some(t) = theme.filter(|t| matches!(t.as_str(), "dark" | "light")) {
            b.theme = t
        }
        if let Some(s) = scale.filter(|s| matches!(s.as_str(), "small" | "normal" | "large")) {
            b.scale = s
        }
    }
    publish(&app);
    Ok(hub.lock().status())
}

fn watch(app: AppHandle, epoch: u64) {
    tauri::async_runtime::spawn(async move {
        let mut wall = clock::wall_ms();
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let hub = app.state::<Captions>();
            let mut b = hub.lock();
            if b.epoch != epoch {
                return;
            }
            let now = clock::wall_ms();
            let delayed = now - wall > 5000;
            wall = now;
            if delayed {
                b.change("hidden");
            } else if !b.rows.is_empty() && b.rows.iter().all(|r| r.received.elapsed() > Duration::from_secs(30)) {
                b.rows.clear();
            } else if !b.expire_fragments() {
                continue;
            }
            drop(b);
            publish(&app);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn share_window_accepts_packaged_mac_root_only() {
        for s in ["tauri://localhost", "tauri://localhost/", "tauri://localhost/index.html"] {
            assert!(caption_url(&tauri::Url::parse(s).unwrap()));
        }
        for s in [
            "tauri://localhost/?call=start",
            "tauri://localhost/#/meeting",
            "tauri://localhost/other",
            "https://localhost",
            "tauri://other",
        ] {
            assert!(!caption_url(&tauri::Url::parse(s).unwrap()));
        }
    }
    fn board() -> Board {
        Board {
            label: "caption-test".into(),
            meeting: "private-id".into(),
            run: "run-test".into(),
            start: 100,
            state: "live",
            locale: "ja-JP".into(),
            ..Default::default()
        }
    }
    fn speech(id: &str, start: i64, text: &str, me: bool) -> Value {
        json!({"meetingId":"private-id","runId":"run-test","captionEligible":true,"sourceLocale":if me{"ja-JP"}else{"en-US"},
           "speaker":if me{"me"}else{"browser"},"revision":0,"hidden":false,"speakerName":"private-name",
           "id":id,"text":text,"startMs":start,"endMs":start+900})
    }
    fn ok(text: &str) -> Result<Value, (u16, u64)> {
        Ok(json!({"status":"ok","translation":text}))
    }
    #[test]
    fn only_new_visible_local_audio_and_no_metadata_in_frame_or_post() {
        let mut b = board();
        let p = speech("a", 100, "こんにちは", true);
        for (k, v) in [
            ("meetingId", json!("other")),
            ("runId", json!("old")),
            ("startMs", Value::Null),
            ("endMs", json!(100)),
            ("hidden", json!(true)),
            ("revision", json!(1)),
            ("_remote", json!(true)),
            ("captionEligible", Value::Null),
            ("sourceLocale", json!("en-US")),
            ("speaker", json!("bot")),
        ] {
            let mut wrong = p.clone();
            wrong[k] = v;
            assert!(!b.receive(&wrong), "{k}");
        }
        assert!(b.receive(&p));
        assert!(!b.receive(&p));
        assert!(board().receive(&speech("straddle", 50, "途中から", true)));
        let (_, body) = b.take_request(0).unwrap();
        for output in [body, b.frame()] {
            let s = output.to_string();
            for item in ["private-id", "private-name", "run-test", "caption-test", "meetingId", "startMs"] {
                assert!(!s.contains(item));
            }
        }
    }
    #[test]
    fn reversed_answers_keep_audio_order_and_language_columns() {
        let mut b = board();
        b.receive(&speech("b", 200, "Good morning!", false));
        b.receive(&speech("a", 100, "こんにちは。", true));
        assert_eq!(b.take_request(0).unwrap().1["to"], "en");
        assert_eq!(b.take_request(1).unwrap().1["to"], "ja");
        b.finish(0, 1, "b", ok("おはようございます。"));
        b.finish(0, 0, "a", ok("Hello."));
        let frame = b.frame();
        assert_eq!(frame["rows"][0]["who"], "A");
        assert_eq!(frame["rows"][0]["en"], "Hello.");
        assert_eq!(frame["rows"][1]["who"], "B");
        assert_eq!(frame["rows"][1]["ja"], "おはようございます。");
        b.change("live");
        b.locale = "en-US".into();
        let mut p = speech("c", 300, "Hello.", true);
        p["sourceLocale"] = json!("en-US");
        assert!(b.receive(&p));
        assert_eq!(b.take_request(0).unwrap().1["to"], "ja");
        assert_eq!(b.frame()["rows"][0]["who"], "A");
    }
    #[test]
    fn hiding_cancels_requests_and_rejects_a_late_reply_after_resume() {
        let mut b = board();
        b.receive(&speech("a", 100, "納期", true));
        let cancel = b.cancel.subscribe();
        b.take_request(0).unwrap();
        b.change("hidden");
        assert!(cancel.has_changed().unwrap());
        assert_eq!(b.frame()["rows"], json!([]));
        assert!(!b.receive(&speech("x", 120, "表示しない", true)));
        b.change("live");
        b.start = 500;
        b.receive(&speech("b", 500, "再開", true));
        assert_eq!(b.take_request(0).unwrap().1["context"], json!([]));
        b.finish(0, 0, "a", ok("late"));
        assert!(b.sending[0]);
        assert!(!b.frame().to_string().contains("late"));
        b.mute();
        b.finish(2, 0, "b", ok("late"));
        assert_eq!(b.frame()["rows"], json!([]));
    }
    #[test]
    fn incomplete_sentence_joins_once_and_either_half_can_be_redacted() {
        let mut b = board();
        b.receive(&speech("a", 100, "今週の納品は", true));
        b.take_request(0).unwrap();
        b.finish(0, 0, "a", Ok(json!({"status":"need_more"})));
        assert!(b.take_request(0).is_none());
        assert_eq!(b.frame()["rows"][0]["status"], "pending");
        b.receive(&speech("b", 550, "OK.", false));
        let mut n = speech("c", 1180, "できません。", true);
        b.receive(&n);
        let (id, req) = b.take_request(0).unwrap();
        assert_eq!(req["text"], "今週の納品はできません。");
        assert_eq!(b.rows.len(), 2);
        b.finish(0, 0, &id, Ok(json!({"status":"need_more"})));
        assert_eq!(b.rows[0].status, "error");
        n["hidden"] = json!(true);
        assert!(b.receive(&n));
        assert_eq!(b.rows.len(), 1);
        assert_eq!(b.rows[0].lane, 1);
    }
    #[test]
    fn waiting_fragment_expires_and_rate_limit_hides_both_lanes() {
        let mut b = board();
        b.receive(&speech("a", 100, "If we", false));
        b.take_request(1).unwrap();
        b.finish(0, 1, "a", Ok(json!({"status":"need_more"})));
        b.rows[0].received -= Duration::from_secs(8);
        assert!(b.expire_fragments());
        assert_eq!(b.rows[0].status, "error");
        b.receive(&speech("b", 6000, "はい", true));
        b.take_request(0).unwrap();
        b.finish(0, 0, "b", Err((429, 60)));
        assert_eq!(b.state, "hidden");
        assert!(b.backoff.unwrap() > Instant::now());
        assert!(b.rows.is_empty());
    }
}
