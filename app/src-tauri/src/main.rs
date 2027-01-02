//! myrec デスクトップアプリ：画面の命令をコアにつなぎ、メニューバーに常駐する

mod captions;
use myrec_core::events::EventSink;
use myrec_core::model::*;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use tauri_plugin_updater::UpdaterExt;

type R<T> = Result<T, String>;

#[derive(Default)]
struct CaptureFailure(std::sync::Mutex<Option<(String, String, std::time::Instant)>>);
impl CaptureFailure {
    fn clear(&self) { *self.0.lock().unwrap() = None; }
    fn take(&self, meeting: &str) -> Option<String> {
        let mut pending = self.0.lock().unwrap();
        if pending.as_ref().is_some_and(|(_, _, at)| at.elapsed().as_secs() >= 30) {
            *pending = None;
        }
        if pending.as_ref().is_some_and(|(id, _, _)| id == meeting) {
            pending.take().map(|(_, message, _)| message)
        } else { None }
    }
}
#[tauri::command]
fn consume_capture_failure(core: State<'_, Arc<Core>>, pending: State<'_, CaptureFailure>, meeting_id: String) -> Option<String> {
    if core.active_meeting().as_deref() != Some(meeting_id.as_str()) { return None; }
    pending.take(&meeting_id)
}


/// 17.43 データベースを読む・書くコマンドは、画面の列（メインスレッド）でなく別の列で動かす。
/// 同期が大きな会議を書いている間などに、窓やメニューが固まらないように
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> R<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|x| x.to_string())?.map_err(e)
}
fn e(err: anyhow::Error) -> String {
    format!("{err:#}")
}

struct TauriSink {
    app: AppHandle,
}
impl EventSink for TauriSink {
    fn emit(&self, name: &str, payload: Value) {
        captions::event(&self.app, name, &payload);
        if name == "caption_invalidated" { return; }
        let _ = self.app.emit(name, payload.clone());
        if name == "run_state" || name == "bot_state" || name == "meeting_changed" {
            update_tray(&self.app);
        }
        if name == "call_prompt" {
            show_call_window(&self.app, !payload.is_null());
        }
    }
}

/// 会議の見張り（17.13）の知らせ：画面の右上に出す小さな窓。前面のアプリからフォーカスを奪わない
const CALL_W: f64 = 372.0;
const CALL_H: f64 = 196.0;
static CALL_SEQ: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1);
fn show_call_window(app: &AppHandle, show: bool) {
    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || {
        let app = app2;
        // 隠して出し直すと、WebKit が描き直さず空の窓になる。下げるたびに閉じ、出すたびに作る
        // 窓の名前は毎回変える（閉じ終わる前に同じ名前で作ると失敗するため）
        for (label, w) in app.webview_windows() {
            if label.starts_with("call-") {
                let _ = w.destroy();
            }
        }
        if !show {
            return;
        }
        // 今マウスがある画面の右上（メニューバーの下）
        let mon = app.cursor_position().ok().and_then(|c| app.monitor_from_point(c.x, c.y).ok().flatten()).or_else(|| app.primary_monitor().ok().flatten());
        let (x, y) = match &mon {
            Some(m) => {
                let sf = m.scale_factor();
                let wa = m.work_area();
                (wa.position.x as f64 / sf + wa.size.width as f64 / sf - CALL_W - 12.0, wa.position.y as f64 / sf + 8.0)
            }
            None => (100.0, 40.0),
        };
        let w = match tauri::WebviewWindowBuilder::new(&app, format!("call-{}", CALL_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)), tauri::WebviewUrl::App("index.html".into()))
                .title("myrec")
                .inner_size(CALL_W, CALL_H)
                .position(x, y)
                .resizable(false)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .visible_on_all_workspaces(true)
                .skip_taskbar(true)
                .focused(false)
                .focusable(false)
                .accept_first_mouse(true)
                .visible(false)
                .build()
        {
            Ok(w) => w,
            Err(err) => {
                myrec_core::alog!("call window: {err}");
                return;
            }
        };
        let _ = w.show();
    });
}

/// メニューバーの表示：記録中は ● を付ける
fn update_tray(app: &AppHandle) {
    let Some(core) = app.try_state::<Arc<Core>>() else { return };
    let recording = core.active_meeting().is_some();
    if let Some(t) = app.tray_by_id("main") {
        let _ = t.set_title(if recording { Some("● 記録中") } else { None::<&str> });
        let _ = t.set_tooltip(Some(if recording { "myrec：文字起こし中" } else { "myrec" }));
    }
}

#[tauri::command]
async fn list_meetings(core: State<'_, Arc<Core>>, query: Option<String>) -> R<Vec<MeetingSummary>> {
    let c = core.inner().clone();
    blocking(move || c.list_meetings(query.as_deref())).await
}
#[tauri::command]
async fn get_meeting(core: State<'_, Arc<Core>>, id: String) -> R<MeetingDetail> {
    let c = core.inner().clone();
    blocking(move || c.get_meeting(&id)).await
}
#[tauri::command]
fn create_meeting(core: State<'_, Arc<Core>>, title: Option<String>, meeting_url: Option<String>) -> R<Meeting> {
    core.create_meeting(title.as_deref(), meeting_url.as_deref()).map_err(e)
}
#[tauri::command]
async fn speechmatics_status(core: State<'_, Arc<Core>>) -> R<Value> {
    core.inner().speechmatics_status().await.map_err(e)
}

#[tauri::command]
async fn set_speechmatics_key(core: State<'_, Arc<Core>>, key: Option<String>) -> R<()> {
    core.inner().set_speechmatics_key(key.as_deref()).await.map_err(e)
}

#[tauri::command]
async fn test_speechmatics_key(core: State<'_, Arc<Core>>) -> R<Value> {
    core.inner().test_speechmatics_key().await.map_err(e)
}

#[tauri::command]
async fn import_speechmatics_key(core: State<'_, Arc<Core>>) -> R<()> {
    core.inner().import_speechmatics_key().await.map_err(e)
}

#[tauri::command]
async fn switch_speechmatics(core: State<'_, Arc<Core>>, meeting_id: String, enabled: bool, use_existing: bool) -> R<()> {
    core.inner().switch_speechmatics(&meeting_id, enabled, use_existing).await.map_err(e)
}

#[tauri::command]
async fn start_transcription(core: State<'_, Arc<Core>>, meeting_id: String, engine: Option<EngineId>) -> R<TranscriptionRun> {
    core.inner().clone().start_transcription(&meeting_id, engine).await.map_err(e)
}
#[tauri::command]
async fn stop_transcription(core: State<'_, Arc<Core>>, meeting_id: String) -> R<()> {
    core.inner().clone().stop_transcription(&meeting_id).await.map_err(e)
}
#[tauri::command]
async fn call_bot(core: State<'_, Arc<Core>>, meeting_id: String, meeting_url: String) -> R<BotSession> {
    core.inner().clone().call_bot(&meeting_id, &meeting_url).await.map_err(e)
}
/// 17.90 文字起こし・録音の取り込み
#[tauri::command]
fn import_transcript(core: State<'_, Arc<Core>>, title: String, started_at: String, lines: Vec<Value>) -> R<String> {
    core.import_transcript(&title, &started_at, &lines).map_err(e)
}

#[tauri::command]
fn import_audio_chunk(core: State<'_, Arc<Core>>, upload: String, offset: u64, data: String) -> R<()> {
    core.import_audio_chunk(&upload, offset, &data).map_err(e)
}

#[tauri::command]
async fn import_audio(core: State<'_, Arc<Core>>, upload: String, ext: String, title: String, started_at: String) -> R<String> {
    core.inner().clone().import_audio(&upload, &ext, &title, &started_at).await.map_err(e)
}

#[tauri::command]
async fn retranscribe_from_bot(core: State<'_, Arc<Core>>, meeting_id: String) -> R<usize> {
    core.inner().clone().retranscribe_from_bot(&meeting_id).await.map_err(e)
}

#[tauri::command]
async fn leave_bot(core: State<'_, Arc<Core>>, meeting_id: String) -> R<()> {
    core.inner().clone().leave_bot(&meeting_id).await.map_err(e)
}
#[tauri::command]
async fn end_meeting(core: State<'_, Arc<Core>>, meeting_id: String) -> R<()> {
    core.inner().clone().end_meeting(&meeting_id).await.map_err(e)
}
#[tauri::command]
async fn rename_meeting(core: State<'_, Arc<Core>>, meeting_id: String, title: String) -> R<()> {
    let c = core.inner().clone();
    blocking(move || c.rename_meeting(&meeting_id, &title)).await
}
#[tauri::command]
async fn delete_meeting(core: State<'_, Arc<Core>>, meeting_id: String) -> R<()> {
    core.inner().clone().delete_meeting(&meeting_id).await.map_err(e)
}
#[tauri::command]
async fn update_utterance(core: State<'_, Arc<Core>>, id: String, text: String) -> R<Utterance> {
    let c = core.inner().clone();
    blocking(move || c.update_utterance(&id, &text)).await
}
#[tauri::command]
async fn export_meeting(core: State<'_, Arc<Core>>, meeting_id: String, format: String) -> R<String> {
    let c = core.inner().clone();
    blocking(move || c.export_meeting(&meeting_id, &format)).await
}
#[tauri::command]
fn get_settings(core: State<'_, Arc<Core>>) -> Settings {
    core.get_settings()
}
#[tauri::command]
fn save_settings(app: AppHandle, core: State<'_, Arc<Core>>, settings: Settings) -> R<Settings> {
    let was = core.get_settings().calendar_enabled;
    let s = core.inner().clone().save_settings(settings).map_err(e)?;
    // カレンダーをオンにしたら、本体から許可を尋ねる（17.16）
    if s.calendar_enabled && !was && calendar_access::status() == 0 {
        std::thread::spawn(|| {
            calendar_access::request();
        });
    }
    register_shortcuts(&app, s.shortcuts_enabled);
    apply_launch_at_login(s.launch_at_login);
    Ok(s)
}
#[tauri::command]
async fn get_usage(core: State<'_, Arc<Core>>) -> R<Option<Usage>> {
    Ok(core.get_usage().await)
}
#[tauri::command]
async fn list_upcoming_events(core: State<'_, Arc<Core>>) -> R<Vec<CalendarEvent>> {
    Ok(core.list_upcoming_events().await)
}
#[tauri::command]
async fn find_meeting_url(core: State<'_, Arc<Core>>) -> R<Value> {
    Ok(core.find_meeting_url().await)
}
#[tauri::command]
async fn refresh_live(core: State<'_, Arc<Core>>, meeting_id: String) -> R<()> {
    core.inner().clone().refresh_live(&meeting_id).await.map_err(e)
}
#[tauri::command]
async fn start_from_event(core: State<'_, Arc<Core>>, event_id: String, transcribe: bool, bot: bool, event: Option<CalendarEvent>, opened_url: Option<bool>) -> R<Meeting> {
    core.inner().clone().start_from_event_with_url(&event_id, transcribe, bot, event, opened_url.unwrap_or(false)).await.map_err(e)
}

#[tauri::command]
async fn test_server(core: State<'_, Arc<Core>>) -> R<Value> {
    Ok(core.test_server().await)
}
#[tauri::command]
async fn login(core: State<'_, Arc<Core>>, server_url: Option<String>, email: Option<String>, password: String) -> R<Settings> {
    core.inner().login(server_url.as_deref(), email.as_deref(), &password).await.map_err(e)?;
    Ok(core.get_settings())
}
#[tauri::command]
async fn logout(core: State<'_, Arc<Core>>) -> R<Settings> {
    core.inner().logout().await.map_err(e)?;
    Ok(core.get_settings())
}
#[tauri::command]
async fn permissions(core: State<'_, Arc<Core>>) -> R<Value> {
    Ok(core.permissions().await)
}
#[tauri::command]
async fn request_permission(core: State<'_, Arc<Core>>, kind: String) -> R<Value> {
    core.request_permission(&kind).await.map_err(e)
}
#[tauri::command]
async fn start_audio_test(core: State<'_, Arc<Core>>) -> R<()> {
    core.start_audio_test().await.map_err(e)
}
#[tauri::command]
async fn stop_audio_test(core: State<'_, Arc<Core>>) -> R<Value> {
    Ok(core.stop_audio_test().await)
}
#[tauri::command]
async fn audio_test_transcribe(core: State<'_, Arc<Core>>) -> R<Value> {
    core.audio_test_transcribe().await.map_err(e)
}
/// システム設定のプライバシーの画面を開く（mic / speech / audio / calendar）
#[tauri::command]
fn open_privacy(pane: String) -> R<()> {
    let anchor = match pane.as_str() {
        "mic" => "Privacy_Microphone",
        "speech" => "Privacy_SpeechRecognition",
        "calendar" => "Privacy_Calendars",
        _ => "Privacy_ScreenCapture",
    };
    std::process::Command::new("open").arg(format!("x-apple.systempreferences:com.apple.preference.security?{anchor}")).spawn().map_err(|x| x.to_string())?;
    Ok(())
}
/// 画面収録の許可（キャプチャ）。request なら macOS に尋ねさせる
#[tauri::command]
async fn screen_access(core: State<'_, Arc<Core>>, request: bool) -> R<bool> {
    core.inner().screen_access(request).await.map_err(e)
}

/// myrec を開き直す（画面収録の許可を効かせるため）。記録中の会議は終わりにしてから
#[tauri::command]
async fn relaunch_app(app: AppHandle, core: State<'_, Arc<Core>>) -> R<()> {
    core.inner().shutdown().await;
    QUITTING.store(true, std::sync::atomic::Ordering::SeqCst);
    app.restart();
}

#[tauri::command]
async fn rename_speaker(core: State<'_, Arc<Core>>, meeting_id: String, speaker: String, from: Option<String>, to: String) -> R<usize> {
    let c = core.inner().clone();
    blocking(move || c.rename_speaker(&meeting_id, &speaker, from.as_deref(), &to)).await
}

#[tauri::command]
async fn set_meeting_extra(core: State<'_, Arc<Core>>, meeting_id: String, key: String, value: Value) -> R<()> {
    let c = core.inner().clone();
    blocking(move || c.set_meeting_extra(&meeting_id, &key, value)).await
}
#[tauri::command]
async fn media_url(core: State<'_, Arc<Core>>, meeting_id: String, media: Value) -> R<Option<String>> {
    Ok(core.media_url(&meeting_id, &media).await)
}
#[tauri::command]
fn get_sync_status(core: State<'_, Arc<Core>>) -> R<SyncStatus> {
    Ok(core.sync_status())
}
#[tauri::command]
async fn sync_now(core: State<'_, Arc<Core>>) -> R<SyncStatus> {
    Ok(core.inner().sync_now().await)
}
#[tauri::command]
fn open_data_dir(core: State<'_, Arc<Core>>) -> R<String> {
    let p = core.data_dir_path();
    let _ = std::process::Command::new("open").arg(&p).spawn();
    Ok(p)
}

// ⌘⇧R／⌘⇧B はブラウザの「強制再読み込み」「ブックマークバー」と重なるので使わない
const SC_TRANSCRIBE: &str = "Ctrl+Alt+R";
const SC_BOT: &str = "Ctrl+Alt+B";
const SC_MARK: &str = "Ctrl+Alt+M";
const SC_HIDE_CAPTIONS: &str = "Ctrl+Alt+H";
const SC_CAPTURE: &str = "Ctrl+Alt+S";

/// 全体ショートカット（設計書 10章）。設定で切れる
fn register_shortcuts(app: &AppHandle, enabled: bool) {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    if enabled {
        for sc in [SC_TRANSCRIBE, SC_BOT, SC_MARK, SC_CAPTURE, SC_HIDE_CAPTIONS] {
            if let Err(err) = gs.register(sc) {
                eprintln!("shortcut {sc}: {err}");
            }
        }
    }
}

/// ⌃⌥R：記録中なら止める。止まっていれば新しい会議を作って文字起こしを始める
/// ⌃⌥B：画面を出して、会議 URL の欄（ボットを呼ぶ）へ
fn on_shortcut(app: &AppHandle, sc: &tauri_plugin_global_shortcut::Shortcut) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let app = app.clone();
    if sc.key == tauri_plugin_global_shortcut::Code::KeyH {
        captions::hide(&app);
    } else if sc.key == tauri_plugin_global_shortcut::Code::KeyR {
        tauri::async_runtime::spawn(async move {
            if let Some(m) = core.active_meeting() {
                let _ = core.stop_transcription(&m).await;
                let _ = app.emit("navigate", serde_json::json!({"route": format!("#/meeting/{m}")}));
            } else {
                show_main(&app);
                if let Err(err) = core.start_quick_recording().await {
                    core.notices.raise("start_failed", None, "文字起こしを開始できませんでした", &format!("{err:#}"), &[("dismiss", "閉じる")]);
                }
            }
        });
    } else if sc.key == tauri_plugin_global_shortcut::Code::KeyS {
        // ⌃⌥S：記録中の会議で、選んだウィンドウを撮る（17.8）。対象が決まっていなければ画面を出して選ばせる
        tauri::async_runtime::spawn(async move {
            let Some(m) = core.active_meeting() else { return };
            app.state::<CaptureFailure>().clear();
            if let Err(err) = core.capture_now(&m).await {
                let msg = format!("{err:#}");
                myrec_core::alog!("capture: {msg}");
                *app.state::<CaptureFailure>().0.lock().unwrap() = Some((m.clone(), msg.clone(), std::time::Instant::now()));
                show_main(&app);
                let _ = app.emit("navigate", serde_json::json!({"route": format!("#/meeting/{m}")}));
                let _ = app.emit("capture_failed", serde_json::json!({"meetingId": m, "message": msg}));
            }
        });
    } else if sc.key == tauri_plugin_global_shortcut::Code::KeyM {
        // ⌃⌥M：記録中の「今」に印を付ける（画面は出さない。ほかのアプリを使ったまま押せる）
        if let Err(err) = core.add_highlight_now() {
            myrec_core::alog!("highlight: {err:#}");
        }
    } else {
        show_main(&app);
        let _ = app.emit("navigate", serde_json::json!({"route": "#/", "focus": "bot"}));
    }
}
// ---- アプリの更新（CONTRACTS.md 16章）----

/// 画面に見せる更新の状態と、見つけた新しい版
#[derive(Default)]
struct Updates {
    state: std::sync::Mutex<Value>,
    found: tokio::sync::Mutex<Option<tauri_plugin_updater::Update>>,
}

fn update_state(app: &AppHandle) -> Value {
    let cur = app.package_info().version.to_string();
    let st = app.state::<Updates>();
    let mut v = st.state.lock().unwrap().clone();
    if !v.is_object() {
        v = serde_json::json!({"state": "idle", "version": null, "notes": null, "message": null, "checkedAt": null});
    }
    v["current"] = Value::String(cur);
    v
}

fn set_update_state(app: &AppHandle, patch: Value) -> Value {
    {
        let st = app.state::<Updates>();
        let mut g = st.state.lock().unwrap();
        let mut v = if g.is_object() { g.clone() } else { serde_json::json!({"state": "idle", "version": null, "notes": null, "message": null, "checkedAt": null}) };
        if let (Some(o), Some(p)) = (v.as_object_mut(), patch.as_object()) {
            for (k, x) in p {
                o.insert(k.clone(), x.clone());
            }
        }
        *g = v;
    }
    let v = update_state(app);
    let _ = app.emit("update_state", v.clone());
    v
}

/// 新しい版があるか確かめる。quiet のとき（自動の確認）は、つながらなくても何も言わない
async fn do_check_update(app: &AppHandle, quiet: bool) -> Value {
    set_update_state(app, serde_json::json!({"state": "checking", "message": null}));
    let now = chrono_now();
    // 確かめる先は「既定のサーバー/updates/latest.json」（ビルド時の .env.local から）。
    // ビルドに既定のサーバーが入っていないときは、ログインしているサーバーを使う
    // （0.1.52・0.1.53 は .env.local なしでビルドしてしまい、確かめる先がなく自動更新が止まっていた）。
    // 試験のときだけ、環境変数 MYREC_UPDATE_URL で替えられる（署名の確認は同じ公開鍵で行う）
    let endpoint = std::env::var("MYREC_UPDATE_URL").ok().filter(|u| !u.is_empty()).or_else(|| {
        let saved = app.try_state::<Arc<Core>>().map(|c| c.get_settings().server_url).unwrap_or_default();
        update_base(myrec_core::core::DEFAULT_SERVER_URL, &saved).map(|base| format!("{base}/updates/latest.json"))
    });
    let url: Option<tauri::Url> = endpoint.and_then(|u| u.parse().ok());
    // 一度つながらなかっただけでは失敗にしない（スリープ明けや Wi-Fi の切り替え直後など）。
    // 1 回 15 秒まで、間を空けて 3 回まで試す
    let mut found: Result<Option<tauri_plugin_updater::Update>, String> = Err(String::new());
    for (i, wait) in [0u64, 2, 5].into_iter().enumerate() {
        if wait > 0 {
            tokio::time::sleep(std::time::Duration::from_secs(wait)).await;
        }
        let updater = app.updater_builder().timeout(std::time::Duration::from_secs(15));
        let updater = match &url {
            Some(u) => updater.endpoints(vec![u.clone()]).and_then(|b| b.build()),
            None => updater.build(),
        };
        found = match updater {
            Ok(u) => u.check().await.map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        match &found {
            Err(err) => myrec_core::alog!("update check (try {}): {err}", i + 1),
            Ok(_) => break,
        }
    }
    match found {
        Ok(Some(u)) => {
            let (version, notes) = (u.version.clone(), u.body.clone());
            myrec_core::alog!("update: {} is available", version);
            *app.state::<Updates>().found.lock().await = Some(u);
            if quiet {
                if let Some(core) = app.try_state::<Arc<Core>>() {
                    core.notices.raise("update", None, "新しい版があります", &format!("myrec {version} を入れられます。設定の「アップデート」で「更新して再起動」を押してください。"), &[("dismiss", "閉じる")]);
                }
            }
            set_update_state(app, serde_json::json!({"state": "available", "version": version, "notes": notes, "checkedAt": now}))
        }
        Ok(None) => {
            *app.state::<Updates>().found.lock().await = None;
            set_update_state(app, serde_json::json!({"state": "idle", "version": null, "notes": null, "checkedAt": now}))
        }
        Err(err) => {
            myrec_core::alog!("update check: {err}");
            if quiet {
                set_update_state(app, serde_json::json!({"state": "idle"}))
            } else {
                set_update_state(app, serde_json::json!({"state": "error", "message": update_error_message(&err)}))
            }
        }
    }
}

/// 新しい版を確かめるサーバー：ビルドに入った既定のサーバー、なければログインしているサーバー（https のみ）
fn update_base(default: &str, saved: &str) -> Option<String> {
    [default, saved]
        .into_iter()
        .map(|u| u.trim().trim_end_matches('/'))
        .find(|u| u.starts_with("https://"))
        .map(str::to_string)
}

/// 確認に失敗した理由を、利用者に分かる言葉にする（元の理由も末尾に付けて、問い合わせで追えるようにする）
fn update_error_message(err: &str) -> String {
    let e = err.to_lowercase();
    let why = if e.contains("dns") || e.contains("resolve") || e.contains("unreachable") || e.contains("offline") || e.contains("connect") {
        "サーバーにつながりませんでした。インターネットにつながっているか確かめて、もう一度試してください。"
    } else if e.contains("timed out") || e.contains("timeout") {
        "サーバーからの返事が遅すぎました。少し待って、もう一度試してください。"
    } else if e.contains("status code") || e.contains("deserialize") || e.contains("json") || e.contains("release") {
        "更新の案内を読めませんでした。少し待って、もう一度試してください。続くときは知らせてください。"
    } else {
        "新しい版を確かめられませんでした。もう一度試してください。続くときは知らせてください。"
    };
    let detail: String = err.chars().take(160).collect();
    format!("{why}（{detail}）")
}

fn chrono_now() -> String {
    // コアと同じ形（UTC の ISO 8601）
    myrec_core::clock::utc_now()
}

#[tauri::command]
fn get_update_state(app: AppHandle) -> Value {
    update_state(&app)
}
#[tauri::command]
async fn check_update(app: AppHandle) -> R<Value> {
    Ok(do_check_update(&app, false).await)
}
/// 新しい版を取ってきて入れ替え、再起動する。記録中は断る
#[tauri::command]
async fn install_update(app: AppHandle, core: State<'_, Arc<Core>>) -> R<()> {
    do_install_update(&app, core.inner()).await
}

async fn do_install_update(app: &AppHandle, core: &Arc<Core>) -> R<()> {
    if core.active_meeting().is_some() {
        return Err("記録中は更新できません。記録を止めてから、もう一度押してください。".into());
    }
    let Some(u) = app.state::<Updates>().found.lock().await.take() else {
        return Err("新しい版が見つかっていません。先に「更新を確かめる」を押してください。".into());
    };
    set_update_state(app, serde_json::json!({"state": "downloading", "message": null}));
    myrec_core::alog!("update: installing {}", u.version);
    if let Err(err) = u.download_and_install(|_, _| {}, || {}).await {
        myrec_core::alog!("update install: {err}");
        set_update_state(app, serde_json::json!({"state": "error", "message": "更新できませんでした。しばらくしてから、もう一度試してください。"}));
        return Err(format!("更新できませんでした（{err}）"));
    }
    // 開いたままの会議を終わりにしてから、新しい版で起動し直す
    core.shutdown().await;
    QUITTING.store(true, std::sync::atomic::Ordering::SeqCst);
    app.restart();
}

#[tauri::command]
async fn name_meeting(core: State<'_, Arc<Core>>, meeting_id: String) -> R<Option<String>> {
    core.inner().name_meeting(&meeting_id, true).await.map_err(e)
}

/// この端末で記録している会議（17.11：ほかの端末で記録中の会議は、操作だけの画面で開く）
#[tauri::command]
fn web_live_meeting(core: State<'_, Arc<Core>>) -> Option<String> {
    core.inner().active_meeting()
}

/// 17.69 会社・人のマスタ（サーバーの /v1/dir/ をそのまま呼ぶ）
#[tauri::command]
async fn directory(core: State<'_, Arc<Core>>, method: String, path: String, body: Option<Value>) -> R<Value> {
    core.inner().directory(&method, &path, body).await.map_err(e)
}

/// 17.65 日程調整リンク：op は get / save（settings で作る・変える）/ revoke
#[tauri::command]
async fn booking_link(core: State<'_, Arc<Core>>, op: String, settings: Option<Value>) -> R<Value> {
    core.inner().booking_link(&op, settings).await.map_err(e)
}

#[tauri::command]
async fn share_link(core: State<'_, Arc<Core>>, meeting_id: String, op: String) -> R<Option<String>> {
    core.inner().share_link(&meeting_id, &op).await.map_err(e)
}

#[tauri::command]
fn set_mic_muted(core: State<'_, Arc<Core>>, meeting_id: String, on: bool) -> R<()> {
    core.inner().set_mic_muted(&meeting_id, on).map_err(e)
}

#[tauri::command]
fn mic_muted(core: State<'_, Arc<Core>>) -> bool {
    core.inner().mic_muted()
}

#[tauri::command]
async fn list_capture_targets(core: State<'_, Arc<Core>>, meeting_id: String) -> R<Value> {
    core.inner().list_capture_targets(&meeting_id).await.map_err(e)
}

#[tauri::command]
fn set_capture_target(core: State<'_, Arc<Core>>, meeting_id: String, target: Value) -> R<()> {
    core.inner().set_capture_target(&meeting_id, target).map_err(e)
}

#[tauri::command]
async fn capture_now(core: State<'_, Arc<Core>>, pending: State<'_, CaptureFailure>, meeting_id: String) -> R<Value> {
    pending.clear();
    core.inner().capture_now(&meeting_id).await.map_err(e)
}
/// 17.16：カレンダーの許可は myrec 本体（このプロセス）から求める。補助プロセスは画面に許可の確認を出せないことがあるため。
/// 本体が許されれば、責任を手放さない補助プロセス（カレンダーを読む方）も許される
mod calendar_access {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::msg_send;

    #[link(name = "EventKit", kind = "framework")]
    unsafe extern "C" {}

    /// 0 未決定・1 制限・2 拒否・3 フルアクセス・4 追加のみ
    pub fn status() -> i64 {
        let Some(cls) = AnyClass::get(c"EKEventStore") else { return -1 };
        unsafe { msg_send![cls, authorizationStatusForEntityType: 0isize] }
    }

    /// 未決定なら macOS に尋ねさせる（答えるまで待つ）。結果がフルアクセスか
    pub fn request() -> bool {
        let st = status();
        if st == 3 {
            return true;
        }
        if st != 0 {
            return false;
        }
        let Some(cls) = AnyClass::get(c"EKEventStore") else { return false };
        let store: Retained<AnyObject> = unsafe {
            let o: *mut AnyObject = msg_send![cls, alloc];
            let o: *mut AnyObject = msg_send![o, init];
            Retained::from_raw(o).expect("EKEventStore")
        };
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        let block = block2::RcBlock::new(move |granted: Bool, _err: *mut AnyObject| {
            let _ = tx.send(granted.as_bool());
        });
        unsafe {
            let _: () = msg_send![&*store, requestFullAccessToEventsWithCompletion: &*block];
        }
        let r = rx.recv_timeout(std::time::Duration::from_secs(300)).unwrap_or(false);
        drop(store);
        r
    }
}

#[tauri::command]
async fn request_calendar_access() -> R<bool> {
    tauri::async_runtime::spawn_blocking(calendar_access::request).await.map_err(|x| x.to_string())
}

#[tauri::command]
async fn list_calendars(core: State<'_, Arc<Core>>) -> R<Value> {
    // 初めてなら、本体から許可を尋ねる（補助プロセスからだと尋ねられないことがある）
    if core.get_settings().calendar_enabled && calendar_access::status() == 0 {
        let _ = tauri::async_runtime::spawn_blocking(calendar_access::request).await;
    }
    core.list_calendars().await.map_err(e)
}
#[tauri::command]
async fn list_events_range(core: State<'_, Arc<Core>>, start: String, end: String) -> R<Value> {
    core.list_events_range(&start, &end).await.map_err(e)
}
#[tauri::command]
async fn save_event(core: State<'_, Arc<Core>>, event: Value, send_updates: Option<String>, scope: Option<String>) -> R<Value> {
    core.save_event(event, send_updates.as_deref(), scope.as_deref()).await.map_err(e)
}
#[tauri::command]
async fn delete_event(core: State<'_, Arc<Core>>, event_id: String, send_updates: Option<String>, scope: Option<String>) -> R<()> {
    core.delete_event(&event_id, send_updates.as_deref(), scope.as_deref()).await.map_err(e)
}
#[tauri::command]
async fn rsvp_event(core: State<'_, Arc<Core>>, event_id: String, response: String) -> R<Value> {
    core.rsvp_event(&event_id, &response).await.map_err(e)
}
/// 17.17 Google とつなぐページを、ふだんのブラウザで開く（Google のログインはブラウザで行う）
#[tauri::command]
async fn google_connect(core: State<'_, Arc<Core>>, login_hint: Option<String>) -> R<()> {
    let url = core.google_connect_url(login_hint.as_deref()).await.map_err(e)?;
    if !url.starts_with("https://accounts.google.com/") {
        return Err("つなぐページの URL が正しくありません".into());
    }
    std::process::Command::new("open").arg(&url).spawn().map_err(|x| x.to_string())?;
    Ok(())
}
#[tauri::command]
async fn google_disconnect(core: State<'_, Arc<Core>>, id: String) -> R<()> {
    core.google_disconnect(&id).await.map_err(e)
}
#[tauri::command]
fn set_account_order(core: State<'_, Arc<Core>>, ids: Vec<String>) -> R<()> {
    core.inner().set_account_order(ids).map_err(e)
}
#[tauri::command]
fn set_primary_calendar(core: State<'_, Arc<Core>>, id: Option<String>) -> R<()> {
    core.inner().set_primary_calendar(id).map_err(e)
}
#[tauri::command]
fn set_calendar_color(core: State<'_, Arc<Core>>, id: String, color: Option<String>) -> R<std::collections::HashMap<String, String>> {
    core.inner().set_calendar_color(id, color).map_err(e)
}
#[tauri::command]
fn set_event_color(core: State<'_, Arc<Core>>, id: String, color: Option<String>) -> R<()> {
    core.inner().set_event_color(id, color).map_err(e)
}
#[tauri::command]
fn set_hidden_calendars(core: State<'_, Arc<Core>>, ids: Vec<String>) -> R<Vec<String>> {
    core.inner().set_hidden_calendars(ids).map_err(e)
}
/// 17.37 予定の議題・前提と資料（keys の順に探す。ログインしていればサーバー）
#[tauri::command]
async fn event_prep(core: State<'_, Arc<Core>>, keys: Vec<String>, event_id: String) -> R<Value> {
    core.inner().editable_event_prep(&keys, &event_id).await.map_err(e)
}
#[tauri::command]
async fn set_event_prep(core: State<'_, Arc<Core>>, key: String, event_id: String, prep: Value, start: Option<String>) -> R<Value> {
    core.inner().set_event_prep(&key, &event_id, &prep, start.as_deref()).await.map_err(e)
}
/// 17.37 資料を付ける（data は base64）
#[tauri::command]
async fn prep_file_add(core: State<'_, Arc<Core>>, key: String, name: String, data: String, ai: Option<bool>) -> R<Value> {
    core.inner().add_prep_file_b64_with_ai(&key, &name, &data, ai.unwrap_or(true)).await.map_err(e)
}
/// 本文内の画像用。外部ブラウザは開かず、期限つき URL だけを画面に渡す。
#[tauri::command]
async fn prep_file_url(core: State<'_, Arc<Core>>, file_id: String) -> R<String> {
    let url = core.inner().prep_file_url(&file_id).await.map_err(|_| "画像の URL を取得できませんでした".to_string())?;
    if !url.starts_with("https://") {
        return Err("画像の表示には HTTPS が必要です".into());
    }
    Ok(url)
}
#[tauri::command]
async fn prep_file_ai(core: State<'_, Arc<Core>>, key: String, file_id: String, ai: bool) -> R<Value> {
    core.inner().set_prep_file_ai(&key, &file_id, ai).await.map_err(e)
}
#[tauri::command]
async fn prep_file_remove(core: State<'_, Arc<Core>>, key: String, file_id: String) -> R<Value> {
    core.inner().remove_prep_file(&key, &file_id).await.map_err(e)
}
/// 外のページ（会議に参加・Google カレンダーで開く・メモのリンク）を、ふだんのブラウザで開く。
/// アプリの窓は新しいタブ（target="_blank"）を開けず、押しても何も起きなかった
#[tauri::command]
fn open_external(url: String) -> R<()> {
    let ok = ["https://", "http://", "mailto:", "tel:"].iter().any(|p| url.starts_with(p));
    if !ok || url.chars().any(|c| c.is_control()) {
        return Err("開けない URL です".into());
    }
    std::process::Command::new("open").arg(&url).spawn().map_err(|x| x.to_string())?;
    Ok(())
}
/// 17.37 資料をふだんのブラウザで開く（期限つきの URL）
#[tauri::command]
async fn prep_file_open(core: State<'_, Arc<Core>>, file_id: String) -> R<()> {
    let url = core.inner().prep_file_url(&file_id).await.map_err(e)?;
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("URL が正しくありません".into());
    }
    std::process::Command::new("open").arg(&url).spawn().map_err(|x| x.to_string())?;
    Ok(())
}
#[tauri::command]
async fn add_term_in_meeting(core: State<'_, Arc<Core>>, meeting_id: String, term: String) -> R<Value> {
    core.inner().add_term_in_meeting(&meeting_id, &term).await.map_err(e)
}
#[tauri::command]
async fn undo_term_fixes(core: State<'_, Arc<Core>>, meeting_id: String, batch: Option<String>) -> R<usize> {
    let c = core.inner().clone();
    blocking(move || c.undo_term_fixes(&meeting_id, batch.as_deref())).await
}
#[tauri::command]
async fn delete_capture(core: State<'_, Arc<Core>>, meeting_id: String, capture_id: String) -> R<()> {
    core.inner().delete_capture(&meeting_id, &capture_id).await.map_err(e)
}

#[tauri::command]
async fn add_capture_image(core: State<'_, Arc<Core>>, meeting_id: String, data: String, width: Option<i64>, height: Option<i64>) -> R<Value> {
    core.inner().add_capture_image(&meeting_id, &data, width, height).await.map_err(e)
}

#[tauri::command]
async fn capture_src(core: State<'_, Arc<Core>>, meeting_id: String, file: String) -> R<Value> {
    Ok(core.inner().capture_src(&meeting_id, &file).await)
}

#[tauri::command]
async fn choose_capture_browser(core: State<'_, Arc<Core>>, name: String) -> R<()> {
    if core.active_meeting().is_none() || core.current_audio_target().map_or(true, |s| s.trim().is_empty()) {
        return Err("録音対象が確定してから選んでください".into());
    }
    core.inner().choose_capture_browser(&name).await.map_err(e)
}

#[tauri::command]
fn current_audio_target(core: State<'_, Arc<Core>>) -> Option<String> {
    core.current_audio_target()
}

#[tauri::command]
fn set_issue_mode(core: State<'_, Arc<Core>>, meeting_id: String, on: bool) -> R<()> {
    core.inner().set_issue_mode(&meeting_id, on).map_err(e)
}

#[tauri::command]
async fn refresh_issues(core: State<'_, Arc<Core>>, meeting_id: String) -> R<Option<Value>> {
    core.inner().update_issues(&meeting_id, true).await.map_err(e)
}

#[tauri::command]
async fn run_assist(core: State<'_, Arc<Core>>, meeting_id: String, mode: Option<String>) -> R<Value> {
    core.inner().run_assist(&meeting_id, mode.as_deref()).await.map_err(e)
}

#[tauri::command]
async fn make_minutes(core: State<'_, Arc<Core>>, meeting_id: String) -> R<Value> {
    core.inner().make_minutes(&meeting_id).await.map_err(e)
}

#[tauri::command]
async fn suggest_vocabulary(core: State<'_, Arc<Core>>) -> R<Value> {
    core.inner().suggest_vocabulary().await.map_err(e)
}

#[tauri::command]
async fn ask_all(core: State<'_, Arc<Core>>, question: String, history: Value) -> R<Value> {
    core.inner().ask_all(&question, history).await.map_err(e)
}

#[tauri::command]
async fn ask_meeting(core: State<'_, Arc<Core>>, meeting_id: String, question: String, memo: Option<bool>) -> R<Value> {
    core.inner().ask_meeting(&meeting_id, &question, memo.unwrap_or(false)).await.map_err(e)
}

#[tauri::command]
async fn summarize_meeting(core: State<'_, Arc<Core>>, meeting_id: String) -> R<Value> {
    core.inner().summarize_meeting(&meeting_id).await.map_err(e)
}
#[tauri::command]
fn get_vocabulary(core: State<'_, Arc<Core>>) -> Vec<String> {
    core.get_settings().vocabulary
}
#[tauri::command]
fn save_vocabulary(core: State<'_, Arc<Core>>, terms: Vec<String>) -> Vec<String> {
    core.inner().set_vocabulary(&terms)
}
#[tauri::command]
fn set_openai_key(core: State<'_, Arc<Core>>, key: Option<String>) -> R<()> {
    core.inner().clone().set_openai_key(key.as_deref()).map_err(e)
}
#[tauri::command]
async fn test_openai(core: State<'_, Arc<Core>>) -> R<Value> {
    Ok(core.test_openai().await)
}
#[tauri::command]
fn set_server_token(core: State<'_, Arc<Core>>, token: Option<String>) -> R<()> {
    core.inner().clone().set_server_token(token.as_deref()).map_err(e)
}
#[tauri::command]
async fn list_inputs(core: State<'_, Arc<Core>>) -> R<Value> {
    Ok(core.list_inputs().await)
}
#[tauri::command]
async fn list_browsers(core: State<'_, Arc<Core>>) -> R<Value> {
    Ok(core.list_browsers().await)
}
#[tauri::command]
fn call_prompt_state(core: State<'_, Arc<Core>>) -> Value {
    core.call_prompt_state()
}
#[tauri::command]
async fn call_prompt_action(app: AppHandle, core: State<'_, Arc<Core>>, id: String, action: String) -> R<()> {
    if action == "settings" {
        show_main(&app);
        let _ = app.emit("navigate", serde_json::json!({"route": "#/settings"}));
        return core.inner().clone().call_prompt_action(&id, "dismiss").await.map_err(e);
    }
    if action == "open" {
        show_main(&app);
        return core.inner().clone().call_prompt_action(&id, "dismiss").await.map_err(e);
    }
    // 17.21 参加：会議の URL をふだんのブラウザ（または Zoom・Teams のアプリ）で開く
    let mut opened_url = false;
    if action == "join" || action == "join_record" || action == "join_bot" {
        let st = core.call_prompt_state();
        if st["id"] == id.as_str() {
            if let Some(u) = st["url"].as_str().filter(|u| u.starts_with("https://")) {
                opened_url = std::process::Command::new("open").arg(u).spawn().is_ok();
            }
        }
    }
    core.inner().clone().call_prompt_action_with_url(&id, &action, opened_url).await.map_err(e)
}
#[tauri::command]
fn list_notices(core: State<'_, Arc<Core>>) -> Vec<Notice> {
    core.list_notices()
}
#[tauri::command]
async fn notice_action(core: State<'_, Arc<Core>>, notice_id: String, action_id: String) -> R<()> {
    core.inner().clone().notice_action(&notice_id, &action_id).await.map_err(e)
}

/// 音声ヘルパーの場所：配布版はリソース、開発中は helper/build
fn helper_path(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("MYREC_HELPER") {
        return Some(PathBuf::from(p));
    }
    let rel = "myrec-helper.app/Contents/MacOS/myrec-helper";
    if let Ok(r) = app.path().resource_dir() {
        let p = r.join(rel);
        if p.exists() {
            return Some(p);
        }
    }
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../helper/build").join(rel);
    dev.exists().then_some(dev)
}

/// 17.92 試しに動かすときの置き場（環境変数 MYREC_DATA_DIR）。ふだん使っているアプリの会議・ログイン・自動起動に触らずに動かす
fn trial_dir() -> Option<PathBuf> {
    std::env::var_os("MYREC_DATA_DIR").filter(|v| !v.is_empty()).map(PathBuf::from)
}

const LAUNCH_AGENT: &str = "jp.myrec.desktop";

fn launch_agent_path() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/LaunchAgents").join(format!("{LAUNCH_AGENT}.plist")))
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// ログイン時の自動起動：LaunchAgent を置く／消す。アプリの場所が変わっていたら書き直す。
/// ディスクイメージから直接開いたとき（場所が毎回変わる）と開発中のビルドでは置かない
fn apply_launch_at_login(enabled: bool) {
    if trial_dir().is_some() {
        return;
    }
    let Some(plist) = launch_agent_path() else { return };
    if !enabled {
        if plist.exists() {
            let _ = std::fs::remove_file(&plist);
        }
        return;
    }
    let Ok(exe) = std::env::current_exe() else { return };
    let exe = exe.to_string_lossy().to_string();
    if !exe.contains(".app/Contents/MacOS/") || exe.contains("/AppTranslocation/") || exe.starts_with("/Volumes/") || exe.contains("/target/") {
        myrec_core::alog!("launch at login: この場所からは登録しません（{exe}）");
        return;
    }
    let body = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LAUNCH_AGENT}</string>
  <key>ProgramArguments</key>
  <array><string>{}</string><string>--hidden</string></array>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
"#,
        xml_escape(&exe)
    );
    if std::fs::read_to_string(&plist).map(|cur| cur == body).unwrap_or(false) {
        return;
    }
    if let Some(dir) = plist.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Err(err) = std::fs::write(&plist, body) {
        myrec_core::alog!("launch at login: {err}");
    }
}

/// 終了の途中か（記録を止めてから終わる。二重に止めない）
static QUITTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 記録中なら止めてから終わる（確定した字幕と音声を失わない）。メニューバーの「終了」と ⌘Q の両方から来る
fn quit_gracefully(app: &AppHandle) {
    if QUITTING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    let core = app.state::<Arc<Core>>().inner().clone();
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // 記録を止め、開いたままの会議を終わりにする。時間がかかりすぎても、終了は待たせない
        let _ = tokio::time::timeout(std::time::Duration::from_secs(120), core.shutdown()).await;
        app.exit(0);
    });
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn main() {
    // TLS の暗号の実装を、何よりも先に 1 つに決める（決めないと、WebSocket をつなぐところで panic する）
    myrec_core::install_tls_provider();
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(captions::Captions::default())
        .manage(Updates::default())
        .manage(CaptureFailure::default())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, sc, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        on_shortcut(app, sc);
                    }
                })
                .build(),
        )
        .setup(|app| {
            let handle = app.handle().clone();
            let trial = trial_dir();
            let data_dir = match &trial {
                Some(d) => {
                    std::fs::create_dir_all(d)?;
                    // 録音・画像を画面から読めるように（ふだんの置き場は tauri.conf.json の assetProtocol にある）
                    app.asset_protocol_scope().allow_directory(d, true)?;
                    d.clone()
                }
                None => app.path().app_data_dir()?,
            };
            let secrets = trial.as_ref().map_or_else(Secrets::keychain, |d| Secrets::files(d.join("secrets")));
            if let Some(d) = trial.map(|d| d.join("logs")).or_else(myrec_core::applog::default_dir) {
                myrec_core::applog::init(&d);
            }
            let helper = helper_path(&handle);
            if helper.is_none() {
                eprintln!("myrec-helper が見つかりません（Mac 内蔵の音声認識と音声の取得は使えません）");
            }
            let core = tauri::async_runtime::block_on(Core::start(
                CoreConfig { data_dir, helper_exe: helper, secrets, detector: default_detector, vad: VadConfig::default() },
                Arc::new(TauriSink { app: handle.clone() }),
            ))?;
            app.manage(core.clone());
            register_shortcuts(&handle, core.get_settings().shortcuts_enabled);
            // カレンダーがオンで、まだ許可を決めていなければ、起動したら本体から尋ねる（17.16）
            if core.get_settings().calendar_enabled && calendar_access::status() == 0 {
                std::thread::spawn(|| {
                    tauri::async_runtime::block_on(async { tokio::time::sleep(std::time::Duration::from_secs(3)).await });
                    let ok = calendar_access::request();
                    myrec_core::alog!("calendar access at launch: {ok}");
                });
            }
            apply_launch_at_login(core.get_settings().launch_at_login);
            // 新しい版の確認：起動して 30 秒後と、6 時間ごと（設定でオフにできる）
            {
                let (h, c) = (handle.clone(), core.clone());
                tauri::async_runtime::spawn(async move {
                    // myrec --install-update：すぐ確かめて、あれば入れ替えて起動し直す（画面を使わない更新・試験用）
                    if std::env::args().any(|a| a == "--install-update") {
                        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                        if do_check_update(&h, false).await["state"] == "available" {
                            if let Err(err) = do_install_update(&h, &c).await {
                                myrec_core::alog!("update: {err}");
                            }
                        } else {
                            myrec_core::alog!("update: nothing to install");
                        }
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                    loop {
                        if c.get_settings().auto_update_check {
                            do_check_update(&h, true).await;
                        }
                        tokio::time::sleep(std::time::Duration::from_secs(6 * 3600)).await;
                    }
                });
            }
            // ログイン時の自動起動（--hidden）では画面を出さない。メニューバーから開ける
            if !std::env::args().any(|a| a == "--hidden") {
                show_main(&handle);
            }

            // 画面上部のメニュー。標準の「終了」（⌘Q）は記録を止めずに落ちるので、自前の項目に差し替える
            let app_quit = MenuItem::with_id(app, "app-quit", "myrec を終了", true, Some("CmdOrCtrl+Q"))?;
            let app_menu = Menu::with_items(
                app,
                &[
                    &Submenu::with_items(
                        app,
                        "myrec",
                        true,
                        &[
                            &PredefinedMenuItem::about(app, None, None)?,
                            &PredefinedMenuItem::separator(app)?,
                            &PredefinedMenuItem::hide(app, None)?,
                            &PredefinedMenuItem::hide_others(app, None)?,
                            &PredefinedMenuItem::show_all(app, None)?,
                            &PredefinedMenuItem::separator(app)?,
                            &app_quit,
                        ],
                    )?,
                    &Submenu::with_items(
                        app,
                        "編集",
                        true,
                        &[
                            &PredefinedMenuItem::undo(app, None)?,
                            &PredefinedMenuItem::redo(app, None)?,
                            &PredefinedMenuItem::separator(app)?,
                            &PredefinedMenuItem::cut(app, None)?,
                            &PredefinedMenuItem::copy(app, None)?,
                            &PredefinedMenuItem::paste(app, None)?,
                            &PredefinedMenuItem::select_all(app, None)?,
                        ],
                    )?,
                    &Submenu::with_items(
                        app,
                        "ウインドウ",
                        true,
                        &[&PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::fullscreen(app, None)?, &PredefinedMenuItem::separator(app)?, &PredefinedMenuItem::close_window(app, None)?],
                    )?,
                ],
            )?;
            app.set_menu(app_menu)?;
            app.on_menu_event(|app, ev| {
                if ev.id().as_ref() == "app-quit" {
                    quit_gracefully(app);
                }
            });

            // メニューバー常駐（設計書 10章）
            let open = MenuItem::with_id(app, "open", "myrec を開く", true, None::<&str>)?;
            let stop = MenuItem::with_id(app, "stop", "文字起こしを停止", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "myrec を終了", true, None::<&str>)?;
            let conceal = MenuItem::with_id(app, "hide-captions", "翻訳字幕を今すぐ隠す", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &conceal, &stop, &PredefinedMenuItem::separator(app)?, &quit])?;
            TrayIconBuilder::with_id("main")
                .icon(tauri::include_image!("./icons/tray.png"))
                .icon_as_template(true)
                .tooltip("myrec")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(move |app, ev| {
                    let core = app.state::<Arc<Core>>().inner().clone();
                    match ev.id().as_ref() {
                        "open" => show_main(app),
                        "hide-captions" => captions::hide(app),
                        "stop" => {
                            if let Some(m) = core.active_meeting() {
                                tauri::async_runtime::spawn(async move {
                                    let _ = core.stop_transcription(&m).await;
                                });
                            }
                        }
                        "quit" => quit_gracefully(app),
                        _ => {}
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|w, ev| {
            if w.label().starts_with("caption-") {
                captions::window_event(w, ev);
                return;
            }
            // 画面を閉じても記録は続ける（メニューバーから開き直せる）
            if let WindowEvent::CloseRequested { api, .. } = ev {
                api.prevent_close();
                let _ = w.hide();
            }
        })
        .invoke_handler({
            let dispatch: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
            captions::caption_ready,
            captions::caption_control,
            list_meetings,
            get_meeting,
            get_sync_status,
            sync_now,
            media_url,
            set_meeting_extra,
            rename_speaker,
            login,
            logout,
            permissions,
            request_permission,
            start_audio_test,
            stop_audio_test,
            audio_test_transcribe,
            open_privacy,
            screen_access,
            relaunch_app,
            create_meeting,
            speechmatics_status,
            set_speechmatics_key,
            test_speechmatics_key,
            import_speechmatics_key,
            switch_speechmatics,
            start_transcription,
            stop_transcription,
            call_bot,
            leave_bot,
            retranscribe_from_bot,
            import_transcript,
            import_audio_chunk,
            import_audio,
            end_meeting,
            rename_meeting,
            delete_meeting,
            update_utterance,
            export_meeting,
            get_settings,
            save_settings,
            set_openai_key,
            summarize_meeting,
            name_meeting,
            ask_meeting,
            ask_all,
            suggest_vocabulary,
            set_issue_mode,
            choose_capture_browser,
            current_audio_target,
            list_capture_targets,
            set_mic_muted,
            share_link,
            booking_link,
            directory,
            web_live_meeting,
            mic_muted,
            set_capture_target,
            capture_now,
            consume_capture_failure,
            add_capture_image,
            delete_capture,
            add_term_in_meeting,
            event_prep,
            list_calendars,
            request_calendar_access,
            list_events_range,
            save_event,
            delete_event,
            set_hidden_calendars,
            set_calendar_color,
            set_event_color,
            set_primary_calendar,
            set_account_order,
            rsvp_event,
            google_connect,
            google_disconnect,
            set_event_prep,
            prep_file_add,
            prep_file_url,
            prep_file_ai,
            prep_file_remove,
            prep_file_open,
            open_external,
            undo_term_fixes,
            capture_src,
            refresh_issues,
            run_assist,
            make_minutes,
            get_update_state,
            check_update,
            install_update,
            get_vocabulary,
            save_vocabulary,
            test_openai,
            set_server_token,
            list_inputs,
            list_browsers,
            list_notices,
            notice_action,
            call_prompt_state,
            call_prompt_action,
            get_usage,
            list_upcoming_events,
            find_meeting_url,
            start_from_event,
            refresh_live,
            test_server,
            open_data_dir
            ];
            move |invoke| {
                // 共有窓には、表示用の一方向チャネルを登録する権限だけを与える。
                let webview = invoke.message.webview();
                let cmd = invoke.message.command();
                if webview.label().starts_with("caption-") && cmd != "caption_ready" {
                    invoke.resolver.reject("このウィンドウでは操作できません");
                    return true;
                }
                if matches!(cmd, "login" | "logout" | "set_server_token" | "quit") {
                    captions::hide(webview.app_handle());
                }
                dispatch(invoke)
            }
        })
        .build(tauri::generate_context!())
        .expect("myrec の起動に失敗しました")
        .run(|_app, _ev| {
            // Dock のアイコンを押したら画面を出す（macOS だけの事件）
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _ev {
                show_main(_app);
            }
            // ⌘Q など：記録中なら、止めてから終わる（code があるのは自分で呼んだ exit）
            if let tauri::RunEvent::ExitRequested { api, code, .. } = &_ev {
                let open = _app.try_state::<Arc<Core>>().map(|c| c.has_open_meeting()).unwrap_or(false);
                if code.is_none() && open {
                    api.prevent_exit();
                    quit_gracefully(_app);
                }
            }
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn update_error_message_explains_and_keeps_detail() {
        let m = super::update_error_message("error sending request: dns error: failed to lookup address");
        assert!(m.starts_with("サーバーにつながりませんでした"), "{m}");
        assert!(m.contains("dns error"), "{m}");
        let m = super::update_error_message("operation timed out");
        assert!(m.starts_with("サーバーからの返事が遅すぎました"), "{m}");
        let m = super::update_error_message("update endpoint did not respond with a successful status code");
        assert!(m.starts_with("更新の案内を読めませんでした"), "{m}");
        assert!(super::update_error_message(&"x".repeat(500)).chars().count() < 260);
    }

    #[test]
    fn update_base_falls_back_to_logged_in_server() {
        use super::update_base;
        assert_eq!(update_base("https://a.example", "https://b.example").as_deref(), Some("https://a.example"));
        assert_eq!(update_base("", "https://b.example/").as_deref(), Some("https://b.example"));
        assert_eq!(update_base("", "http://localhost:8787").as_deref(), None);
        assert_eq!(update_base("", "").as_deref(), None);
    }

    /// 0.1.1 で、起動直後に BotClient::subscribe のタスクが panic した（Codex の報告）。
    /// 自動更新の部品が rustls の ring を、reqwest が aws-lc-rs を有効にし、WebSocket の TLS がどちらを使うか決められなかった。
    /// この試験は、アプリと同じ依存の組み合わせ（両方が有効）で、本番の wss:// に TLS でつなぐ。
    /// でたらめなトークンなので、TLS の握手が通れば 401 が返る。ネットワークがないときは飛ばす
    #[tokio::test(flavor = "multi_thread")]
    async fn websocket_tls_handshake_works_with_both_crypto_backends() {
        let base = myrec_core::core::DEFAULT_SERVER_URL;
        if base.is_empty() {
            eprintln!("skip: 既定のサーバーがない（.env.local の MYREC_SERVER_URL）");
            return;
        }
        let c = myrec_core::bot::BotClient::new(base, "invalid-token-for-tls-check");
        let r = tokio::spawn(async move { c.probe_events().await }).await;
        let r = r.expect("WebSocket の接続で panic しない");
        let why = r.expect_err("でたらめなトークンではつながらない");
        if why.contains("dns") || why.contains("timeout") || why.contains("Network is unreachable") {
            eprintln!("skip: ネットワークなし（{why}）");
            return;
        }
        assert!(why.contains("401"), "TLS の握手が通って、サーバーが 401 を返す：{why}");
    }

    struct Server(std::process::Child);
    impl Drop for Server {
        fn drop(&mut self) {
            let _ = self.0.kill();
        }
    }

    /// 録音ボットの状態が、WebSocket でアプリに届く（アプリと同じ依存の組み合わせで）。
    /// 手元のサーバー（RECALL_MODE=mock）を起動し、ボットを呼んで、状態が「録音中」まで届くのを待つ
    #[tokio::test(flavor = "multi_thread")]
    async fn bot_states_arrive_over_websocket() {
        use myrec_core::bot::{BotClient, BotFeed};
        use std::process::{Command, Stdio};
        const SERVER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../server");
        let d = std::env::temp_dir().join(format!("myrec-ws-test-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let db = d.join("server.sqlite");
        let out = Command::new("node").args(["--disable-warning=ExperimentalWarning", "scripts/issue-token.ts", "ws-test"]).current_dir(SERVER).env("DATABASE_PATH", &db).output().expect("issue token");
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let token = text.split_whitespace().find(|w| w.len() >= 32 && w.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')).unwrap_or_else(|| panic!("token not found in: {text}")).to_string();
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let _srv = Server(
            Command::new("node")
                .args(["--disable-warning=ExperimentalWarning", "src/main.ts"])
                .current_dir(SERVER)
                .env("DATABASE_PATH", &db)
                .env("PORT", port.to_string())
                .env("RECALL_MODE", "mock")
                .env("MOCK_STEP_MS", "300")
                .env("MOCK_AUTO_END_SEC", "0")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("start server"),
        );
        for _ in 0..100 {
            if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        let c = BotClient::new(&format!("http://127.0.0.1:{port}"), &token);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let sub = c.subscribe(tx);
        // つながった知らせが来てから、ボットを呼ぶ
        let first = tokio::time::timeout(std::time::Duration::from_secs(10), rx.recv()).await.expect("つながる").expect("feed");
        assert!(matches!(first, BotFeed::Connected), "{first:?}");
        let bot = c.create("01JWSTEST00000000000000001", "https://meet.google.com/abc-defg-hij", "myrec 録音", None).await.expect("ボットを呼ぶ");
        let mut seen: Vec<String> = vec![];
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
        while !seen.iter().any(|s| s == "recording") {
            let f = tokio::time::timeout_at(deadline, rx.recv()).await.unwrap_or_else(|_| panic!("録音中まで届かない：{seen:?}")).expect("feed");
            if let BotFeed::Bot(b) = f {
                assert_eq!(b.id, bot.id);
                seen.push(b.status);
            }
        }
        for s in ["waiting", "joined", "recording"] {
            assert!(seen.iter().any(|x| x == s), "{s} in {seen:?}");
        }
        assert!(!sub.is_finished(), "受け取りのタスクは動き続けている（panic していない）");
        sub.abort();
        let _ = std::fs::remove_dir_all(&d);
    }
}

#[cfg(test)]
mod capture_failure_tests {
    use super::CaptureFailure;
    use std::time::{Duration, Instant};

    #[test]
    fn failure_is_scoped_and_consumed_once() {
        let pending = CaptureFailure::default();
        *pending.0.lock().unwrap() = Some(("a".into(), "no_target".into(), Instant::now()));
        assert_eq!(pending.take("b"), None);
        assert_eq!(pending.take("a").as_deref(), Some("no_target"));
        assert_eq!(pending.take("a"), None);
    }

    #[test]
    fn expired_or_cleared_failure_is_not_delivered() {
        let pending = CaptureFailure::default();
        *pending.0.lock().unwrap() = Some(("a".into(), "permission".into(), Instant::now() - Duration::from_secs(31)));
        assert_eq!(pending.take("a"), None);
        *pending.0.lock().unwrap() = Some(("a".into(), "no_target".into(), Instant::now()));
        pending.clear();
        assert_eq!(pending.take("a"), None);
    }
}
