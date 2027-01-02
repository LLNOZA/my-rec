//! コアの窓口：画面の命令（CONTRACTS.md 3.2）をここで受ける
use crate::audio;
use crate::bot::{BotClient, BotFeed, ServerBot};
use crate::clock;
use crate::db::Db;
use crate::engine::{Engine, MacEngine, OpenAiEngine, RelayEngine};
use crate::events::Sink;
use crate::export;
use crate::helper::HelperClient;
use crate::model::*;
use crate::notices::Notices;
use crate::queue::Queue;
use crate::secrets::{self, Secrets};
use crate::session::{self, AudioChunk, Session, SessionConfig, SessionMsg};
use crate::vad::{VadConfig, VoiceDetector};
use anyhow::{anyhow, bail, Context, Result};
use base64::Engine as _;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

/// これより短い字幕では会議名を付けない（サーバーの TITLE_MIN_CHARS と同じ。17.5）
const TITLE_MIN_CHARS: usize = 120;
use tokio::sync::mpsc;

mod calls;
mod enhanced;
mod caption_mode;
#[path = "core/caption_http.rs"]
mod caption_http;
mod still_capture;
mod termfix;
mod prep;
mod calendar;
mod backfill;
mod import;
pub use backfill::is_bot_segment;

pub struct CoreConfig {
    pub data_dir: PathBuf,
    /// ヘルパーの実行ファイル。None なら Mac 内蔵と音声の取得は使えない
    pub helper_exe: Option<PathBuf>,
    pub secrets: Secrets,
    pub detector: fn() -> Box<dyn VoiceDetector>,
    pub vad: VadConfig,
}

#[derive(Clone, PartialEq)]
enum Source {
    Helper,
    Files,
}

struct Active {
    meeting_id: String,
    run_id: String,
    tx: std::sync::mpsc::Sender<SessionMsg>,
    source: Source,
    engine: Arc<RwLock<EngineId>>,
    feeder: Option<tokio::task::JoinHandle<()>>,
    /// 翻訳を始める直前の録音対象。終了時にだけ元の範囲へ戻す。
    caption_restore: Option<Value>,
    /// 記録中はスリープさせない（Active を手放すと解除）
    _awake: crate::awake::Awake,
}

pub struct Core {
    pub db: Db,
    pub data_dir: PathBuf,
    pub settings: Arc<RwLock<Settings>>,
    pub sink: Sink,
    pub notices: Notices,
    pub queue: Arc<Queue>,
    secrets: Secrets,
    helper: RwLock<Option<Arc<HelperClient>>>,
    /// 補助プロセスの実行ファイル（落ちたら起動し直すため）
    helper_exe: Option<PathBuf>,
    helper_restarts: Mutex<Vec<std::time::Instant>>,
    /// 17.35 録音中に音声認識が固まった：録音を止めないよう、補助プロセスの起動し直しを録音の終わりまで待つ
    stall_pending: std::sync::atomic::AtomicBool,
    /// 17.35 音声認識が固まったので、こちらから補助プロセスを止めた（クラッシュの回数に数えない）
    stall_kill: std::sync::atomic::AtomicBool,
    /// 画面のキャプチャ専用の補助プロセス。音声の補助プロセスは「責任を手放した」別アプリとして動くため、
    /// 画面収録の許可が myrec 本体のものにならない。キャプチャだけは手放さずに起動し、myrec の許可で撮る
    capture_helper: tokio::sync::Mutex<Option<Arc<HelperClient>>>,
    /// 文字起こし中に送った start_capture の引数（補助プロセスを起動し直したら送り直す）
    capture_args: Mutex<Option<Value>>,
    /// 録音中に取り込むブラウザを自動で切り替えたとき、元のブラウザ（「元に戻す」用）
    browser_switched_from: Mutex<Option<String>>,
    /// 既定の名前のままの会議に名前を付けている途中か
    naming_sweep: std::sync::atomic::AtomicBool,
    /// 論点整理（17.7）：会議ごとの最後に整理した字幕の件数と時刻、整理している途中か
    issue_runs: Mutex<std::collections::HashMap<String, (usize, Option<std::time::Instant>, bool)>>,
    /// キャプチャ（17.8）：撮る対象（{kind:"window"|"display", id, app, title}）
    capture_target: Mutex<still_capture::CaptureSelection>,
    /// 17.11：この端末の ID（自分が流した変化を見分ける）
    pub device_id: String,
    /// マイクをミュートしているか（17.9。記録を始めるたびに戻す）
    mic_muted: std::sync::atomic::AtomicBool,
    /// ログイン中のユーザーを書き換えてよいとき（ログイン・ログアウト・/v1/me の取り直し）
    account_write: std::sync::atomic::AtomicBool,
    active: Mutex<Option<Active>>,
    /// 会議作成・音声開始・停止だけを直列化する。議題取得は含めない。
    recording_lock: tokio::sync::Mutex<()>,
    speechmatics_lock: tokio::sync::Mutex<()>,
    /// 同じ開催回の再クリックは、停止後も既存の会議へ戻す。
    event_recordings: Mutex<std::collections::HashMap<String, String>>,
    bot: RwLock<Option<BotClient>>,
    bot_task: Mutex<Option<tokio::task::JoinHandle<()>>>,
    downloading: Mutex<std::collections::HashSet<String>>,
    events_cache: Mutex<std::collections::HashMap<String, CalendarEvent>>,
    notified: Mutex<std::collections::HashSet<String>>,
    detector: fn() -> Box<dyn VoiceDetector>,
    vad: VadConfig,
    sync_status: Mutex<SyncStatus>,
    sync_kick: tokio::sync::Notify,
    /// 同期を同時に2つ走らせない
    sync_lock: tokio::sync::Mutex<()>,
    /// 記録中の会議を最後に送った時刻（記録中は 60 秒に 1 回まで）
    live_pushed: Mutex<Option<(String, std::time::Instant)>>,
    fetching_audio: Mutex<std::collections::HashSet<String>>,
    /// サーバーに置いた OpenAI のキー（この Mac にキーがないときに使う）
    /// 17.35 サーバーに OpenAI のキーがあり、中継で文字にできる（キーは受け取らない）
    server_openai: RwLock<bool>,
    /// 単語登録（エンジンと同じものを指す）
    hints: crate::engine::Hints,
    summarizing: Mutex<std::collections::HashSet<String>>,
    /// 止めたあとの音声のまとめ（WAV → m4a）。終了のときは、これが終わるのを待つ
    finalizing: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    /// 音声の確認（マイク・ブラウザの音のテスト）中の状態
    audio_test: Mutex<Option<AudioTest>>,
    /// 会議の見張り（17.13）
    call_detect: Mutex<crate::detect::Detector>,
    /// 補助プロセスが最後に知らせた、マイク・音を使っているアプリ
    call_apps: Mutex<Vec<crate::detect::Seen>>,
    /// 今出している知らせ（右上の小さな窓）。start: 始まり／end: 終わり／error
    call_prompt: Mutex<Option<CallPrompt>>,
    /// 次の記録だけ、相手の音を取り込む先を替える（名前・接頭辞・別のブラウザを見張るか）
    capture_override: Mutex<Option<(String, Vec<String>, bool)>>,
    t0: std::time::Instant,
    /// 17.14 字幕を見直している会議
    term_fixing: Mutex<std::collections::HashSet<String>>,
    /// 17.15 予定の議題・前提のファイルを同時に書かない
    prep_lock: Mutex<()>,
    /// 17.17 Google と直接つないだアカウントの、これからの予定（取った時刻と中身）
    google_upcoming: Mutex<Option<(std::time::Instant, Vec<CalendarEvent>)>>,
    /// Google と直接つないだアカウントがあるか（カレンダーの一覧を読んだときに分かる。まだ分からなければ None）
    pub(crate) google_has_accounts: Mutex<Option<bool>>,
    /// 知らない会議の変化が届いて、同期を促した時刻
    live_unknown_at: Mutex<Option<std::time::Instant>>,
}

/// 右上の知らせ（17.13）
#[derive(Clone, Debug)]
struct CallPrompt {
    id: String,
    kind: &'static str,
    detect: Option<crate::detect::Prompt>,
    event: Option<CalendarEvent>,
    payload: Value,
}

/// 音声の確認：取り込んだ音の大きさを画面へ流し、マイクの直近の音を残す（話して文字になるかの確認用）
struct AudioTest {
    mic: std::collections::VecDeque<i16>,
    last_emit: std::time::Instant,
    levels: (f32, f32),
    heard: (f32, f32),
}
const TEST_KEEP_SAMPLES: usize = 16_000 * 8;

/// ほかの端末から書き換えてよい会議の追加情報（17.11）
const LIVE_EXTRA_KEYS: &[&str] = &["notes", "prep", "calendarEvent", "highlights", "participants", "issues", "issueMode", "assist", "assistMode", "minutes", "qa", "captures", "titleSource", "summary", "summaryData"];

/// 17.18 予定から始めた記録に、その予定を書いておく（カレンダーで必ずその予定に結び付ける）
pub fn event_link(ev: &CalendarEvent) -> Value {
    json!({"id": ev.id, "uid": ev.uid, "calendarId": ev.calendar_id, "title": ev.title, "start": ev.start, "end": ev.end})
}

/// 準備欄の画像は資料として別に扱う。本文には内部参照を渡さない（notesMarkdown.ts と同じ書式）。
fn strip_prep_images(md: &str) -> String {
    const PREFIX: &str = "![画像](myrec-prep:";
    let mut parts = md.split(PREFIX);
    let mut text = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        if let Some((_, rest)) = part.split_once(')').filter(|(id, _)| {
            (8..=40).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        }) {
            text.push_str(rest);
        } else {
            text.push_str(PREFIX);
            text.push_str(part);
        }
    }
    text
}

/// AI に渡すメモ：前提・議題（17.15。利用者が myrec に伝えたこと）と、自分用のメモを合わせる。
/// 論点整理・議事メモ・要約・会議への質問のどれもが、これを「利用者のメモ」として読む
pub fn ai_notes(extra: &Value) -> Value {
    let prep_text = |v: &Value| v.as_str().map(strip_prep_images).filter(|s| !s.trim().is_empty());
    let prep = &extra["prep"];
    let agenda = prep_text(&prep["agenda"]);
    let premises = prep_text(&prep["premises"]);
    let notes = extra["notes"].as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let mut parts: Vec<String> = vec![];
    if let Some(a) = agenda {
        // web.ts と同じく、箇条書きの記号だけを外す。行頭の太字や金額の符号は残す。
        let items: Vec<String> = a.lines().map(str::trim).filter(|l| !l.is_empty()).map(|l| {
            let text = l.strip_prefix('・').or_else(|| l.strip_prefix("- ")).or_else(|| l.strip_prefix("* ")).unwrap_or(l);
            format!("- {}", text.trim_start())
        }).collect();
        parts.push(format!("【この会議の議題（会議の前に利用者が決めたもの。論点の出発点にする。まだ話していなければ「未着手」として扱う）】\n{}", items.join("\n")));
    }
    if let Some(p) = premises.as_deref().map(str::trim) {
        parts.push(format!("【前提条件（利用者が myrec に伝えた背景・決まっていること・制約。字幕には出てこないことがある。整理と判断の前提にする）】\n{p}"));
    }
    if let Some(n) = notes {
        parts.push(if parts.is_empty() { n } else { format!("【利用者のメモ】\n{n}") });
    }
    if parts.is_empty() {
        Value::Null
    } else {
        Value::String(parts.join("\n\n"))
    }
}

/// 会議を作ったときの既定の名前（「11/30 13:03 の会議」）か
fn is_default_title(t: &str) -> bool {
    let Some(head) = t.strip_suffix(" の会議") else { return false };
    let mut it = head.split(' ');
    let (Some(d), Some(hm), None) = (it.next(), it.next(), it.next()) else { return false };
    let num = |x: &str| !x.is_empty() && x.len() <= 2 && x.chars().all(|c| c.is_ascii_digit());
    matches!(d.split_once('/'), Some((a, b)) if num(a) && num(b)) && matches!(hm.split_once(':'), Some((a, b)) if num(a) && b.len() == 2 && num(b))
}

/// 17.28 相手の音の取り込み先：選んだブラウザ（または見張りで見つけたアプリ）に、会議アプリをすべて足す
fn with_meeting_apps(mut p: Vec<String>) -> Vec<String> {
    for x in crate::detect::meeting_app_capture_prefixes() {
        if !p.iter().any(|y| *y == x) {
            p.push(x);
        }
    }
    p
}

#[path = "audio_target.rs"]
mod audio_target;
use audio_target::browser_prefixes;

impl Core {
    pub async fn start(cfg: CoreConfig, sink: Sink) -> Result<Arc<Core>> {
        crate::install_tls_provider();
        crate::rt::remember_current();
        let db = Db::open(&cfg.data_dir.join("myrec.db"))?;
        let mut st: Settings = std::fs::read_to_string(cfg.data_dir.join("settings.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        // キーチェーンはここでは読まない（確認ダイアログが出ると起動が止まるため。下で補助プロセスの後に読む）
        if !cfg.secrets.is_keychain() {
            st.openai_key_set = cfg.secrets.get(secrets::OPENAI_KEY).is_some();
            st.server_token_set = cfg.secrets.get(secrets::SERVER_TOKEN).is_some();
        }
        let vocabulary = st.vocabulary.clone();
        let settings = Arc::new(RwLock::new(st));
        // 17.11：会議中の変化をほかの端末へも流すため、画面への事件の前に挟む
        let live_sink = crate::live::LiveSink::new(sink);
        let sink: Sink = live_sink.clone();
        let notices = Notices::new(sink.clone());
        let queue = Queue::new(db.clone(), sink.clone(), notices.clone(), settings.clone());
        let core = Arc::new(Core {
            db,
            data_dir: cfg.data_dir.clone(),
            settings,
            sink,
            notices,
            queue: queue.clone(),
            secrets: cfg.secrets,
            helper: RwLock::new(None),
            helper_exe: cfg.helper_exe.clone().filter(|p| p.exists()),
            helper_restarts: Mutex::new(vec![]),
            stall_pending: std::sync::atomic::AtomicBool::new(false),
            stall_kill: std::sync::atomic::AtomicBool::new(false),
            capture_helper: tokio::sync::Mutex::new(None),
            capture_args: Mutex::new(None),
            browser_switched_from: Mutex::new(None),
            naming_sweep: std::sync::atomic::AtomicBool::new(false),
            issue_runs: Mutex::new(Default::default()),
            capture_target: Mutex::new(still_capture::CaptureSelection::default()),
            device_id: crate::live::device_id(&cfg.data_dir),
            mic_muted: std::sync::atomic::AtomicBool::new(false),
            account_write: std::sync::atomic::AtomicBool::new(false),
            active: Mutex::new(None),
            recording_lock: tokio::sync::Mutex::new(()),
            speechmatics_lock: tokio::sync::Mutex::new(()),
            event_recordings: Mutex::new(std::collections::HashMap::new()),
            bot: RwLock::new(None),
            bot_task: Mutex::new(None),
            downloading: Default::default(),
            events_cache: Default::default(),
            notified: Default::default(),
            detector: cfg.detector,
            vad: cfg.vad,
            sync_status: Mutex::new(SyncStatus { state: "off".into(), ..Default::default() }),
            sync_kick: tokio::sync::Notify::new(),
            sync_lock: tokio::sync::Mutex::new(()),
            live_pushed: Mutex::new(None),
            fetching_audio: Default::default(),
            server_openai: RwLock::new(false),
            hints: Arc::new(RwLock::new(vocabulary)),
            summarizing: Default::default(),
            finalizing: Default::default(),
            audio_test: Mutex::new(None),
            call_detect: Mutex::new(crate::detect::Detector::new()),
            call_apps: Mutex::new(vec![]),
            call_prompt: Mutex::new(None),
            capture_override: Mutex::new(None),
            t0: std::time::Instant::now(),
            term_fixing: Default::default(),
            prep_lock: Mutex::new(()),
            google_upcoming: Mutex::new(None),
            google_has_accounts: Mutex::new(None),
            live_unknown_at: Mutex::new(None),
        });
        // 17.11：流す列。ログインしていて、クラウド同期がオンのときだけ流す
        {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<crate::live::LiveItem>();
            live_sink.set_sender(tx);
            let me = Arc::downgrade(&core);
            crate::rt::spawn(async move {
                while let Some(first) = rx.recv().await {
                    // 17.45 「話している」の入り切りは 1 秒に何度も変わる。少し待ってまとめ、話者ごとの最後の状態だけを送る
                    let mut batch = vec![first];
                    if batch[0].1 == "speaking" {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                    }
                    while let Ok(x) = rx.try_recv() {
                        batch.push(x);
                    }
                    let last_speaking: std::collections::HashMap<(String, String), usize> = batch
                        .iter()
                        .enumerate()
                        .filter(|(_, (_, k, _))| k == "speaking")
                        .map(|(i, (m, _, d))| ((m.clone(), d["speaker"].to_string()), i))
                        .collect();
                    let Some(me) = me.upgrade() else { break };
                    if !me.settings.read().unwrap().cloud_sync {
                        continue;
                    }
                    let Ok(c) = me.bot_client() else { continue };
                    for (i, (mid, kind, data)) in batch.into_iter().enumerate() {
                        if kind == "speaking" && last_speaking.get(&(mid.clone(), data["speaker"].to_string())) != Some(&i) {
                            continue;
                        }
                        if let Err(e) = c.live_publish(&mid, &kind, &data, &me.device_id).await {
                            crate::alog!("live publish {kind}: {e:#}");
                            // 字幕は id ごとに置き換わるので、遅れて届いてもよい。ほかの欄は新しい中身を戻してしまうので送り直さない
                            if kind == "utterance" {
                                let (c, me) = (c.clone(), me.clone());
                                crate::rt::spawn(async move {
                                    let mut data = data;
                                    for wait in [2, 5, 15] {
                                        tokio::time::sleep(Duration::from_secs(wait)).await;
                                        // 待っているあいだに直した・隠した字幕を、古い中身に戻さない
                                        if let Some(now) = data["id"].as_str().and_then(|id| me.db.utterance(id).ok().flatten()) {
                                            data["text"] = json!(now.text);
                                            data["revision"] = json!(now.revision);
                                            data["hidden"] = json!(now.hidden);
                                        }
                                        if c.live_publish(&mid, &kind, &data, &me.device_id).await.is_ok() {
                                            break;
                                        }
                                    }
                                });
                            }
                        }
                    }
                }
            });
        }
        core.recover()?;
        {
            // まとめ損ねた音声の直し（時間がかかることがあるので、起動は待たせない）
            let me = core.clone();
            tokio::task::spawn_blocking(move || {
                let n = me.repair_unfinalized_audio();
                if n > 0 {
                    me.sink.emit("meeting_changed", json!({}));
                }
            });
        }
        crate::rt::spawn(queue.clone().run());
        // 17.32 音声認識が固まったら、補助プロセスを止めて起動し直す（止まると helper_exited → restart_helper）
        {
            let weak = Arc::downgrade(&core);
            queue.set_stall_hook(Arc::new(move || {
                let Some(me) = weak.upgrade() else { return };
                let mid = me.active.lock().unwrap().as_ref().map(|a| a.meeting_id.clone());
                let recording = me.active.lock().unwrap().as_ref().is_some_and(|a| a.source == Source::Helper);
                if recording {
                    // 17.35 補助プロセスは録音もしているので、録音中は止めない（止めると録音が抜け、何度も続くと録れなくなる）。
                    // 区間は保存してあり、録音を終えたら起動し直して、ためた音声を順に文字にする
                    crate::alog!("stall: recording in progress; helper restart deferred to the end of recording");
                    me.stall_pending.store(true, std::sync::atomic::Ordering::SeqCst);
                    me.notices.raise(
                        "engine_stalled",
                        mid.as_deref(),
                        "文字起こしが遅れています（録音は続いています）",
                        "Mac の音声認識が答えなくなっています。録音はそのまま続けています。録音を終えたら音声認識をつなぎ直して、ためた音声を順に文字にします。",
                        &[("dismiss", "閉じる")],
                    );
                    return;
                }
                me.notices.raise(
                    "engine_stalled",
                    mid.as_deref(),
                    "文字起こしが止まっていたので、つなぎ直しています",
                    "Mac の音声認識が答えなくなったため、起動し直しています。ためた音声はこのあと順に文字にします。",
                    &[("dismiss", "閉じる")],
                );
                if let Some(h) = me.helper() {
                    me.stall_kill.store(true, std::sync::atomic::Ordering::SeqCst);
                    h.kill();
                }
            }));
        }
        core.spawn_backfill_sweep();
        if let Some(exe) = cfg.helper_exe.filter(|p| p.exists()) {
            let build_id = std::fs::metadata(&exe).ok().map(|m| format!("{}-{:?}", m.len(), m.modified().ok()));
            match HelperClient::spawn(&exe).await {
                Ok(h) => {
                    core.attach_helper(h);
                    if let Some(b) = build_id {
                        let me = core.clone();
                        crate::rt::spawn(async move { me.fix_permissions_after_update(&b).await });
                    }
                }
                Err(e) => crate::alog!("helper: {e}"),
            }
        }
        if core.secrets.is_keychain() {
            // キーチェーンの読み出しは別スレッドで。確認ダイアログが出ても、画面と補助プロセスは先に動く
            let me = core.clone();
            crate::rt::spawn(async move {
                let s = me.secrets.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    let _ = s.get(secrets::OPENAI_KEY);
                    let _ = s.get(secrets::SERVER_TOKEN);
                })
                .await;
                me.settings.write().unwrap().server_token_set = me.secrets.get(secrets::SERVER_TOKEN).is_some();
                me.turn_on_sync_if_logged_in();
                me.reload_openai();
                me.reload_bot();
                {
                    let me = me.clone();
                    crate::rt::spawn(async move { me.refresh_account().await });
                }
                me.spawn_background();
                me.sink.emit("settings_changed", json!({}));
            });
        } else {
            core.turn_on_sync_if_logged_in();
            core.reload_openai();
            core.reload_bot();
            core.spawn_background();
        }
        Ok(core)
    }

    /// ログイン済みで、クラウド同期のオン・オフをまだ決めていなければオンにする
    /// （前の版はログインしても同期がオフのままで、ブラウザ版の会議が Mac に出なかったため）
    fn turn_on_sync_if_logged_in(self: &Arc<Self>) {
        let s = self.get_settings();
        if !s.server_token_set || s.server_url.trim().is_empty() {
            return;
        }
        // 同期をオンにする（まだ決めていなければ）。音声も、決めていなければオンにする
        // （前の版は字幕だけ同期して、録音がブラウザ版に出なかったため）
        let sync_on = !s.cloud_sync_decided && !s.cloud_sync;
        let audio_on = !s.cloud_sync_audio_decided && !s.cloud_sync_audio && (s.cloud_sync || sync_on);
        if !sync_on && !audio_on {
            return;
        }
        let mut s = s;
        if sync_on {
            s.cloud_sync = true;
            s.cloud_sync_decided = true;
        }
        if audio_on {
            s.cloud_sync_audio = true;
            s.cloud_sync_audio_decided = true;
        }
        if let Err(e) = self.save_settings(s) {
            crate::alog!("cloud sync auto-on: {e:#}");
        }
    }

    pub fn meeting_dir(&self, meeting_id: &str) -> PathBuf {
        self.data_dir.join("meetings").join(meeting_id)
    }

    pub fn helper(&self) -> Option<Arc<HelperClient>> {
        self.helper.read().unwrap().clone()
    }

    /// ヘルパーをつなぐ（試験では偽物の Mac エンジンを使うので呼ばない）
    pub fn attach_helper(self: &Arc<Self>, h: Arc<HelperClient>) {
        self.queue.set_engine(EngineId::Mac, Some(Arc::new(MacEngine { helper: h.clone(), hints: self.hints.clone() })));
        if let Some(mut rx) = h.take_events() {
            let me = self.clone();
            crate::rt::spawn(async move {
                while let Some(v) = rx.recv().await {
                    me.on_helper_event(v);
                }
            });
        }
        *self.helper.write().unwrap() = Some(h.clone());
        let on = self.settings.read().unwrap().detect_enabled;
        crate::rt::spawn(async move {
            let _ = h.call("watch_calls", json!({"on": on}), Duration::from_secs(5)).await;
        });
    }

    fn on_helper_event(self: &Arc<Self>, v: Value) {
        match v.get("t").and_then(Value::as_str) {
            Some("audio") => {
                if self.audio_test.lock().unwrap().is_some() {
                    self.on_test_audio(&v);
                    return;
                }
                let guard = self.active.lock().unwrap();
                let Some(a) = guard.as_ref().filter(|a| a.source == Source::Helper) else { return };
                let Some(track) = v.get("track").and_then(Value::as_str).and_then(TrackKind::parse) else { return };
                let Some(b64) = v.get("pcm").and_then(Value::as_str) else { return };
                let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) else { return };
                let pcm: Vec<i16> = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
                let mono_ns = v.get("mono_ns").and_then(Value::as_i64).unwrap_or_else(clock::mono_ns);
                let _ = a.tx.send(SessionMsg::Chunk(AudioChunk { track, mono_ns, pcm }));
            }
            Some("track_state") => {
                if self.audio_test.lock().unwrap().is_some() {
                    self.sink.emit("audio_test_track", json!({"track": v.get("track"), "state": v.get("state"), "detail": v.get("detail")}));
                    return;
                }
                let (meeting_id, run_id) = {
                    let g = self.active.lock().unwrap();
                    match g.as_ref() {
                        Some(a) => (a.meeting_id.clone(), a.run_id.clone()),
                        None => return,
                    }
                };
                let Some(kind) = v.get("track").and_then(Value::as_str).and_then(TrackKind::parse) else { return };
                let state = v.get("state").and_then(Value::as_str).unwrap_or("failed");
                let detail = v.get("detail").and_then(Value::as_str);
                let device = if state == "running" { detail } else { None };
                if state != "running" { self.invalidate_captions(); }
                let _ = self.db.set_track_state(&run_id, kind, state, device);
                if state == "failed" {
                    let (title, body) = match kind {
                        TrackKind::Browser => ("ブラウザ音声を取得できません", format!("ブラウザの音を取り込めませんでした。自分のマイクだけで文字起こしを続けています。（{}）", detail.unwrap_or(""))),
                        TrackKind::Mic => ("マイクを取得できません", format!("マイクの音を取り込めませんでした。ブラウザ音声だけで文字起こしを続けています。（{}）", detail.unwrap_or(""))),
                    };
                    self.notices.raise(&format!("track_failed_{}", kind.as_str()), Some(&meeting_id), title, &body, &[("retry", "再試行"), ("open_settings", "入力を設定")]);
                } else if state == "running" {
                    self.notices.clear(&format!("track_failed_{}", kind.as_str()), Some(&meeting_id));
                }
                self.refresh_run_state(&meeting_id, &run_id);
            }
            Some("call_activity") => {
                let apps: Vec<crate::detect::Seen> = v["apps"]
                    .as_array()
                    .map(|a| {
                        a.iter()
                            .map(|x| crate::detect::Seen {
                                bundle: x["bundle"].as_str().unwrap_or("").to_string(),
                                name: x["name"].as_str().unwrap_or("").to_string(),
                                input: x["input"].as_bool().unwrap_or(false),
                                output: x["output"].as_bool().unwrap_or(false),
                                procs: x["procs"].as_array().map(|p| p.iter().filter_map(|y| y.as_str().map(str::to_string)).collect()).unwrap_or_default(),
                            })
                            .filter(|x| !x.bundle.is_empty())
                            .collect()
                    })
                    .unwrap_or_default();
                *self.call_apps.lock().unwrap() = apps;
                let session = self.active.lock().unwrap().as_ref().map(|a| a.run_id.clone());
                let me = self.clone();
                crate::rt::spawn(async move {
                    let _guard = me.recording_lock.lock().await;
                    if session.is_none() || me.active.lock().unwrap().as_ref().map(|a| a.run_id.clone()) != session { return; }
                    if !me.capture_args.lock().unwrap().as_ref().is_some_and(|a| a["browser"]["watch_elsewhere"] == true) { return; }
                    let Some(mid) = me.active_meeting() else { return };
                    let url = me.db.meeting(&mid).ok().flatten().and_then(|m| m.meeting.meeting_url);
                    let attached = me.call_detect.lock().unwrap().attached().map(str::to_owned);
                    let target = audio_target::native_handoff(&me.call_apps.lock().unwrap(), url.as_deref(), attached.as_deref());
                    if let Some((name, bundle)) = target {
                        if me.switch_capture_browser(&name, browser_prefixes(&name), false).await.is_ok() {
                            me.call_detect.lock().unwrap().attach(&bundle);
                        }
                    }
                });
            }
            Some("calendar_changed") => self.sink.emit("calendar_changed", json!({})),
            Some("helper_exited") => {
                self.invalidate_captions();
                // 旧ヘルパーの監視は終了し、復旧イベントはもう届かない。
                if let Some(mid) = self.active_meeting() {
                    self.clear_browser_audio_notices(&mid);
                }
                self.call_apps.lock().unwrap().clear();
                *self.helper.write().unwrap() = None;
                self.queue.set_engine(EngineId::Mac, None);
                let me = self.clone();
                crate::rt::spawn(async move { me.restart_helper().await });
            }
            Some("browser_audio") => {
                // バッファー停止と、出力先変更後に無音が続く場合は別々に復旧を待つ。
                let Some(ok) = v.get("ok").and_then(Value::as_bool) else { return };
                if !ok { self.invalidate_captions(); }
                let kind = match v.get("reason").and_then(Value::as_str) {
                    Some("silent_after_change") => "browser_silent_after_change",
                    _ => "browser_no_audio",
                };
                let detail = v.get("detail").and_then(Value::as_str).unwrap_or("");
                crate::alog!("browser audio {kind} ok={ok} {detail}");
                // 停止時の通知削除と順序が逆転しないよう、通知を出すまで録音先を確定しておく。
                let active = self.active.lock().unwrap();
                let Some(a) = active.as_ref().filter(|a| a.source == Source::Helper) else { return };
                let mid = Some(a.meeting_id.as_str());
                if ok {
                    self.notices.clear(kind, mid);
                } else {
                    let (title, body) = if kind == "browser_silent_after_change" {
                        ("出力先の切り替え後、無音が続いています",
                         "相手が話しているときに声が聞こえなければ、会議アプリの出力先を確認してください。声が聞こえても「ブラウザ」の音量計が動かないときは、「今回の音声対象」を確認し、音声をつなぎ直してください。")
                    } else {
                        ("相手の音が取れていません",
                         "ブラウザは音を出していますが、myrec に届いていません。自動で再接続を試しています。続く場合は、ブラウザ音声をつなぎ直すか、ヘッドセットをつなぎ直してください。")
                    };
                    self.notices.raise(kind, mid, title, body, &[("reconnect_browser", "ブラウザ音声をつなぎ直す"), ("dismiss", "閉じる")]);
                }
            }
            Some("browser_elsewhere") => {
                // 選んだブラウザは鳴っていないのに、別のブラウザが鳴っている：そちらに切り替える
                if v.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                    return;
                }
                if !self.capture_args.lock().unwrap().as_ref()
                    .is_some_and(|a| a["browser"]["watch_elsewhere"] == true) { return; }
                let Some(name) = v.get("name").and_then(Value::as_str).map(str::to_string) else { return };
                let prefixes: Vec<String> = v["bundle_prefixes"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
                let silent = v.get("silent_seconds").and_then(Value::as_i64).unwrap_or(0);
                let Some(mid) = self.active.lock().unwrap().as_ref().filter(|a| a.source == Source::Helper).map(|a| a.meeting_id.clone()) else { return };
                let Some(from) = self.current_audio_target() else { return };
                crate::alog!("browser elsewhere: {from} silent {silent}s, {name} playing; switching");
                let me = self.clone();
                let session = self.active.lock().unwrap().as_ref().map(|a| a.run_id.clone());
                crate::rt::spawn(async move {
                    let _guard = me.recording_lock.lock().await;
                    if me.active.lock().unwrap().as_ref().map(|a| a.run_id.clone()) != session { return; }
                    if !me.capture_args.lock().unwrap().as_ref()
                        .is_some_and(|a| a["browser"]["watch_elsewhere"] == true)
                        || me.current_audio_target().as_deref() != Some(from.as_str())
                        || me.active_meeting().as_deref() != Some(mid.as_str()) { return; }
                    match me.switch_capture_browser(&name, prefixes, false).await {
                        Ok(()) => {
                            *me.browser_switched_from.lock().unwrap() = Some(from.clone());
                            me.notices.raise(
                                "browser_switched",
                                Some(&mid),
                                &format!("取り込むブラウザを {name} に切り替えました"),
                                &format!("{from} から音が出ておらず、{name} が音を出していたためです。ここから {name} の音を文字起こしします（切り替えるまでの約{silent}秒の相手の声は入っていません）。次回の設定は変更しません。"),
                                &[("undo_browser_switch", &format!("{from} に戻す")), ("dismiss", "閉じる")],
                            );
                        }
                        Err(e) => {
                            crate::alog!("browser switch failed: {e:#}");
                            me.notices.raise(
                                "browser_switched",
                                Some(&mid),
                                &format!("{from} から音が出ていません"),
                                &format!("{name} が音を出していますが、myrec は {from} の音を取り込んでいます。会議を {name} で開いているときは、設定の「取り込むブラウザ」を {name} にしてください。"),
                                &[("open_settings", "設定を開く"), ("dismiss", "閉じる")],
                            );
                        }
                    }
                });
            }
            Some("mic_voice_processing_off") => {
                // エコー除去でマイクが無音になったので、補助プロセスがエコー除去なしで録り直した。次からもオフにする
                if let Some(args) = self.capture_args.lock().unwrap().as_mut() {
                    args["mic"]["voice_processing"] = json!(false);
                }
                let mut s = self.get_settings();
                if s.voice_processing {
                    s.voice_processing = false;
                    let _ = self.save_settings(s);
                }
                let mid = self.active.lock().unwrap().as_ref().map(|a| a.meeting_id.clone());
                let why = if v.get("reason").and_then(Value::as_str) == Some("browser_blocked") {
                    "エコー除去を使うと、ブラウザの音が取り込めませんでした。"
                } else {
                    "エコー除去を使うと、このマイクの音が入りませんでした。"
                };
                self.notices.raise(
                    "mic_voice_processing_off",
                    mid.as_deref(),
                    "エコー除去をオフにしました",
                    &format!("{why}エコー除去を切って録り直しています。スピーカーで聞くと相手の声がマイクにも入るので、イヤホンを使うのがおすすめです。"),
                    &[("dismiss", "閉じる")],
                );
            }
            _ => {}
        }
    }

    /// 補助プロセスが終わったら起動し直す（10分に3回まで）。文字起こし中なら、音声の取得もやり直す
    async fn restart_helper(self: &Arc<Self>) {
        let mid = || self.active.lock().unwrap().as_ref().map(|a| a.meeting_id.clone());
        let Some(exe) = self.helper_exe.clone() else { return };
        // 17.35 音声認識が固まってこちらから止めたときは、クラッシュの回数（10 分に 3 回）に数えない
        let ours = self.stall_kill.swap(false, std::sync::atomic::Ordering::SeqCst);
        let n = if ours { 1 } else {
            let mut r = self.helper_restarts.lock().unwrap();
            let now = std::time::Instant::now();
            r.retain(|t| now.duration_since(*t) < Duration::from_secs(600));
            r.push(now);
            r.len()
        };
        if n > 3 {
            self.notices.raise("helper", mid().as_deref(), "音声の取得が止まりました", "音声ヘルパーが何度も終了したため、起動し直すのをやめました。アプリを再起動してください。確定した字幕は保存されています。", &[("dismiss", "閉じる")]);
            return;
        }
        tokio::time::sleep(Duration::from_secs(1 << (n - 1))).await;
        // 復旧時の start_capture も停止と直列化し、停止後の古い引数での復活を防ぐ。
        let _guard = self.recording_lock.lock().await;
        let h = match HelperClient::spawn(&exe).await {
            Ok(h) => h,
            Err(e) => {
                crate::alog!("helper restart: {e}");
                self.notices.raise("helper", mid().as_deref(), "音声の取得が止まりました", "音声ヘルパーを起動し直せませんでした。アプリを再起動してください。確定した字幕は保存されています。", &[("dismiss", "閉じる")]);
                return;
            }
        };
        self.attach_helper(h.clone());
        let helper_run = self.active.lock().unwrap().as_ref().filter(|a| a.source == Source::Helper).map(|a| a.meeting_id.clone());
        if let Some(meeting_id) = helper_run {
            let args = self.capture_args.lock().unwrap().clone();
            if let Some(args) = args {
                match h.call("start_capture", args, Duration::from_secs(20)).await {
                    Ok(_) => {
                        self.notices.raise("helper", Some(&meeting_id), "音声の取得をつなぎ直しました", "音声ヘルパーが一度終了したため、起動し直して文字起こしを続けています。数秒分の音声が抜けている可能性があります。", &[("dismiss", "閉じる")]);
                    }
                    Err(e) => {
                        self.notices.raise("helper", Some(&meeting_id), "音声の取得が止まりました", &format!("音声ヘルパーを起動し直しましたが、音声を取り込めませんでした（{}）。文字起こしを止めて、もう一度始めてください。", e.message), &[("dismiss", "閉じる")]);
                    }
                }
            }
        }
    }

    /// 両方の系統の状態から、回の状態（running / degraded / failed）を決める
    fn refresh_run_state(&self, meeting_id: &str, run_id: &str) {
        let Ok(runs) = self.db.runs(meeting_id) else { return };
        let Some(run) = runs.into_iter().find(|r| r.id == run_id) else { return };
        if matches!(run.state, RunState::Stopping | RunState::Stopped) {
            return;
        }
        let running = run.tracks.iter().filter(|t| t.state == "running").count();
        let state = if running == run.tracks.len() && running > 0 {
            RunState::Running
        } else if running > 0 {
            RunState::Degraded
        } else {
            RunState::Failed
        };
        let _ = self.db.set_run_state(run_id, state, None);
        self.emit_run(meeting_id, run_id);
    }

    fn emit_run(&self, meeting_id: &str, run_id: &str) {
        if let Ok(runs) = self.db.runs(meeting_id) {
            if let Some(r) = runs.into_iter().find(|r| r.id == run_id) {
                self.sink.emit("run_state", json!({"meetingId": meeting_id, "run": r}));
            }
        }
    }

    // ---- 会議 ----
    pub fn list_meetings(&self, query: Option<&str>) -> Result<Vec<MeetingSummary>> {
        self.db.list_meetings(query)
    }

    /// 会議を開く。手元に無い音声がクラウドにあれば、裏で取ってくる
    pub fn get_meeting(self: &Arc<Self>, id: &str) -> Result<MeetingDetail> {
        let d = self.meeting_detail(id)?;
        self.fetch_cloud_audio(id);
        Ok(d)
    }

    pub fn meeting_detail(&self, id: &str) -> Result<MeetingDetail> {
        let m = self.db.meeting(id)?.ok_or_else(|| anyhow!("会議が見つかりません"))?;
        let (extra, speaker_names) = self.db.meeting_extra(id)?;
        Ok(MeetingDetail { meeting: m.meeting, utterances: self.db.utterances(id)?, runs: self.db.runs(id)?, bot: self.db.bot(id)?, gaps: self.db.gaps(id)?, extra, speaker_names })
    }

    pub fn create_meeting(&self, title: Option<&str>, meeting_url: Option<&str>) -> Result<Meeting> {
        let id = clock::new_id();
        let title = title.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| {
            format!("{} の会議", chrono::Local::now().format("%m/%d %H:%M"))
        });
        let url = meeting_url.map(str::trim).filter(|s| !s.is_empty());
        let m = self.db.create_meeting(&id, &title, url, &clock::utc_now(), clock::mono_ns())?;
        std::fs::create_dir_all(self.meeting_dir(&id))?;
        // 今の時間帯の予定と会議 URL が同じなら、その出席者を参加者として付ける
        if let Some(u) = url {
            let now = chrono::Utc::now();
            let hit = self.events_cache.lock().unwrap().values().find(|e| {
                let near = |s: &str, slack: i64| chrono::DateTime::parse_from_rfc3339(s).map(|t| (t.with_timezone(&chrono::Utc) - now).num_minutes().abs() <= slack).unwrap_or(false);
                e.url.as_deref().map(same_meeting_url).as_deref() == Some(&same_meeting_url(u)) && (near(&e.start, 30) || near(&e.end, 30))
            }).cloned();
            if let Some(e) = hit {
                self.attach_attendees(&id, &e.attendees);
            }
        }
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        Ok(m)
    }

    /// 予定の出席者を会議の参加者にする（17.2）。すでに参加者があれば何もしない
    fn attach_attendees(&self, meeting_id: &str, people: &[Person]) {
        if people.is_empty() {
            return;
        }
        if let Ok((Some(extra), _)) = self.db.meeting_extra(meeting_id) {
            if extra.get("participants").and_then(Value::as_array).map_or(false, |a| !a.is_empty()) {
                return;
            }
        }
        let list: Vec<Value> = people.iter().map(|p| json!({"name": p.name, "email": p.email})).collect();
        if self.put_extra(meeting_id, "participants", Value::Array(list)).is_ok() {
            self.sync_kick.notify_one();
        }
    }

    /// 利用者が会議名を直す。自分で付けた名前は、AI の名前付け（17.5）で上書きしない
    pub fn rename_meeting(&self, id: &str, title: &str) -> Result<()> {
        self.db.rename_meeting(id, title.trim())?;
        self.sink.emit("title_changed", json!({"meetingId": id, "title": title.trim()}));
        self.put_extra(id, "titleSource", json!("user"))?;
        self.sync_kick.notify_one();
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        Ok(())
    }

    pub async fn delete_meeting(self: &Arc<Self>, id: &str) -> Result<()> {
        let _ = self.stop_transcription(id).await;
        let bot = self.db.bot(id)?;
        if bot.state.is_active() {
            let _ = self.leave_bot(id).await;
        }
        self.db.delete_meeting(id)?;
        let _ = std::fs::remove_dir_all(self.meeting_dir(id));
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        Ok(())
    }

    pub async fn end_meeting(self: &Arc<Self>, id: &str) -> Result<()> {
        // この Mac が録音しているか（止める前に見る）
        let here = self.active_meeting().as_deref() == Some(id);
        let _ = self.stop_transcription(id).await;
        let bot = self.db.bot(id)?;
        if bot.state.is_active() {
            if let Err(e) = self.leave_bot(id).await {
                crate::alog!("leave bot: {e}");
            }
        }
        // ほかの端末が録音したまま止まった会議は、開いたままの回を閉じ、最後の字幕の終わりを会議の終わりにする。
        // 回の変化（run_state）は知らせない（まだ録音している端末の画面を、停止済みにしてしまうため）
        let open = if here { vec![] } else { self.db.open_runs(id)? };
        let ended_at = if open.is_empty() {
            clock::utc_now()
        } else {
            let m = self.db.meeting(id)?.ok_or_else(|| anyhow!("会議が見つかりません"))?;
            let max_end = self.db.max_end_ms(id)?.unwrap_or(0);
            for run_id in &open {
                self.db.set_run_state(run_id, RunState::Stopped, Some(max_end))?;
                for k in [TrackKind::Mic, TrackKind::Browser] {
                    let _ = self.db.set_track_state(run_id, k, "stopped", None);
                }
            }
            utc_after(&m.meeting.started_at, max_end)
        };
        self.db.set_meeting_status(id, MeetingStatus::Ended, Some(&ended_at))?;
        // 17.32 ボットの録音がもう手元にあれば、字幕の抜けを埋める（まだなら、取り込んだときに）
        self.spawn_backfill(id);
        self.sink.emit("status_changed", json!({"meetingId": id, "status": "ended", "endedAt": ended_at}));
        let (auto_title, auto_summary) = {
            let s = self.settings.read().unwrap();
            (s.auto_title, s.auto_summary)
        };
        // 論点整理モードの会議は、残りの字幕を待ってから議事メモにする（17.7）
        let issue_mode = self.db.meeting_extra(id).ok().and_then(|(e, _)| e).and_then(|e| e.get("issueMode").and_then(Value::as_bool)).unwrap_or(false);
        if issue_mode && self.bot_client().is_ok() {
            let (me, id) = (self.clone(), id.to_string());
            crate::rt::spawn(async move {
                for _ in 0..30 {
                    if me.db.pending_count(&id).unwrap_or(0) == 0 {
                        break;
                    }
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
                if let Err(e) = me.make_minutes(&id).await {
                    crate::alog!("minutes: {e:#}");
                    me.notices.raise("minutes_failed", Some(&id), "議事メモを作れませんでした", &format!("{e:#}。会議の「議事メモ」から作り直せます。"), &[("retry_minutes", "もう一度"), ("dismiss", "閉じる")]);
                }
                me.issue_runs.lock().unwrap().remove(&id);
            });
        }
        if auto_title && self.bot_client().is_err() {
            self.raise_title_failed(Some(id), "サーバーにログインしていません（設定の「アカウント」でログインしてください）");
        }
        if (auto_title || auto_summary) && self.bot_client().is_ok() {
            // 設定でオンのとき：残りの区間が文字になるのを少し待ってから、会議名を付け（17.5）、要約を作る
            let (me, id) = (self.clone(), id.to_string());
            crate::rt::spawn(async move {
                for _ in 0..30 {
                    if me.db.pending_count(&id).unwrap_or(0) == 0 {
                        break;
                    }
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
                if auto_title {
                    if let Err(e) = me.name_meeting(&id, false).await {
                        crate::alog!("auto title: {e:#}");
                        me.raise_title_failed(Some(&id), &format!("{e:#}"));
                    }
                }
                if auto_summary {
                    if let Err(e) = me.summarize_meeting(&id).await {
                        crate::alog!("auto summary: {e:#}");
                    }
                }
            });
        }
        self.cleanup_local_audio();
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        self.sync_kick.notify_one();
        Ok(())
    }

    pub fn update_utterance(&self, id: &str, text: &str) -> Result<Utterance> {
        let u = self.db.edit_utterance(id, text.trim(), &clock::utc_now())?;
        self.sink.emit("utterance", serde_json::to_value(&u)?);
        Ok(u)
    }

    /// 話者名を直す（17.2）。同期で他の端末にも届く
    pub fn rename_speaker(&self, meeting_id: &str, speaker: &str, from: Option<&str>, to: &str) -> Result<usize> {
        if !matches!(speaker, "me" | "browser") {
            bail!("話者が正しくありません");
        }
        if to.trim().chars().count() > 60 {
            bail!("名前が長すぎます（60文字まで）");
        }
        let n = self.db.rename_speaker(meeting_id, speaker, from.filter(|s| !s.is_empty()), to)?;
        self.sync_kick.notify_one();
        self.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
        Ok(n)
    }

    pub fn export_meeting(&self, id: &str, format: &str) -> Result<String> {
        Ok(export::export(&self.meeting_detail(id)?, format))
    }

    // ---- 文字起こし ----
    fn check_engine(&self, engine: EngineId) -> Result<()> {
        match engine {
            EngineId::Mac if !self.queue.has_engine(EngineId::Mac) => bail!("Mac 内蔵の音声認識を使えません（音声ヘルパーが起動していません）"),
            EngineId::Openai if !self.queue.has_engine(EngineId::Openai) => bail!("OpenAI の API キーが設定されていません。設定画面で入力してください。"),
            _ => Ok(()),
        }
    }

    fn begin_run(self: &Arc<Self>, meeting_id: &str, engine: Option<EngineId>, source: Source) -> Result<(TranscriptionRun, std::sync::mpsc::Sender<SessionMsg>, Arc<RwLock<EngineId>>)> {
        {
            let g = self.active.lock().unwrap();
            if let Some(a) = g.as_ref() {
                if a.meeting_id != meeting_id {
                    bail!("別の会議で文字起こし中です。先に停止してください。");
                }
                bail!("この会議ではすでに文字起こし中です。");
            }
        }
        let m = self.db.meeting(meeting_id)?.ok_or_else(|| anyhow!("会議が見つかりません"))?;
        if m.meeting.status != MeetingStatus::Active {
            self.db.set_meeting_status(meeting_id, MeetingStatus::Active, None)?;
        }
        let engine = engine.unwrap_or_else(|| self.settings.read().unwrap().default_engine);
        self.check_engine(engine)?;
        let run_id = clock::new_id();
        let started_ms = clock::meeting_ms(m.t0_mono_ns, clock::mono_ns());
        self.db.insert_run(&run_id, meeting_id, engine, started_ms.max(0))?;
        let eng = Arc::new(RwLock::new(engine));
        let mut s = Session::new(
            SessionConfig {
                meeting_id: meeting_id.to_string(),
                run_id: run_id.clone(),
                t0_mono_ns: m.t0_mono_ns,
                engine: eng.clone(),
                meeting_dir: self.meeting_dir(meeting_id),
                vad: self.vad.clone(),
                detector: self.detector,
            },
            self.db.clone(),
            self.sink.clone(),
            self.queue.notify.clone(),
        );
        s.set_notices(self.notices.clone());
        s.set_recognition_queue(self.queue.clone());
        let tx = session::spawn(s);
        let run = self.db.runs(meeting_id)?.into_iter().find(|r| r.id == run_id).context("run")?;
        let _ = source;
        Ok((run, tx, eng))
    }

    /// ブラウザの名前から対象の接頭辞：ヘルパーの一覧から探し、なければ既定の表
    async fn browser_prefixes_for(&self, name: &str) -> Vec<String> {
        if let Some(h) = self.helper() {
            if let Ok(v) = h.call("list_browsers", json!({}), Duration::from_secs(5)).await {
                if let Some(p) = v["browsers"].as_array().and_then(|a| a.iter().find(|b| b["name"] == name)).and_then(|b| b["bundle_prefixes"].as_array()) {
                    let p: Vec<String> = p.iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
                    if !p.is_empty() {
                        return p;
                    }
                }
            }
        }
        browser_prefixes(name)
    }

    /// 今回の音声対象。画像候補の選択にもこの値を使う。保存設定とは独立。
    pub fn current_audio_target(&self) -> Option<String> {
        let active = self.active.lock().unwrap();
        if !active.as_ref().is_some_and(|a| a.source == Source::Helper) { return None; }
        self.capture_args.lock().unwrap().as_ref()
            .and_then(|a| a["audio_target"].as_str().map(str::to_string))
    }

    async fn initial_audio_target(&self, meeting_id: &str, fallback: &str, opened_url: bool) -> (String, Vec<String>) {
        let url = if opened_url { self.db.meeting(meeting_id).ok().flatten().and_then(|m| m.meeting.meeting_url) } else { None };
        if let Some(h) = self.helper() {
            if let Ok(v) = h.call("list_browsers", json!({"url": url}), Duration::from_secs(5)).await {
                let apps = self.call_apps.lock().unwrap();
                let mut live: Vec<_> = apps.iter().filter(|a| a.input && a.output)
                    .filter_map(|a| crate::detect::classify(&a.bundle, &a.name).browser).collect();
                live.sort_unstable(); live.dedup();
                let name = if live.len() == 1 { live[0] } else if live.is_empty() && opened_url {
                    v["name"].as_str().unwrap_or(fallback)
                } else { fallback };
                let prefixes = v["browsers"].as_array()
                    .and_then(|bs| bs.iter().find(|b| b["name"] == name))
                    .and_then(|b| b["bundle_prefixes"].as_array())
                    .map(|ps| ps.iter().filter_map(|p| p.as_str().map(str::to_owned)).collect::<Vec<_>>())
                    .filter(|ps| !ps.is_empty()).unwrap_or_else(|| browser_prefixes(name));
                return (name.to_owned(), prefixes);
            }
        }
        (fallback.to_string(), browser_prefixes(fallback))
    }

    fn clear_browser_audio_notices(&self, meeting_id: &str) {
        self.notices.clear("browser_silent_after_change", Some(meeting_id));
        self.notices.clear("browser_no_audio", Some(meeting_id));
    }

    /// 録音を続けたまま今回の対象だけを替える。次回の設定は変えない。
    async fn switch_capture_browser(self: &Arc<Self>, name: &str, prefixes: Vec<String>, watch_elsewhere: bool) -> Result<()> {
        let helper = self.helper().ok_or_else(|| anyhow!("音声ヘルパーが起動していません"))?;
        if self.caption_active() {
            self.invalidate_captions();
            return self.select_caption_target(&helper, name).await;
        }
        let prefixes = with_meeting_apps(prefixes);
        helper
            .call("switch_browser", json!({"bundle_prefixes": prefixes, "call_prefixes": crate::detect::call_app_capture_prefixes(), "watch_elsewhere": watch_elsewhere}), Duration::from_secs(20))
            .await
            .map_err(|e| anyhow!("{}", e.message))?;
        if let Some(a) = self.capture_args.lock().unwrap().as_mut() {
            a["browser"]["bundle_prefixes"] = json!(prefixes);
            a["browser"]["watch_elsewhere"] = json!(watch_elsewhere);
            a["audio_target"] = json!(name);
        }
        if let Some(mid) = self.active_meeting() {
            self.clear_browser_audio_notices(&mid);
        }
        self.sink.emit("audio_target_changed", json!({"target": name}));
        crate::alog!("capture browser switched to {name} {prefixes:?} watch_elsewhere={watch_elsewhere}");
        Ok(())
    }

    /// 取り込むブラウザを選ぶ。録音中ならその場で切り替える（自分で選んだので、その録音ではもう自動で切り替えない）。
    /// 録音していなければ設定だけ変える
    pub async fn choose_capture_browser(self: &Arc<Self>, name: &str) -> Result<()> {
        let name = name.trim();
        if name.is_empty() {
            bail!("ブラウザを選んでください");
        }
        let session = self.active.lock().unwrap().as_ref().map(|a| a.run_id.clone());
        let _guard = self.recording_lock.lock().await;
        if self.active.lock().unwrap().as_ref().map(|a| a.run_id.clone()) != session { bail!("録音セッションが変わりました"); }
        let prefixes = self.browser_prefixes_for(name).await;
        if prefixes.is_empty() { bail!("音声対象のアプリを特定できません"); }
        let recording = self.active.lock().unwrap().as_ref().filter(|a| a.source == Source::Helper).map(|a| a.meeting_id.clone());
        match recording {
            Some(mid) => {
                self.switch_capture_browser(name, prefixes, false).await?;
                *self.browser_switched_from.lock().unwrap() = None;
                self.notices.clear("browser_switched", Some(&mid));
            }
            None => {
                let mut s = self.get_settings();
                s.browser = name.to_string();
                self.save_settings(s)?;
                self.sink.emit("settings_changed", json!({}));
            }
        }
        Ok(())
    }

    pub async fn start_transcription(self: &Arc<Self>, meeting_id: &str, engine: Option<EngineId>) -> Result<TranscriptionRun> {
        // 呼び出し元の画面が閉じても、開始と後始末を途中でキャンセルしない。
        let me = self.clone();
        let mid = meeting_id.to_string();
        crate::rt::spawn(async move {
            let _guard = me.recording_lock.lock().await;
            me.start_transcription_locked(&mid, engine).await
        }).await?
    }

    async fn start_transcription_locked(self: &Arc<Self>, meeting_id: &str, engine: Option<EngineId>) -> Result<TranscriptionRun> {
        self.start_transcription_with_url_locked(meeting_id, engine, false).await
    }

    async fn start_transcription_with_url_locked(self: &Arc<Self>, meeting_id: &str, engine: Option<EngineId>, opened_url: bool) -> Result<TranscriptionRun> {
        if let Some(a) = self.active.lock().unwrap().as_ref() {
            if a.meeting_id == meeting_id {
                return self.db.runs(meeting_id)?.into_iter().find(|r| r.id == a.run_id).context("run");
            }
            bail!("別の会議で文字起こし中です。先に停止してください。");
        }
        // 音声の確認のテスト中なら、先に止める（テストが音を受け取ってしまわないように）
        if self.audio_test.lock().unwrap().is_some() {
            self.stop_audio_test().await;
        }
        let helper = self.helper().ok_or_else(|| anyhow!("音声ヘルパーが起動していないため、音声を取得できません"))?;
        let (run, tx, eng) = self.begin_run(meeting_id, engine, Source::Helper)?;
        // 最初の await・navigate より先に、この Mac の録音先を確定する。
        *self.active.lock().unwrap() = Some(Active { meeting_id: meeting_id.into(), run_id: run.id.clone(), tx: tx.clone(), source: Source::Helper, engine: eng, caption_restore: None, feeder: None, _awake: crate::awake::Awake::hold() });
        self.sink.emit("navigate", json!({"route": format!("#/meeting/{meeting_id}"), "fromStart": true}));
        let result = async {
            // 開始中であることを、ブラウザの一覧や音声の開始を待たずに画面へ知らせる
            self.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
            let st = self.settings.read().unwrap().clone();
            let (target, prefixes, watch_elsewhere) = match self.capture_override.lock().unwrap().take() {
                Some((name, prefixes, _)) => (name, prefixes, false),
                None => (String::new(), vec![], true),
            };
            let (target, prefixes) = if target.is_empty() { self.initial_audio_target(meeting_id, &st.browser, opened_url).await } else {
                let prefixes = if prefixes.is_empty() { self.browser_prefixes_for(&target).await } else { prefixes };
                (target, prefixes)
            };
            let prefixes = with_meeting_apps(prefixes);
            *self.browser_switched_from.lock().unwrap() = None;
            self.mic_muted.store(false, std::sync::atomic::Ordering::SeqCst);
            self.db.insert_track(&clock::new_id(), &run.id, TrackKind::Mic, None, None)?;
            self.db.insert_track(&clock::new_id(), &run.id, TrackKind::Browser, Some(&target), None)?;
            let args = json!({"audio_target": target, "mic": {"enabled": true, "device_uid": st.mic_device_uid, "voice_processing": st.voice_processing},
                              "browser": {"enabled": true, "bundle_prefixes": prefixes, "call_prefixes": crate::detect::call_app_capture_prefixes(), "watch_elsewhere": watch_elsewhere}});
            *self.capture_args.lock().unwrap() = Some(args.clone());
            crate::alog!("recording start: meeting {meeting_id} run {} browser={} prefixes={:?} mic={:?} voice_processing={}", run.id, target, prefixes, st.mic_device_uid, st.voice_processing);
            let r = helper.call("start_capture", args, Duration::from_secs(20)).await;
            if let Err(e) = &r {
                crate::alog!("start_capture failed: {} {}", e.kind, e.message);
            }
            if let Err(e) = r {
                if e.message.contains("not authorized") || e.message.contains("denied") {
                    self.notices.raise("permission", Some(meeting_id), "音声を取るには許可が必要です", "マイクと「システムオーディオ録音」を許可してください。ブラウザの音だけを取り込み、画面は保存しません。", &[("open_privacy", "システム設定を開く"), ("dismiss", "あとで")]);
                }
                bail!("音声の取得を開始できませんでした：{}", e.message);
            }
            self.db.set_run_state(&run.id, RunState::Running, None)?;
            self.refresh_run_state(meeting_id, &run.id);
            self.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
            Ok(self.db.runs(meeting_id)?.into_iter().find(|r| r.id == run.id).context("run")?)
        }.await;
        if result.is_err() {
            let _ = self.stop_transcription_locked(meeting_id).await;
            let _ = self.db.set_run_state(&run.id, RunState::Failed, None);
            self.emit_run(meeting_id, &run.id);
        }
        result
    }

    /// 試験用：WAV ファイルを系統の音声として流す。speed=0 なら待たずに流す
    pub async fn start_transcription_from_files(self: &Arc<Self>, meeting_id: &str, engine: Option<EngineId>, files: Vec<(TrackKind, PathBuf)>, speed: f64) -> Result<TranscriptionRun> {
        let _guard = self.recording_lock.lock().await;
        let (run, tx, eng) = self.begin_run(meeting_id, engine, Source::Files)?;
        for (k, p) in &files {
            self.db.insert_track(&clock::new_id(), &run.id, *k, Some(&p.file_name().unwrap_or_default().to_string_lossy()), None)?;
        }
        self.db.set_run_state(&run.id, RunState::Running, None)?;
        let mut tracks = vec![];
        for (k, p) in files {
            tracks.push((k, audio::read_wav_16k_mono(&p)?));
        }
        let start_ns = clock::mono_ns();
        let tx2 = tx.clone();
        let feeder = crate::rt::spawn(async move {
            let longest = tracks.iter().map(|(_, s)| s.len()).max().unwrap_or(0);
            let mut pos = 0usize;
            while pos < longest {
                for (k, s) in &tracks {
                    if pos < s.len() {
                        let end = (pos + 1600).min(s.len());
                        let mono_ns = start_ns + (pos as i64) * 1_000_000_000 / 16_000;
                        if tx2.send(SessionMsg::Chunk(AudioChunk { track: *k, mono_ns, pcm: s[pos..end].to_vec() })).is_err() {
                            return;
                        }
                    }
                }
                pos += 1600;
                if speed > 0.0 {
                    tokio::time::sleep(Duration::from_secs_f64(0.1 / speed)).await;
                }
            }
        });
        *self.active.lock().unwrap() = Some(Active { meeting_id: meeting_id.into(), run_id: run.id.clone(), tx, source: Source::Files, engine: eng, caption_restore: None, feeder: Some(feeder), _awake: crate::awake::Awake::hold() });
        self.emit_run(meeting_id, &run.id);
        Ok(self.db.runs(meeting_id)?.into_iter().find(|r| r.id == run.id).context("run")?)
    }

    /// 試験用：ファイルを流し終えるまで待つ
    pub async fn wait_feeder(&self) {
        let h = self.active.lock().unwrap().as_mut().and_then(|a| a.feeder.take());
        if let Some(h) = h {
            let _ = h.await;
        }
    }

    pub async fn stop_transcription(self: &Arc<Self>, meeting_id: &str) -> Result<()> {
        let me = self.clone();
        let mid = meeting_id.to_string();
        crate::rt::spawn(async move {
            let _guard = me.recording_lock.lock().await;
            me.stop_transcription_locked(&mid).await
        }).await?
    }

    async fn stop_transcription_locked(self: &Arc<Self>, meeting_id: &str) -> Result<()> {
        let a = {
            let mut g = self.active.lock().unwrap();
            match g.as_ref() {
                Some(a) if a.meeting_id == meeting_id => g.take().unwrap(),
                _ => return Ok(()),
            }
        };
        if a.caption_restore.is_some() {
            self.queue.clear_captions(None);
            self.sink.emit("caption_invalidated", json!({"meetingId":meeting_id, "runId":a.run_id}));
        }
        self.capture_args.lock().unwrap().take();
        self.capture_override.lock().unwrap().take();
        self.browser_switched_from.lock().unwrap().take();
        self.notices.clear("browser_switched", Some(meeting_id));
        self.clear_browser_audio_notices(meeting_id);
        self.sink.emit("audio_target_changed", json!({"target": null}));
        self.capture_target.lock().unwrap().clear();
        let _ = self.db.set_run_state(&a.run_id, RunState::Stopping, None);
        self.emit_run(meeting_id, &a.run_id);
        crate::alog!("recording stop: meeting {meeting_id} run {}", a.run_id);
        if let Some(f) = a.feeder {
            f.abort();
        }
        if a.source == Source::Helper {
            if let Some(h) = self.helper() {
                if h.call("stop_capture", json!({}), Duration::from_secs(10)).await.is_err() {
                    // 停止を確認できない補助プロセスへ、次の録音を重ねない。
                    h.kill();
                }
            }
        }
        let (rtx, rrx) = tokio::sync::oneshot::channel();
        let _ = a.tx.send(SessionMsg::Stop(rtx));
        let files = tokio::time::timeout(Duration::from_secs(30), rrx).await.ok().and_then(|r| r.ok()).unwrap_or_default();
        let m = self.db.meeting(meeting_id)?.context("meeting")?;
        let stopped_ms = clock::meeting_ms(m.t0_mono_ns, clock::mono_ns());
        self.db.set_run_state(&a.run_id, RunState::Stopped, Some(stopped_ms))?;
        for k in [TrackKind::Mic, TrackKind::Browser] {
            let _ = self.db.set_track_state(&a.run_id, k, "stopped", None);
            self.sink.emit("speaking", json!({"meetingId": meeting_id, "speaker": k.speaker(), "active": false}));
        }
        self.emit_run(meeting_id, &a.run_id);
        // 17.35 録音中に音声認識が固まっていたら、録音を終えたいま補助プロセスを起動し直す
        if a.source == Source::Helper && self.stall_pending.swap(false, std::sync::atomic::Ordering::SeqCst) {
            if let Some(h) = self.helper() {
                crate::alog!("stall: recording ended; restarting helper now");
                self.stall_kill.store(true, std::sync::atomic::Ordering::SeqCst);
                h.kill();
            }
        }
        // 5分ごとの WAV を1つの圧縮ファイルにまとめる（時間がかかるので別スレッド）
        let me = self.clone();
        let dir = self.meeting_dir(meeting_id);
        let run_id = a.run_id.clone();
        let mid = meeting_id.to_string();
        let job = tokio::task::spawn_blocking(move || {
            let mut attached = false;
            for (k, chunks) in files {
                if chunks.is_empty() {
                    continue;
                }
                let out = dir.join(format!("{}-{}.m4a", k.as_str(), run_id));
                match audio::finalize_track(&chunks, &out) {
                    Ok(p) => {
                        let _ = me.db.set_track_audio(&run_id, k, &p.to_string_lossy());
                        attached = true;
                    }
                    Err(e) => crate::alog!("finalize {}: {e:#}", out.display()),
                }
            }
            // 開いている詳細の画面が、まとまった音声を拾って再生のバーを出せるように知らせる
            if attached {
                me.sink.emit("meeting_changed", json!({"meetingId": mid}));
            }
            me.cleanup_local_audio();
        });
        {
            let mut g = self.finalizing.lock().unwrap();
            g.retain(|h| !h.is_finished());
            g.push(job);
        }
        self.queue.notify.notify_one();
        self.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
        Ok(())
    }

    pub fn active_meeting(&self) -> Option<String> {
        self.active.lock().unwrap().as_ref().map(|a| a.meeting_id.clone())
    }

    // ---- 設定・秘密 ----
    pub fn get_settings(&self) -> Settings {
        self.settings.read().unwrap().clone()
    }

    pub fn save_settings(self: &Arc<Self>, mut s: Settings) -> Result<Settings> {
        let old = self.get_settings();
        {
            let cur = self.settings.read().unwrap();
            s.openai_key_set = cur.openai_key_set;
            s.openai_key_from_server = cur.openai_key_from_server;
        }
        s.server_token_set = self.secrets.get(secrets::SERVER_TOKEN).is_some();
        // 画面はこの項目を知らないので、前の値を引き継ぐ。同期を切り替えたら「決めた」ことにする
        s.cloud_sync_decided = s.cloud_sync_decided || old.cloud_sync_decided || old.cloud_sync != s.cloud_sync;
        s.cloud_sync_audio_decided = s.cloud_sync_audio_decided || old.cloud_sync_audio_decided || old.cloud_sync_audio != s.cloud_sync_audio;
        // 単語登録は set_vocabulary で変える（設定画面の自動保存で、古い一覧に戻さないため）
        s.vocabulary = old.vocabulary.clone();
        s.vocabulary_updated_at = old.vocabulary_updated_at.clone();
        // ログイン中のユーザーはコアが決める（画面から送られた値は使わない）
        if !self.account_write.load(std::sync::atomic::Ordering::Relaxed) {
            s.account_user_id = old.account_user_id.clone();
            s.account_email = old.account_email.clone();
            s.account_name = old.account_name.clone();
            s.account_role = old.account_role.clone();
        }
        std::fs::create_dir_all(&self.data_dir)?;
        let tmp = self.data_dir.join("settings.json.part");
        std::fs::write(&tmp, serde_json::to_vec_pretty(&s)?)?;
        std::fs::rename(&tmp, self.data_dir.join("settings.json"))?;
        *self.settings.write().unwrap() = s.clone();
        if old.server_url != s.server_url {
            self.reload_bot();
        }
        // 17.41 ボットの名前を変えたら、サーバーのユーザー設定にも書く（ほかの端末も同じ名前になる）
        if old.bot_name != s.bot_name && !s.bot_name.trim().is_empty() {
            if let Ok(c) = self.bot_client() {
                let name = s.bot_name.trim().to_string();
                crate::rt::spawn(async move {
                    if let Err(e) = c.put_bot_name(&name).await {
                        crate::alog!("prefs push: {e:#}");
                    }
                });
            }
        }
        if old.detect_enabled != s.detect_enabled {
            if let Some(h) = self.helper() {
                let on = s.detect_enabled;
                crate::rt::spawn(async move {
                    let _ = h.call("watch_calls", json!({"on": on}), Duration::from_secs(5)).await;
                });
            }
            if !s.detect_enabled {
                self.set_call_prompt(None);
            }
        }
        if old.cloud_sync != s.cloud_sync || old.cloud_sync_audio != s.cloud_sync_audio || old.server_url != s.server_url {
            if !s.cloud_sync {
                self.set_sync_status(|st| *st = SyncStatus { state: "off".into(), ..Default::default() });
            }
            self.sync_kick.notify_one();
        }
        Ok(s)
    }

    pub fn set_openai_key(self: &Arc<Self>, key: Option<&str>) -> Result<()> {
        let key = key.map(str::trim).filter(|k| !k.is_empty());
        self.secrets.set(secrets::OPENAI_KEY, key)?;
        self.reload_openai();
        if key.is_none() {
            // この Mac のキーを消したら、サーバーに置いたキーがあればそれを使う
            let me = self.clone();
            crate::rt::spawn(async move { me.refresh_server_openai_key().await });
        }
        if key.is_some() {
            // キーを直したら、止めていた区間を送り直す
            let _ = self.db.release_held(None, EngineId::Openai);
            self.notices.clear("openai_key", None);
            self.queue.notify.notify_one();
        }
        Ok(())
    }

    /// この Mac のキー（サーバーのキーは受け取らない）
    fn openai_key(&self) -> Option<String> {
        self.secrets.get(secrets::OPENAI_KEY)
    }

    /// この Mac のキーがあれば直接、なければサーバーの中継（サーバーにキーがあるとき）で OpenAI を使う
    fn reload_openai(&self) {
        let key = self.openai_key();
        let relay = key.is_none() && *self.server_openai.read().unwrap();
        {
            let mut st = self.settings.write().unwrap();
            st.openai_key_set = key.is_some() || relay;
            st.openai_key_from_server = relay;
        }
        let e: Option<Arc<dyn Engine>> = match key {
            Some(k) => Some(Arc::new(OpenAiEngine::new(k).with_hints(self.hints.clone())) as Arc<dyn Engine>),
            None if relay => self.bot_client().ok().map(|c| Arc::new(RelayEngine::new(&c.base, &c.token)) as Arc<dyn Engine>),
            None => None,
        };
        self.queue.set_engine(EngineId::Openai, e);
    }

    /// サーバーに OpenAI のキーがあるかを確かめ直す（この Mac にキーがあれば確かめない）
    pub async fn refresh_server_openai_key(self: &Arc<Self>) {
        self.pull_vocabulary().await;
        self.pull_prefs().await;
        if self.secrets.get(secrets::OPENAI_KEY).is_some() {
            return;
        }
        let Ok(c) = self.bot_client() else {
            *self.server_openai.write().unwrap() = false;
            self.reload_openai();
            return;
        };
        match c.openai_configured().await {
            Ok(has) => {
                let had = *self.server_openai.read().unwrap();
                *self.server_openai.write().unwrap() = has;
                self.reload_openai();
                if has && !had {
                    // 使えるようになったので、止めていた区間を送り直す
                    let _ = self.db.release_held(None, EngineId::Openai);
                    self.notices.clear("openai_key", None);
                    self.queue.notify.notify_one();
                }
            }
            Err(e) => crate::alog!("server openai: {e:#}"), // つながらないときは前の値のまま
        }
    }

    /// 単語登録を変える：空と重なりを除いて保存し、サーバーにも置く（ほかの端末・ブラウザ版・iPhone と同じにする）
    pub fn set_vocabulary(self: &Arc<Self>, terms: &[String]) -> Vec<String> {
        let terms = clean_vocabulary(terms);
        self.write_vocabulary(Some(terms.clone()), clock::utc_now());
        let me = self.clone();
        crate::rt::spawn(async move { me.push_vocabulary().await });
        terms
    }

    /// 単語登録をサーバーに置く
    async fn push_vocabulary(self: &Arc<Self>) {
        let Ok(c) = self.bot_client() else { return };
        let terms = self.settings.read().unwrap().vocabulary.clone();
        match c.put_vocabulary(&terms).await {
            Ok(Some(at)) => self.write_vocabulary(None, at),
            Ok(None) => {}
            Err(e) => crate::alog!("vocabulary push: {e:#}"),
        }
    }

    /// 17.41 ボットの名前はサーバーのユーザー設定（全端末で同じ）。サーバーにあれば採る。
    /// まだなく、手元で名前を変えていれば送る（前からの名前を引き継ぐ）
    pub async fn pull_prefs(self: &Arc<Self>) {
        let Ok(c) = self.bot_client() else { return };
        let local = self.settings.read().unwrap().bot_name.clone();
        match c.pref_bot_name().await {
            Ok(Some(Some(name))) if name != local => {
                let s = {
                    let mut s = self.settings.write().unwrap();
                    s.bot_name = name;
                    s.clone()
                };
                let tmp = self.data_dir.join("settings.json.part");
                if let Ok(b) = serde_json::to_vec_pretty(&s) {
                    if std::fs::write(&tmp, b).is_ok() {
                        let _ = std::fs::rename(&tmp, self.data_dir.join("settings.json"));
                    }
                }
                self.sink.emit("settings_changed", json!({}));
            }
            Ok(Some(None)) if !local.trim().is_empty() && local.trim() != "myrec 録音" => {
                if let Err(e) = c.put_bot_name(local.trim()).await {
                    crate::alog!("prefs push: {e:#}");
                }
            }
            Ok(_) => {}
            Err(e) => crate::alog!("prefs pull: {e:#}"),
        }
    }

    /// サーバーの単語登録が手元より新しければ採る。手元の方が新しければ送る
    pub async fn pull_vocabulary(self: &Arc<Self>) {
        let Ok(c) = self.bot_client() else { return };
        let (local, local_at) = {
            let s = self.settings.read().unwrap();
            (s.vocabulary.clone(), s.vocabulary_updated_at.clone())
        };
        match c.vocabulary().await {
            Ok(Some((terms, Some(at)))) if at > local_at => {
                if terms != local || at != local_at {
                    self.write_vocabulary(Some(terms), at);
                    self.sink.emit("settings_changed", json!({}));
                }
            }
            Ok(Some((_, at))) if !local.is_empty() && at.as_deref().unwrap_or("") < local_at.as_str() => self.push_vocabulary().await,
            Ok(_) => {}
            Err(e) => crate::alog!("vocabulary pull: {e:#}"),
        }
    }

    /// 単語登録（と時刻）を、画面を通さずに書き換える
    fn write_vocabulary(&self, terms: Option<Vec<String>>, at: String) {
        let s = {
            let mut s = self.settings.write().unwrap();
            if let Some(t) = terms {
                s.vocabulary = t;
            }
            s.vocabulary_updated_at = at;
            s.clone()
        };
        *self.hints.write().unwrap() = s.vocabulary.clone();
        let tmp = self.data_dir.join("settings.json.part");
        if let Ok(b) = serde_json::to_vec_pretty(&s) {
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, self.data_dir.join("settings.json"));
            }
        }
    }

    // ---- 要約（CONTRACTS.md 15章）----

    /// 会議の要約を作る。字幕・メモ・印をサーバーに送り、返ってきた要約を会議に保存する
    pub async fn summarize_meeting(self: &Arc<Self>, id: &str) -> Result<Value> {
        let c = self.bot_client().map_err(|_| anyhow!("要約にはサーバーへのログインが必要です（設定の「アカウント」）"))?;
        if !self.summarizing.lock().unwrap().insert(id.to_string()) {
            bail!("この会議の要約を作っているところです");
        }
        let r = self.summarize_inner(&c, id).await;
        self.summarizing.lock().unwrap().remove(id);
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        r
    }

    async fn summarize_inner(&self, c: &BotClient, id: &str) -> Result<Value> {
        let d = self.meeting_detail(id)?;
        let utts: Vec<Value> = d
            .utterances
            .iter()
            .filter(|u| !u.hidden && !u.text.trim().is_empty())
            .map(|u| {
                let who = d.speaker_names.get(&u.id).map(String::as_str).unwrap_or(if u.speaker == Speaker::Me { "自分" } else { "相手" });
                json!({"ms": u.start_ms, "speaker": who, "text": u.text})
            })
            .collect();
        if utts.is_empty() {
            bail!("字幕がないため、要約を作れません");
        }
        let extra = d.extra.unwrap_or(json!({}));
        let body = json!({
            "title": d.meeting.title,
            "language": self.settings.read().unwrap().language,
            "startedAt": d.meeting.started_at,
            "utterances": utts,
            "notes": ai_notes(&extra),
            "prepFiles": prep::ai_prep_files(&extra),
            "highlights": extra.get("highlights").cloned().unwrap_or(json!([])),
            "keepTodos": extra["summaryData"]["todos"],
        });
        let v = c.summarize(&body).await?;
        let summary = v.get("summary").cloned().context("サーバーの応答に要約がありません")?;
        self.put_extra(id, "summary", v.get("text").cloned().unwrap_or(Value::Null))?;
        self.put_extra(id, "summaryData", summary.clone())?;
        self.sync_kick.notify_one();
        Ok(summary)
    }

    // ---- 会議名を AI で付ける（CONTRACTS.md 17.5）----

    /// 字幕・参加者・メモから「相手｜テーマ」の会議名を付ける。
    /// force=false（会議を終えたとき）は、利用者が自分で付けた名前と、字幕の短い会議には何もしない（None を返す）
    pub async fn name_meeting(self: &Arc<Self>, id: &str, force: bool) -> Result<Option<String>> {
        let c = self.bot_client().map_err(|_| anyhow!("会議名を付けるにはサーバーへのログインが必要です（設定の「アカウント」）"))?;
        let d = self.meeting_detail(id)?;
        let extra = d.extra.clone().unwrap_or(json!({}));
        if !force && extra.get("titleSource").and_then(Value::as_str) == Some("user") {
            return Ok(None);
        }
        let utts: Vec<Value> = d
            .utterances
            .iter()
            .filter(|u| !u.hidden && !u.text.trim().is_empty())
            .map(|u| {
                let who = d.speaker_names.get(&u.id).map(String::as_str).unwrap_or(if u.speaker == Speaker::Me { "自分" } else { "相手" });
                json!({"ms": u.start_ms, "speaker": who, "text": u.text})
            })
            .collect();
        let chars: usize = d.utterances.iter().filter(|u| !u.hidden).map(|u| u.text.trim().chars().count()).sum();
        if chars < TITLE_MIN_CHARS {
            if force {
                bail!("字幕が短いため、会議名を付けられません");
            }
            return Ok(None);
        }
        let body = json!({
            "title": d.meeting.title,
            "language": self.settings.read().unwrap().language,
            "utterances": utts,
            "participants": extra.get("participants").cloned().unwrap_or(json!([])),
            "organizer": extra.get("organizer").cloned().unwrap_or(Value::Null),
            "notes": ai_notes(&extra),
            "prepFiles": prep::ai_prep_files(&extra),
        });
        let title = c.title(&body).await?;
        // 待っているあいだに利用者が名前を直していたら、そちらを残す
        if !force {
            if let Ok((Some(e), _)) = self.db.meeting_extra(id) {
                if e.get("titleSource").and_then(Value::as_str) == Some("user") {
                    return Ok(None);
                }
            }
        }
        self.db.rename_meeting(id, &title)?;
        self.sink.emit("title_changed", json!({"meetingId": id, "title": title}));
        self.put_extra(id, "titleSource", json!("ai"))?;
        self.sync_kick.notify_one();
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        Ok(Some(title))
    }

    /// AI の会議名を付けられなかったことを知らせる（黙って失敗すると、名前が変わらない理由が分からないため）
    fn raise_title_failed(&self, meeting_id: Option<&str>, why: &str) {
        let why = why.lines().next().unwrap_or(why);
        self.notices.raise(
            "title_failed",
            meeting_id,
            "AI で会議名を付けられませんでした",
            &format!("{why}。会議の「…」→「AI で名前を付け直す」でも付けられます。"),
            &[("retry_title", "もう一度"), ("dismiss", "閉じる")],
        );
    }

    /// 名前が既定（「11/30 13:03 の会議」）のまま終わった、最近の会議に名前を付ける。
    /// 起動・ログインのあとに呼ぶ（名前付けが入る前に終えた会議や、失敗した会議を拾う）。失敗したら知らせて止める
    pub async fn name_unnamed_meetings(self: &Arc<Self>) {
        if !self.settings.read().unwrap().auto_title || self.bot_client().is_err() {
            return;
        }
        if self.naming_sweep.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        let since = (chrono::Utc::now() - chrono::Duration::days(14)).to_rfc3339();
        let list = self.db.list_meetings(None).unwrap_or_default();
        let mut done = 0;
        for m in list.iter().filter(|m| m.status == MeetingStatus::Ended && m.started_at.as_str() >= since.as_str() && is_default_title(&m.title)).take(20) {
            if self.db.is_remote(&m.id) {
                continue;
            }
            match self.name_meeting(&m.id, false).await {
                Ok(Some(t)) => {
                    done += 1;
                    crate::alog!("named {}: {t}", m.id);
                }
                Ok(None) => {}
                Err(e) => {
                    crate::alog!("name sweep {}: {e:#}", m.id);
                    self.raise_title_failed(None, &format!("{e:#}"));
                    break;
                }
            }
        }
        if done > 0 {
            self.notices.clear("title_failed", None);
        }
        self.naming_sweep.store(false, std::sync::atomic::Ordering::SeqCst);
    }

    /// 単語登録の候補（15章）：同期した会議から Claude が挙げる。登録は画面で選んでから save_vocabulary で
    pub async fn suggest_vocabulary(&self) -> Result<Value> {
        let c = self.bot_client().map_err(|_| anyhow!("候補を作るにはサーバーへのログインが必要です（設定の「アカウント」）"))?;
        c.suggest_vocabulary(false).await
    }

    /// 単語登録をまだ自動で作っていないアカウントなら、これまでの会議から作って登録する（アカウントで1回。起動のあとに呼ぶ）
    pub async fn seed_vocabulary(self: &Arc<Self>) {
        let Ok(c) = self.bot_client() else { return };
        if c.vocabulary_seeded().await.unwrap_or(true) {
            return;
        }
        match c.suggest_vocabulary(true).await {
            Ok(v) => {
                let added: Vec<String> = v["added"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
                if let Some(terms) = v["vocabulary"]["terms"].as_array() {
                    let terms: Vec<String> = terms.iter().filter_map(|x| x.as_str().map(str::to_string)).collect();
                    let at = v["vocabulary"]["updatedAt"].as_str().unwrap_or("").to_string();
                    self.write_vocabulary(Some(terms), at);
                    self.sink.emit("settings_changed", json!({}));
                }
                if !added.is_empty() {
                    let head: Vec<&str> = added.iter().take(12).map(String::as_str).collect();
                    self.notices.raise(
                        "vocab_seeded",
                        None,
                        &format!("これまでの会議から {}語を単語登録しました", added.len()),
                        &format!("{}{}。音声認識・要約・会議名がこの表記に寄ります。設定の「単語登録」で確かめて、要らない語は消せます。", head.join("、"), if added.len() > 12 { " ほか" } else { "" }),
                        &[("open_settings", "単語登録を見る"), ("dismiss", "閉じる")],
                    );
                }
            }
            Err(e) => crate::alog!("vocabulary seed: {e:#}"),
        }
    }

    // ---- 議事メモの共有リンク（CONTRACTS.md 17.10）----

    /// op：get（今のリンク）・create（作る。先に同期してクラウドに会議を置く）・revoke（止める）
    pub async fn share_link(self: &Arc<Self>, meeting_id: &str, op: &str) -> Result<Option<String>> {
        let c = self.bot_client().map_err(|_| anyhow!("共有リンクにはサーバーへのログインが必要です（設定の「アカウント」）"))?;
        if op == "create" {
            if !self.settings.read().unwrap().cloud_sync {
                bail!("共有リンクを作るには、設定の「クラウド同期」をオンにしてください");
            }
            let _ = self.sync_now().await;
        }
        c.share_link(meeting_id, op).await
    }

    // ---- マイクのミュート（CONTRACTS.md 17.9）----

    /// 記録中の会議で、自分のマイクをミュートする・戻す。ミュート中の自分の声は字幕にも録音にも入れない
    pub fn set_mic_muted(&self, meeting_id: &str, on: bool) -> Result<()> {
        let g = self.active.lock().unwrap();
        let a = g.as_ref().filter(|a| a.meeting_id == meeting_id).ok_or_else(|| anyhow!("この会議は文字起こし中ではありません"))?;
        a.tx.send(SessionMsg::MicMuted(on)).map_err(|_| anyhow!("文字起こしが止まっています"))?;
        self.mic_muted.store(on, std::sync::atomic::Ordering::SeqCst);
        crate::alog!("mic muted={on} meeting {meeting_id}");
        self.sink.emit("mic_muted", json!({"meetingId": meeting_id, "muted": on}));
        Ok(())
    }

    pub fn mic_muted(&self) -> bool {
        self.mic_muted.load(std::sync::atomic::Ordering::SeqCst)
    }

    // ---- 会議中の同期（CONTRACTS.md 17.11）----

    /// 会議の追加情報を書き、ほかの端末にも流す（事件 extra_changed）
    pub fn put_extra(&self, meeting_id: &str, key: &str, value: Value) -> Result<()> {
        self.db.set_meeting_extra(meeting_id, key, value.clone())?;
        self.sink.emit("extra_changed", json!({"meetingId": meeting_id, "key": key, "value": value}));
        Ok(())
    }

    /// ほかの端末から届いた変化を、手元の会議に取り込んで画面に知らせる（流し返さない）
    pub fn apply_live(self: &Arc<Self>, v: &Value) {
        if v["device"].as_str() == Some(self.device_id.as_str()) {
            return;
        }
        let Some(mid) = v["meetingId"].as_str() else { return };
        let data = &v["data"];
        let known = self.db.meeting(mid).ok().flatten().is_some();
        // ほかの端末で始まったばかりの会議：次の同期（30 秒ごと）を待たずに取りに行く
        if !known && data["status"] != "ended" {
            let mut at = self.live_unknown_at.lock().unwrap();
            if at.map_or(true, |t| t.elapsed() >= Duration::from_secs(5)) {
                *at = Some(std::time::Instant::now());
                self.sync_kick.notify_one();
            }
        }
        let remote = |mut p: Value| {
            p["_remote"] = json!(true);
            p
        };
        match v["kind"].as_str().unwrap_or("") {
            "utterance" => {
                // 自分が記録している会議には取り込まない（字幕を作っているのは自分）
                if !known || self.active_meeting().as_deref() == Some(mid) {
                    return;
                }
                if let Ok(u) = serde_json::from_value::<Utterance>(data.clone()) {
                    if u.meeting_id != mid { return; }
                    // 遅れて届いた、隠す前の字幕（隠しても revision は上がらない）
                    if !u.hidden && self.db.utterance(&u.id).ok().flatten().is_some_and(|h| h.hidden && h.revision >= u.revision) { return; }
                    let name = data["speakerName"].as_str().filter(|s| s.chars().count() <= 60);
                    if let Ok(saved) = self.db.upsert_utterance_with_speaker(&u, u.hidden.then_some("echo"), name) {
                        let mut payload = serde_json::to_value(&saved).unwrap_or_default();
                        if let Ok(Some(n)) = self.db.utterance_speaker_name(&saved.id) {
                            payload["speakerName"] = json!(n);
                        }
                        self.sink.emit("utterance", remote(payload));
                    }
                }
            }
            "extra" => {
                let Some(key) = data["key"].as_str() else { return };
                if !known || !LIVE_EXTRA_KEYS.contains(&key) {
                    return;
                }
                let value = data["value"].clone();
                let _ = self.db.set_meeting_extra(mid, key, value.clone());
                match key {
                    "issues" => self.sink.emit("issues_changed", remote(json!({"meetingId": mid, "issues": value}))),
                    "captures" => self.sink.emit("captures_changed", remote(json!({"meetingId": mid, "captures": value}))),
                    "highlights" => self.sink.emit("highlights_changed", remote(json!({"meetingId": mid, "highlights": value}))),
                    _ => {}
                }
                self.sink.emit("extra_changed", remote(json!({"meetingId": mid, "key": key, "value": value})));
                if !matches!(key, "notes" | "prep" | "issues" | "captures" | "highlights") {
                    self.sink.emit("meeting_changed", remote(json!({"meetingId": mid})));
                }
            }
            "title" => {
                if let (true, Some(t)) = (known, data["title"].as_str()) {
                    let _ = self.db.rename_meeting(mid, t);
                    self.sink.emit("meeting_changed", remote(json!({"meetingId": mid})));
                }
            }
            "status" => {
                // ほかの端末で終えた会議（自分が記録しているものは自分で終える）
                if known && data["status"] == "ended" && self.active_meeting().as_deref() != Some(mid) {
                    let _ = self.db.set_meeting_status(mid, MeetingStatus::Ended, data["endedAt"].as_str());
                    self.sink.emit("meeting_changed", remote(json!({"meetingId": mid})));
                }
            }
            "run" => self.sink.emit("run_state", remote(json!({"meetingId": mid, "run": data}))),
            "speaking" => self.sink.emit("speaking", remote(json!({"meetingId": mid, "speaker": data["speaker"], "active": data["active"]}))),
            _ => {}
        }
    }

    /// 17.105 ほかの端末で記録中の会議の字幕のうち、ここに届かなかったものを取り込む
    pub async fn refresh_live(self: &Arc<Self>, meeting_id: &str) -> Result<()> {
        if !self.settings.read().unwrap().cloud_sync || self.active_meeting().as_deref() == Some(meeting_id) {
            return Ok(());
        }
        for u in self.bot_client()?.live_recent(meeting_id).await? {
            let Some(id) = u["id"].as_str() else { continue };
            let have = self.db.utterance(id)?;
            // ここで直した字幕は通常の同期に任せる。届いた訂正は revision を変えずに本文だけ替えるので、本文でも比べる
            if have.is_some_and(|h| h.revision > 0 || h.revision >= u["revision"].as_i64().unwrap_or(0) || u["text"] == h.text.as_str()) {
                continue;
            }
            self.apply_live(&json!({"meetingId": meeting_id, "kind": "utterance", "data": u}));
        }
        Ok(())
    }

    // ---- キャプチャ（CONTRACTS.md 17.8）----

    /// キャプチャ用の補助プロセスに命令を送る。落ちていたら起動し直して 1 回だけやり直す
    pub(crate) async fn capture_call(&self, cmd: &str, args: Value, timeout: Duration) -> Result<Value, crate::helper::HelperError> {
        let he = |m: String| crate::helper::HelperError { kind: "retryable".into(), message: m };
        for attempt in 0..2 {
            let h = {
                let mut g = self.capture_helper.lock().await;
                match g.as_ref() {
                    Some(h) => h.clone(),
                    None => {
                        let exe = self.helper_exe.clone().ok_or_else(|| he("音声ヘルパーが見つかりません".into()))?;
                        let h = HelperClient::spawn_with(&exe, &[("MYREC_HELPER_NO_DISCLAIM", "1")]).await.map_err(|e| he(format!("キャプチャの準備ができませんでした（{e:#}）")))?;
                        // この補助プロセスはカレンダーも受け持つ（17.16）。カレンダーが変わった知らせを画面へ
                        if let Some(mut rx) = h.take_events() {
                            let sink = self.sink.clone();
                            crate::rt::spawn(async move {
                                while let Some(v) = rx.recv().await {
                                    if v.get("t").and_then(Value::as_str) == Some("calendar_changed") {
                                        sink.emit("calendar_changed", json!({}));
                                    }
                                }
                            });
                        }
                        *g = Some(h.clone());
                        h
                    }
                }
            };
            match h.call(cmd, args.clone(), timeout).await {
                Err(e) if attempt == 0 && (e.message == "helper exited" || e.message == "helper not running" || e.message == "helper dropped request") => {
                    crate::alog!("capture helper: {e}; restarting");
                    *self.capture_helper.lock().await = None;
                }
                r => return r,
            }
        }
        Err(he("キャプチャの補助プロセスが動きません".into()))
    }

    /// 画面収録の許可があるか。request なら macOS に尋ねさせる（システム設定の一覧に myrec 本体が載る）
    pub async fn screen_access(&self, request: bool) -> Result<bool> {
        let v = self.capture_call("screen_access", json!({"request": request}), Duration::from_secs(20)).await.map_err(|e| anyhow!("{}", e.message))?;
        // 許可が変わっても古い補助プロセスは前の答えを覚えていることがあるので、次に撮るときは起動し直す
        *self.capture_helper.lock().await = None;
        Ok(v["granted"].as_bool().unwrap_or(false))
    }

    /// 一覧の失敗を「候補なし」に変換しない。
    pub async fn list_capture_targets(&self, meeting_id: &str) -> Result<Value> {
        self.db.meeting(meeting_id)?.context("会議が見つかりません")?;
        let generation = {
            let mut s = self.capture_target.lock().unwrap();
            s.scope(meeting_id);
            s.generation
        };
        let v = self.capture_call("list_capture_targets", json!({}), Duration::from_secs(15)).await
            .map_err(|e| anyhow!("{}: 撮影対象の一覧を取得できませんでした", e.kind))?;
        let list = v["targets"].as_array().context("撮影対象の一覧が不正です")?;
        let mut s = self.capture_target.lock().unwrap();
        if s.generation != generation { bail!("no_target: 会議または撮影対象が変更されました"); }
        s.reconcile(list);
        Ok(json!({"targets": list, "current": s.target}))
    }

    pub fn set_capture_target(&self, meeting_id: &str, mut target: Value) -> Result<()> {
        self.db.meeting(meeting_id)?.context("会議が見つかりません")?;
        if !target.is_null() && (!(target["kind"] == "window" || target["kind"] == "display") || target["id"].as_u64().is_none()) {
            bail!("撮影対象が不正です");
        }
        let mut s = self.capture_target.lock().unwrap();
        s.scope(meeting_id);
        if !target.is_null() { target["auto"] = json!(false); }
        s.target = if target.is_null() { None } else { Some(target) };
        s.needs_pick = false;
        s.generation += 1;
        Ok(())
    }

    pub async fn capture_now(self: &Arc<Self>, meeting_id: &str) -> Result<Value> {
        let m = self.db.meeting(meeting_id)?.context("会議が見つかりません")?;
        let v = self.list_capture_targets(meeting_id).await?;
        let list = v["targets"].as_array().context("撮影対象の一覧が不正です")?;
        let (cur, needs_pick, generation) = {
            let s = self.capture_target.lock().unwrap();
            (s.target.clone(), s.needs_pick, s.generation)
        };
        if needs_pick { bail!("no_target: 指定した窓が見つかりません。対象を選び直してください"); }
        let mut target = match cur.clone() {
            Some(t) if t["auto"] != true => list.iter().find(|w| still_capture::same_window(&t, w)).cloned()
                .context("no_target: 対象を選び直してください")?,
            _ => {
                let audio = self.current_audio_target();
                let attached = self.call_detect.lock().unwrap().attached().map(str::to_owned);
                let mut t = still_capture::select(list, audio.as_deref(), attached.as_deref(), m.meeting.meeting_url.as_deref())
                    .context("no_target: 今回の会議のウィンドウを選んでください")?;
                if cur.as_ref().is_some_and(|old| !still_capture::same_window(old, &t)) {
                    let mut s = self.capture_target.lock().unwrap();
                    if s.generation == generation { s.target = None; s.needs_pick = true; }
                    bail!("no_target: 撮影候補が変わりました。対象を選び直してください");
                }
                t["auto"] = json!(true);
                t
            }
        };
        let t0 = chrono::DateTime::parse_from_rfc3339(&m.meeting.started_at)?;
        let ms = (chrono::Utc::now() - t0.with_timezone(&chrono::Utc)).num_milliseconds().max(0);
        let id = clock::new_id();
        let file = format!("cap-{id}.jpg");
        let path = self.meeting_dir(meeting_id).join(&file);
        let r = self
            .capture_call("capture_still", json!({"kind": target["kind"], "target_id": target["id"], "path": path.to_string_lossy(), "max_side": 1920}), Duration::from_secs(20))
            .await;
        let r = match r {
            Ok(v) => v,
            Err(e) if e.kind == "permission" => {
                // 許可を出したあと、古い補助プロセスのままだと撮れないことがあるので、次は起動し直す
                *self.capture_helper.lock().await = None;
                bail!("permission: 画面を撮るには「画面収録」の許可が要ります")
            }
            Err(e) if e.kind == "gone" => {
                let mut s = self.capture_target.lock().unwrap();
                if s.generation == generation {
                    s.target = None;
                    s.needs_pick = true;
                }
                bail!("no_target: {}", e.message)
            }
            Err(e) => bail!("{}", e.message),
        };
        if r["app"].is_string() { target["app"] = r["app"].clone(); }
        if r["title"].is_string() { target["title"] = r["title"].clone(); }
        {
            let mut s = self.capture_target.lock().unwrap();
            if s.generation == generation { s.target = Some(target.clone()); }
        }
        let source = format!("{}{}", target["app"].as_str().unwrap_or(""), target["title"].as_str().filter(|t| !t.is_empty()).map(|t| format!("：{t}")).unwrap_or_default());
        let item = json!({"id": id, "ms": ms, "file": file, "width": r["width"], "height": r["height"], "source": source, "uploaded": false});
        let mut list = self.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).and_then(|e| e.get("captures").and_then(Value::as_array).cloned()).unwrap_or_default();
        list.push(item.clone());
        self.put_extra(meeting_id, "captures", Value::Array(list.clone()))?;
        self.sink.emit("captures_changed", json!({"meetingId": meeting_id, "captures": list}));
        let me = self.clone();
        let mid = meeting_id.to_string();
        crate::rt::spawn(async move { me.upload_captures(&mid).await });
        Ok(item)
    }

    /// 自分で撮った画像を貼り付ける（17.8 の追記）。記録中は今の時刻、会議のあとは終わりの時刻に置く。PNG と JPEG だけ
    pub async fn add_capture_image(self: &Arc<Self>, meeting_id: &str, data: &str, width: Option<i64>, height: Option<i64>) -> Result<Value> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).context("画像を読めませんでした")?;
        if bytes.len() > 20 * 1024 * 1024 {
            bail!("画像が大きすぎます（20MB まで）");
        }
        let ext = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
            "png"
        } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
            "jpg"
        } else {
            bail!("PNG か JPEG の画像を貼り付けてください");
        };
        let m = self.db.meeting(meeting_id)?.context("会議が見つかりません")?;
        let t0 = chrono::DateTime::parse_from_rfc3339(&m.meeting.started_at)?.with_timezone(&chrono::Utc);
        let mut now = chrono::Utc::now();
        if let Some(end) = m.meeting.ended_at.as_deref().and_then(|e| chrono::DateTime::parse_from_rfc3339(e).ok()) {
            now = now.min(end.with_timezone(&chrono::Utc));
        }
        let ms = (now - t0).num_milliseconds().max(0);
        let id = clock::new_id();
        let file = format!("cap-{id}.{ext}");
        let dir = self.meeting_dir(meeting_id);
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join(&file), &bytes)?;
        let item = json!({"id": id, "ms": ms, "file": file, "width": width, "height": height, "source": "貼り付け", "uploaded": false});
        let mut list = self.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).and_then(|e| e.get("captures").and_then(Value::as_array).cloned()).unwrap_or_default();
        list.push(item.clone());
        self.put_extra(meeting_id, "captures", Value::Array(list.clone()))?;
        self.sink.emit("captures_changed", json!({"meetingId": meeting_id, "captures": list}));
        let me = self.clone();
        let mid = meeting_id.to_string();
        crate::rt::spawn(async move { me.upload_captures(&mid).await });
        Ok(item)
    }

    /// まだクラウドに送っていないキャプチャを送る（送れたら uploaded:true にして同期）
    pub async fn upload_captures(&self, meeting_id: &str) {
        let Ok(c) = self.bot_client() else { return };
        let list = self.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).and_then(|e| e.get("captures").and_then(Value::as_array).cloned()).unwrap_or_default();
        let mut sent = vec![];
        for it in list.iter().filter(|x| x["uploaded"] != json!(true)) {
            let Some(file) = it["file"].as_str() else { continue };
            let Ok(bytes) = tokio::fs::read(self.meeting_dir(meeting_id).join(file)).await else { continue };
            match c.put_file(&crate::sync::file_key(meeting_id, file), bytes).await {
                Ok(()) => sent.push(file.to_string()),
                Err(e) => crate::alog!("capture upload {file}: {e:#}"),
            }
        }
        if sent.is_empty() {
            return;
        }
        // 送っているあいだに増えたものも残すため、読み直して印を付ける
        let mut list = self.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).and_then(|e| e.get("captures").and_then(Value::as_array).cloned()).unwrap_or_default();
        // 送っているあいだに消したもの（17.91）は、クラウドにも残さない
        for f in sent.iter().filter(|f| !list.iter().any(|x| x["file"].as_str() == Some(f.as_str()))) {
            if let Err(e) = c.delete_file(&crate::sync::file_key(meeting_id, f)).await {
                crate::alog!("capture delete {f}: {e:#}");
            }
        }
        for it in list.iter_mut() {
            if it["file"].as_str().is_some_and(|f| sent.iter().any(|s| s == f)) {
                it["uploaded"] = json!(true);
            }
        }
        let _ = self.put_extra(meeting_id, "captures", Value::Array(list));
        self.sync_kick.notify_one();
    }

    /// 17.91 キャプチャを 1 枚消す。クラウドにあるものは、そちらを消せたときだけ一覧から外す（消えたように見えて残るのを防ぐ）
    pub async fn delete_capture(&self, meeting_id: &str, capture_id: &str) -> Result<()> {
        let list = |me: &Self| me.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).and_then(|e| e.get("captures").and_then(Value::as_array).cloned()).unwrap_or_default();
        let Some(item) = list(self).into_iter().find(|x| x["id"].as_str() == Some(capture_id)) else { return Ok(()) };
        let file = item["file"].as_str().filter(|f| !f.contains('/') && !f.contains("..")).unwrap_or("").to_string();
        if item["uploaded"] == json!(true) && !file.is_empty() {
            self.bot_client()?.delete_file(&crate::sync::file_key(meeting_id, &file)).await?;
        }
        if !file.is_empty() {
            let _ = std::fs::remove_file(self.meeting_dir(meeting_id).join(&file));
        }
        let left: Vec<Value> = list(self).into_iter().filter(|x| x["id"].as_str() != Some(capture_id)).collect();
        self.put_extra(meeting_id, "captures", Value::Array(left.clone()))?;
        self.sink.emit("captures_changed", json!({"meetingId": meeting_id, "captures": left, "removed": capture_id}));
        self.sync_kick.notify_one();
        Ok(())
    }

    /// キャプチャの画像の場所：手元にあればそのファイル、なければクラウドの期限つき URL
    pub async fn capture_src(&self, meeting_id: &str, file: &str) -> Value {
        if file.contains('/') || file.contains("..") {
            return Value::Null;
        }
        let p = self.meeting_dir(meeting_id).join(file);
        if p.exists() {
            return json!({"path": p.to_string_lossy()});
        }
        match self.media_url(meeting_id, &json!({"file": file})).await {
            Some(u) => json!({"url": u}),
            None => Value::Null,
        }
    }

    // ---- 論点整理モード（CONTRACTS.md 17.7）----

    /// 会議の論点整理モードを切り替える。オンにしたら、記録中ならすぐ最初の整理をする
    pub fn set_issue_mode(self: &Arc<Self>, id: &str, on: bool) -> Result<()> {
        self.put_extra(id, "issueMode", json!(on))?;
        self.sync_kick.notify_one();
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        if on && self.active_meeting().as_deref() == Some(id) {
            let (me, id) = (self.clone(), id.to_string());
            crate::rt::spawn(async move {
                let _ = me.update_issues(&id, true).await;
            });
        }
        Ok(())
    }

    /// 字幕・メモ・参加者と前回の論点の一覧を送る本文
    fn issues_body(&self, id: &str) -> Result<(Value, usize)> {
        let d = self.meeting_detail(id)?;
        let utts: Vec<Value> = d
            .utterances
            .iter()
            .filter(|u| !u.hidden && !u.text.trim().is_empty())
            .map(|u| {
                let who = d.speaker_names.get(&u.id).map(String::as_str).unwrap_or(if u.speaker == Speaker::Me { "自分" } else { "相手" });
                json!({"ms": u.start_ms, "speaker": who, "text": u.text})
            })
            .collect();
        let n = utts.len();
        let extra = d.extra.clone().unwrap_or(json!({}));
        let body = json!({
            "title": d.meeting.title,
            "language": self.settings.read().unwrap().language,
            "startedAt": d.meeting.started_at,
            "tzOffsetMin": chrono::Local::now().offset().local_minus_utc() / 60,
            "utterances": utts,
            "participants": extra.get("participants").cloned().unwrap_or(json!([])),
            "notes": ai_notes(&extra),
            "prepFiles": prep::ai_prep_files(&extra),
            "previous": extra.get("issues").cloned().unwrap_or(Value::Null),
            // 17.85 利用者が触った「次にやること」は、作り直しても残す（選ぶのはサーバー）
            "keepTodos": extra.pointer("/minutes/data/todos").or_else(|| extra.pointer("/summaryData/todos")),
        });
        Ok((body, n))
    }

    /// 論点の一覧を更新する（force でなければ、新しい字幕が 20 件以上か、2 分たって 1 件以上増えたときだけ）
    pub async fn update_issues(self: &Arc<Self>, id: &str, force: bool) -> Result<Option<Value>> {
        let c = self.bot_client().map_err(|_| anyhow!("論点整理にはサーバーへのログインが必要です（設定の「アカウント」）"))?;
        // 17.43 まだ更新の時でないなら、会議をまるごと読む前にやめる（記録中は 15 秒ごとに呼ばれる）。
        // 数えるのは隠した発言も含む数なので、本当の増え方より多めになる。多めでも「時でない」と言えるときだけやめる
        if !force {
            let all = self.db.utterance_count(id)? as usize;
            let runs = self.issue_runs.lock().unwrap();
            if let Some(e) = runs.get(id) {
                let grown = all.saturating_sub(e.0);
                let waiting = e.1.is_some_and(|t| std::time::Instant::now() < t);
                if e.2 || grown == 0 || (waiting && grown < 20) {
                    return Ok(None);
                }
            }
        }
        let (body, n) = self.issues_body(id)?;
        {
            let mut runs = self.issue_runs.lock().unwrap();
            let e = runs.entry(id.to_string()).or_insert((0, None, false));
            if e.2 {
                return Ok(None);
            }
            let grown = n.saturating_sub(e.0);
            // e.1：次に更新してよい時刻（前回の 2 分後。失敗したら 1 分後）
            let due = grown >= 20 || (grown >= 1 && e.1.is_none_or(|t| std::time::Instant::now() >= t));
            if n == 0 || (!force && !due) {
                return Ok(None);
            }
            e.2 = true;
        }
        self.sink.emit("issues_state", json!({"meetingId": id, "state": "updating"}));
        let r = c.post_ai("/v1/issues", &body, 150).await;
        let mut runs = self.issue_runs.lock().unwrap();
        let e = runs.entry(id.to_string()).or_insert((0, None, false));
        e.2 = false;
        match r {
            Ok(mut v) => {
                e.0 = n;
                e.1 = Some(std::time::Instant::now() + Duration::from_secs(120));
                drop(runs);
                if let Some(o) = v.as_object_mut() {
                    o.remove("model");
                    o.insert("updatedAt".into(), json!(clock::utc_now()));
                    o.insert("count".into(), json!(n));
                }
                self.put_extra(id, "issues", v.clone())?;
                self.sync_kick.notify_one();
                self.sink.emit("issues_changed", json!({"meetingId": id, "issues": v}));
                Ok(Some(v))
            }
            Err(err) => {
                // 失敗しても 1 分後にまた試す（2 分の待ちを半分にする）
                e.1 = Some(std::time::Instant::now() + Duration::from_secs(60));
                drop(runs);
                let msg = format!("{err:#}");
                crate::alog!("issues {id}: {msg}");
                self.sink.emit("issues_state", json!({"meetingId": id, "state": "error", "message": msg}));
                Err(err)
            }
        }
    }

    // ---- カンペモード・ブレストモード（CONTRACTS.md 17.50）----

    /// 直近の字幕と事前の資料から、短いコメントを出してもらい、会議の extra.assist に足す。
    /// いつ呼ぶかは画面が決める（話の切れ目ごと）。同じ会議で読んでいる途中なら何もしない
    pub async fn run_assist(self: &Arc<Self>, id: &str, asked: Option<&str>) -> Result<Value> {
        static BUSY: std::sync::LazyLock<Mutex<std::collections::HashSet<String>>> = std::sync::LazyLock::new(Default::default);
        let c = self.bot_client().map_err(|_| anyhow!("カンペ・ブレストにはサーバーへのログインが必要です（設定の「アカウント」）"))?;
        let d = self.meeting_detail(id)?;
        let extra = d.extra.clone().unwrap_or(json!({}));
        // 画面が今のモードを渡す（モードを保存し終える前に頼んでも、そのモードで出す）
        let Some(mode) = asked.or_else(|| extra.get("assistMode").and_then(Value::as_str)).filter(|m| matches!(*m, "cue" | "brainstorm")).map(str::to_string) else {
            return Ok(json!([]));
        };
        let utts: Vec<Value> = d
            .utterances
            .iter()
            .filter(|u| !u.hidden && !u.text.trim().is_empty())
            .map(|u| {
                let who = d.speaker_names.get(&u.id).map(String::as_str).unwrap_or(if u.speaker == Speaker::Me { "自分" } else { "相手" });
                json!({"ms": u.start_ms, "speaker": who, "text": u.text})
            })
            .collect();
        let utts = utts[utts.len().saturating_sub(120)..].to_vec();
        let Some(last_ms) = utts.last().and_then(|u| u["ms"].as_i64()) else { return Ok(json!([])) };
        let old: Vec<Value> = extra["assist"]["comments"].as_array().cloned().unwrap_or_default();
        let previous: Vec<Value> = old.iter().rev().take(30).rev().filter_map(|c| c.get("text").cloned()).collect();
        let body = json!({
            "mode": mode,
            "title": d.meeting.title,
            "startedAt": d.meeting.started_at,
            "tzOffsetMin": chrono::Local::now().offset().local_minus_utc() / 60,
            "utterances": utts,
            "notes": ai_notes(&extra),
            "prepFiles": prep::ai_prep_files(&extra),
            "previous": previous,
        });
        if !BUSY.lock().unwrap().insert(id.to_string()) {
            return Ok(json!([]));
        }
        self.sink.emit("assist_state", json!({"meetingId": id, "state": "thinking"}));
        let r = c.post_ai("/v1/assist", &body, 60).await;
        BUSY.lock().unwrap().remove(id);
        let v = match r {
            Ok(v) => v,
            Err(err) => {
                let msg = format!("{err:#}");
                crate::alog!("assist {id}: {msg}");
                self.sink.emit("assist_state", json!({"meetingId": id, "state": "error", "message": msg}));
                return Err(err);
            }
        };
        let fresh: Vec<Value> = v["comments"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(i, mut c)| {
                if let Some(o) = c.as_object_mut() {
                    o.insert("id".into(), json!(format!("a{last_ms}-{i}-{}", old.len())));
                    o.insert("ms".into(), json!(last_ms));
                    o.insert("mode".into(), json!(mode));
                }
                c
            })
            .collect();
        // 読んでいる間に書き足された分を消さないよう、もう一度読み直してから足す
        let now = self.meeting_detail(id)?.extra.unwrap_or(json!({}));
        let mut all: Vec<Value> = now["assist"]["comments"].as_array().cloned().unwrap_or_default();
        all.extend(fresh.iter().cloned());
        let all = all[all.len().saturating_sub(300)..].to_vec();
        let assist = json!({"comments": all, "updatedAt": clock::utc_now()});
        self.put_extra(id, "assist", assist.clone())?;
        self.sync_kick.notify_one();
        self.sink.emit("assist_state", json!({"meetingId": id, "state": "idle"}));
        self.sink.emit("assist_changed", json!({"meetingId": id, "assist": assist}));
        Ok(Value::Array(fresh))
    }

    /// 議事メモを作る（会議を終えたとき、または「作り直す」）
    pub async fn make_minutes(self: &Arc<Self>, id: &str) -> Result<Value> {
        let c = self.bot_client().map_err(|_| anyhow!("議事メモを作るにはサーバーへのログインが必要です（設定の「アカウント」）"))?;
        let (body, n) = self.issues_body(id)?;
        if n == 0 {
            bail!("字幕がないため、議事メモを作れません");
        }
        self.sink.emit("issues_state", json!({"meetingId": id, "state": "minutes"}));
        let v = c.post_ai("/v1/minutes", &body, 300).await;
        let v = match v {
            Ok(v) => v,
            Err(e) => {
                self.sink.emit("issues_state", json!({"meetingId": id, "state": "error", "message": format!("{e:#}")}));
                return Err(e);
            }
        };
        let m = json!({"data": v["minutes"], "text": v["text"], "generatedAt": clock::utc_now(), "model": v["model"]});
        self.put_extra(id, "minutes", m.clone())?;
        self.sync_kick.notify_one();
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        Ok(m)
    }

    // ---- 会議について Claude に質問する（CONTRACTS.md 17.6）----

    /// 字幕・参加者・メモ・要約と、これまでの質問と答えを添えて Claude に聞く。答えは会議の extra.qa に残す（同期される）
    /// すべての会議について質問する（17.12）。会議はクラウドに同期したものから読む
    pub async fn ask_all(&self, question: &str, history: Value) -> Result<Value> {
        let q = question.trim();
        if q.is_empty() {
            bail!("質問を入れてください");
        }
        let c = self.bot_client().map_err(|_| anyhow!("すべての会議に聞くには、ログインしてクラウド同期をオンにしてください"))?;
        self.sync_kick.notify_one();
        let tz = chrono::Local::now().offset().local_minus_utc() / 60;
        c.ask_all(&json!({"question": q, "history": history, "tzOffsetMin": tz})).await
    }

    /// memo（17.88）：答えは利用者のメモに入れる下書き。質問の記録（qa）には残さない
    pub async fn ask_meeting(self: &Arc<Self>, id: &str, question: &str, memo: bool) -> Result<Value> {
        let q = question.trim();
        if q.is_empty() {
            bail!("質問を入れてください");
        }
        let c = self.bot_client().map_err(|_| anyhow!("Claude に質問するにはサーバーへのログインが必要です（設定の「アカウント」）"))?;
        let d = self.meeting_detail(id)?;
        let utts: Vec<Value> = d
            .utterances
            .iter()
            .filter(|u| !u.hidden && !u.text.trim().is_empty())
            .map(|u| {
                let who = d.speaker_names.get(&u.id).map(String::as_str).unwrap_or(if u.speaker == Speaker::Me { "自分" } else { "相手" });
                json!({"ms": u.start_ms, "speaker": who, "text": u.text})
            })
            .collect();
        let extra = d.extra.clone().unwrap_or(json!({}));
        let history: Vec<Value> = extra.get("qa").filter(|_| !memo).and_then(Value::as_array).map(|a| a.iter().map(|x| json!({"q": x["q"], "a": x["a"]})).collect()).unwrap_or_default();
        let body = json!({
            "title": d.meeting.title,
            "language": self.settings.read().unwrap().language,
            "startedAt": d.meeting.started_at,
            "tzOffsetMin": chrono::Local::now().offset().local_minus_utc() / 60,
            "utterances": utts,
            "participants": extra.get("participants").cloned().unwrap_or(json!([])),
            "organizer": extra.get("organizer").cloned().unwrap_or(Value::Null),
            "notes": ai_notes(&extra),
            "prepFiles": prep::ai_prep_files(&extra),
            "summary": extra.get("summary").cloned().unwrap_or(Value::Null),
            "question": q,
            "memo": memo,
            "history": history,
        });
        let v = c.ask(&body).await?;
        let item = json!({
            "id": clock::new_id(),
            "q": q,
            "a": v["answer"].as_str().unwrap_or("").trim(),
            "at": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "model": v.get("model").cloned().unwrap_or(Value::Null),
        });
        if memo {
            return Ok(item);
        }
        // 待っているあいだに増えた質問（別の画面・別の Mac）も残す
        let mut list = self.db.meeting_extra(id).ok().and_then(|(e, _)| e).and_then(|e| e.get("qa").and_then(Value::as_array).cloned()).unwrap_or_default();
        list.push(item.clone());
        self.put_extra(id, "qa", Value::Array(list))?;
        self.sync_kick.notify_one();
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        Ok(item)
    }

    /// 記録中の会議の「今」に印を付ける（全体ショートカット）。直前の発言の文も残す
    pub fn add_highlight_now(&self) -> Result<Option<String>> {
        let Some(id) = self.active_meeting() else { return Ok(None) };
        let d = self.meeting_detail(&id)?;
        let t0 = chrono::DateTime::parse_from_rfc3339(&d.meeting.started_at)?;
        let ms = (chrono::Utc::now() - t0.with_timezone(&chrono::Utc)).num_milliseconds().max(0);
        let last = d.utterances.iter().filter(|u| !u.hidden).max_by_key(|u| u.start_ms).map(|u| u.text.clone());
        let mut list = d.extra.as_ref().and_then(|e| e.get("highlights")).and_then(|h| h.as_array()).cloned().unwrap_or_default();
        list.push(json!({"ms": ms, "text": last}));
        let list = Value::Array(list);
        self.put_extra(&id, "highlights", list.clone())?;
        self.sync_kick.notify_one();
        self.sink.emit("highlights_changed", json!({"meetingId": id, "highlights": list}));
        Ok(Some(id))
    }

    pub async fn test_openai(&self) -> Value {
        let Some(k) = self.openai_key() else {
            if *self.server_openai.read().unwrap() {
                return json!({"ok": true, "message": "サーバーのキーを使います（キーはこの Mac に置きません）"});
            }
            return json!({"ok": false, "message": "API キーが設定されていません"});
        };
        match OpenAiEngine::new(k).test().await {
            Ok(()) => json!({"ok": true, "message": "接続できました"}),
            Err(e) => json!({"ok": false, "message": e.to_string()}),
        }
    }

    pub fn set_server_token(self: &Arc<Self>, token: Option<&str>) -> Result<()> {
        let token = token.map(str::trim).filter(|k| !k.is_empty());
        self.secrets.set(secrets::SERVER_TOKEN, token)?;
        self.settings.write().unwrap().server_token_set = token.is_some();
        self.reload_bot();
        Ok(())
    }

    pub async fn list_inputs(&self) -> Value {
        match self.helper() {
            Some(h) => h.call("list_inputs", json!({}), Duration::from_secs(5)).await.map(|v| v["inputs"].clone()).unwrap_or(json!([])),
            None => json!([]),
        }
    }

    pub async fn list_browsers(&self) -> Value {
        match self.helper() {
            Some(h) => h.call("list_browsers", json!({}), Duration::from_secs(5)).await.map(|v| v["browsers"].clone()).unwrap_or(json!([])),
            None => json!([
                {"name": "Google Chrome", "bundle_prefixes": ["com.google.Chrome"], "running": false},
                {"name": "Microsoft Edge", "bundle_prefixes": ["com.microsoft.edgemac"], "running": false},
                {"name": "Arc", "bundle_prefixes": ["company.thebrowser.Browser"], "running": false},
                {"name": "Safari", "bundle_prefixes": ["com.apple.WebKit.GPU"], "running": false}
            ]),
        }
    }

    // ---- 通知 ----
    pub fn list_notices(&self) -> Vec<Notice> {
        self.notices.list()
    }

    pub async fn notice_action(self: &Arc<Self>, notice_id: &str, action_id: &str) -> Result<()> {
        let n = self.notices.get(notice_id);
        let meeting = n.as_ref().and_then(|n| n.meeting_id.clone());
        if let Some(event_id) = notice_id.strip_prefix("upcoming:") {
            if action_id == "start_transcription" || action_id == "call_bot" {
                self.start_from_event(event_id, action_id == "start_transcription", action_id == "call_bot").await?;
                return Ok(());
            }
        }
        match action_id {
            "use_openai" => {
                self.check_engine(EngineId::Openai)?;
                self.db.release_held(meeting.as_deref(), EngineId::Openai)?;
                if let Some(a) = self.active.lock().unwrap().as_ref() {
                    *a.engine.write().unwrap() = EngineId::Openai;
                }
                self.queue.notify.notify_one();
            }
            "reconnect_browser" => {
                // 「再試行」は録音全体を止める。ここでは今回の対象と自動切替設定を保ち、ブラウザ音声だけを再接続。
                let Some(mid) = meeting else { return Ok(()) };
                let session = self.active.lock().unwrap().as_ref()
                    .filter(|a| a.source == Source::Helper && a.meeting_id == mid).map(|a| a.run_id.clone());
                let _guard = self.recording_lock.lock().await;
                if session.is_none() || self.active.lock().unwrap().as_ref().map(|a| a.run_id.clone()) != session
                    || !self.notices.get(notice_id).is_some_and(|n| matches!(n.kind.as_str(), "browser_no_audio" | "browser_silent_after_change")) {
                    return Ok(());
                }
                let args = self.capture_args.lock().unwrap().as_ref().map(|a| a["browser"].clone())
                    .context("録音中の音声対象を確認できません")?;
                let helper = self.helper().context("音声ヘルパーが起動していません")?;
                helper.call("switch_browser", args, Duration::from_secs(20)).await.map_err(|e| anyhow!("{}", e.message))?;
                // 命令の受付だけでは音が戻ったとは限らない。復旧通知まで残す。
                return Ok(());
            }
            "retry" => {
                if let Some(m) = &meeting {
                    if self.active_meeting().as_deref() == Some(m) {
                        let engine = self.active.lock().unwrap().as_ref().map(|a| *a.engine.read().unwrap());
                        self.stop_transcription(m).await?;
                        self.start_transcription(m, engine).await?;
                    }
                }
            }
            "retry_minutes" => {
                if let Some(m) = &meeting {
                    self.make_minutes(m).await?;
                }
            }
            "retry_title" => {
                match &meeting {
                    Some(m) => {
                        self.name_meeting(m, true).await?;
                    }
                    None => {
                        let me = self.clone();
                        crate::rt::spawn(async move { me.name_unnamed_meetings().await });
                    }
                }
            }
            "undo_browser_switch" => {
                let session = self.active.lock().unwrap().as_ref().map(|a| a.run_id.clone());
                let _guard = self.recording_lock.lock().await;
                if session.is_none() || self.active.lock().unwrap().as_ref().map(|a| a.run_id.clone()) != session
                    || meeting.as_deref() != self.active_meeting().as_deref() { return Ok(()); }
                let from = self.browser_switched_from.lock().unwrap().take();
                if let Some(from) = from {
                    let prefixes = self.browser_prefixes_for(&from).await;
                    // 戻したら、この録音ではもう自動で切り替えない
                    self.switch_capture_browser(&from, prefixes, false).await?;
                }
            }
            "retry_bot" => {
                if let Some(m) = &meeting {
                    if let Some(url) = self.db.meeting(m)?.and_then(|r| r.meeting.meeting_url) {
                        self.call_bot(m, &url).await?;
                    }
                }
            }
            "cancel_bot" => {
                if let Some(m) = &meeting {
                    self.leave_bot(m).await?;
                }
            }
            "open_privacy" => {
                let _ = std::process::Command::new("open").arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone").spawn();
                return Ok(());
            }
            _ => {}
        }
        self.notices.dismiss(notice_id);
        Ok(())
    }

    // ---- ボット ----
    fn reload_bot(self: &Arc<Self>) {
        if let Some(t) = self.bot_task.lock().unwrap().take() {
            t.abort();
        }
        let url = self.settings.read().unwrap().server_url.clone();
        let token = self.secrets.get(secrets::SERVER_TOKEN);
        let client = match (url.trim().is_empty(), token) {
            (false, Some(t)) => Some(BotClient::new(url.trim(), &t)),
            _ => None,
        };
        let auth_changed = {
            let mut old = self.bot.write().unwrap();
            let changed = old.as_ref().map(|c| (&c.base, &c.token)) != client.as_ref().map(|c| (&c.base, &c.token));
            *old = client.clone();
            changed
        };
        // ログアウト・アカウントの切り替え後に旧キーで音声を送り続けない。
        if auth_changed {
            if let Some(a) = self.active.lock().unwrap().as_ref() {
                session::Switch::account_changed(&a.tx);
            }
        }
        {
            let me = self.clone();
            crate::rt::spawn(async move { me.refresh_server_openai_key().await });
        }
        if let Some(c) = client {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let sub = c.subscribe(tx);
            let me = self.clone();
            let task = crate::rt::spawn(async move {
                let _sub = sub;
                while let Some(f) = rx.recv().await {
                    match f {
                        BotFeed::Bot(b) => me.apply_server_bot(b),
                        BotFeed::Live(v) => me.apply_live(&v),
                        BotFeed::Connected => {
                            // 切れていたあいだの変化を取り込む
                            me.sync_kick.notify_one();
                            me.resync_bots().await
                        }
                        BotFeed::Disconnected => {}
                    }
                }
            });
            *self.bot_task.lock().unwrap() = Some(task);
        }
    }

    fn bot_client(&self) -> Result<BotClient> {
        self.bot.read().unwrap().clone().ok_or_else(|| anyhow!("ボット用サーバーが設定されていません。設定画面でサーバーの URL とトークンを入力してください。"))
    }

    /// 起動時・再接続時：進行中のボットの状態をサーバーから取り直す
    pub async fn resync_bots(self: &Arc<Self>) {
        let Ok(c) = self.bot_client() else { return };
        for (_m, b) in self.db.active_bots().unwrap_or_default() {
            if let Some(id) = &b.bot_id {
                if let Ok(sb) = c.get(id).await {
                    self.apply_server_bot(sb);
                }
            }
        }
    }

    pub async fn call_bot(self: &Arc<Self>, meeting_id: &str, meeting_url: &str) -> Result<BotSession> {
        let url = meeting_url.trim();
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            bail!("会議 URL を入力してください（https:// から始まる URL）");
        }
        let c = self.bot_client()?;
        let cur = self.db.bot(meeting_id)?;
        if cur.state.is_active() {
            bail!("この会議にはすでに録音ボットがいます");
        }
        self.db.set_meeting_url(meeting_id, url)?;
        let st = self.get_settings();
        let chat = st.bot_chat_message.then_some("この会議は myrec で録音されています");
        let sb = c.create(meeting_id, url, &st.bot_name, chat).await?;
        // 前回のボットの録音があれば残す（同じ会議で呼び直した場合）
        let b = BotSession { state: BotState::Preparing, bot_id: Some(sb.id.clone()), recording_started_at: None, recording_offset_ms: None, audio_path: None, error: None };
        self.db.save_bot(meeting_id, &b)?;
        self.notices.clear("bot_failed", Some(meeting_id));
        self.apply_server_bot(sb);
        self.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
        Ok(self.db.bot(meeting_id)?)
    }

    pub async fn leave_bot(self: &Arc<Self>, meeting_id: &str) -> Result<()> {
        let b = self.db.bot(meeting_id)?;
        let Some(id) = b.bot_id.clone() else { return Ok(()) };
        let c = self.bot_client()?;
        let sb = c.leave(&id).await?;
        self.apply_server_bot(sb);
        Ok(())
    }

    /// サーバーのボットの状態を、この会議のボット状態に反映する
    pub fn apply_server_bot(self: &Arc<Self>, sb: ServerBot) {
        let meeting_id = match self.db.meeting_of_bot(&sb.id) {
            Ok(Some(m)) => m,
            _ => sb.meeting_id.clone(),
        };
        let Ok(Some(m)) = self.db.meeting(&meeting_id) else { return };
        let mut b = self.db.bot(&meeting_id).unwrap_or_else(|_| BotSession::none());
        if b.bot_id.as_deref() != Some(sb.id.as_str()) && b.bot_id.is_some() {
            return; // 古いボットの知らせ
        }
        let state = BotState::parse(&sb.status);
        // 完了後に古い状態が届いても戻さない
        if b.state == BotState::Done && state != BotState::Done {
            return;
        }
        b.bot_id = Some(sb.id.clone());
        b.state = state;
        b.error = sb.error.clone();
        if let Some(rs) = &sb.recording_started_at {
            b.recording_started_at = Some(rs.clone());
            b.recording_offset_ms = clock::utc_diff_ms(&m.meeting.started_at, rs);
        }
        let _ = self.db.save_bot(&meeting_id, &b);
        self.sink.emit("bot_state", json!({"meetingId": meeting_id, "bot": b}));
        match state {
            BotState::Waiting => {
                self.notices.raise("bot_waiting", Some(&meeting_id), "主催者の許可を待っています", "待合室にいます。会議の主催者がボットを入室させると録音が始まります。", &[("cancel_bot", "ボットを取り消す")]);
            }
            BotState::Failed => {
                self.notices.clear("bot_waiting", Some(&meeting_id));
                self.notices.raise("bot_failed", Some(&meeting_id), "ボットが入室できませんでした", sb.error.as_deref().unwrap_or("入室が拒否されたか、会議 URL が無効です。"), &[("retry_bot", "もう一度呼ぶ")]);
            }
            BotState::Ingesting => {
                self.notices.clear("bot_waiting", Some(&meeting_id));
                // 17.32 この Mac でも文字起こしをしていた会議は、字幕の抜けをボットの録音から埋める
                let live = self.db.runs(&meeting_id).map(|r| !r.is_empty()).unwrap_or(false);
                let body = if live { "ボットの録音ができ次第、この会議に追加します。字幕が抜けた時間があれば、録音から埋めます。" } else { "ボットの録音ができ次第、この会議に追加します。文字起こしは行いません。" };
                self.notices.raise("ingesting", Some(&meeting_id), "録音を取り込んでいます", body, &[]);
            }
            BotState::Joined | BotState::Recording => self.notices.clear("bot_waiting", Some(&meeting_id)),
            _ => {}
        }
        if state == BotState::Done && sb.audio_ready && b.audio_path.is_none() {
            self.spawn_download(meeting_id.clone(), sb.id.clone());
        }
    }

    fn spawn_download(self: &Arc<Self>, meeting_id: String, bot_id: String) {
        if !self.downloading.lock().unwrap().insert(bot_id.clone()) {
            return;
        }
        let me = self.clone();
        crate::rt::spawn(async move {
            let r = async {
                let c = me.bot_client()?;
                let p = c.download_audio(&bot_id, &me.meeting_dir(&meeting_id)).await?;
                let mut b = me.db.bot(&meeting_id)?;
                b.audio_path = Some(p.to_string_lossy().into());
                b.state = BotState::Done;
                me.db.save_bot(&meeting_id, &b)?;
                me.sink.emit("bot_state", json!({"meetingId": meeting_id, "bot": b}));
                me.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
                me.notices.clear("ingesting", Some(&meeting_id));
                // 17.32 字幕の抜けを、ボットの録音から埋める（会議が終わっていれば）
                me.spawn_backfill(&meeting_id);
                // 録画はサーバーの置き場に移してもらい、会議に付ける（作っている途中なら30秒おきに10分まで待つ）
                let mut tries = 0;
                loop {
                    match c.archive_video(&bot_id).await {
                        Ok(Some(file)) => {
                            me.put_extra(&meeting_id, "video", json!({"file": file, "status": "ready"}))?;
                            me.sync_kick.notify_one();
                            me.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
                            break;
                        }
                        Ok(None) => break,
                        Err(e) => {
                            tries += 1;
                            let not_ready = e.downcast_ref::<crate::bot::VideoNotReady>().is_some();
                            if tries >= 20 {
                                // 作り終わらないなら録画はあきらめて先へ。ほかの失敗は Recall 側を消さずに残す
                                if !not_ready {
                                    return Err(e.context("録画を置き場に移せませんでした"));
                                }
                                crate::alog!("bot video still not ready after {tries} tries; giving up");
                                break;
                            }
                            if !not_ready {
                                crate::alog!("archive bot video: {e:#}");
                            }
                            tokio::time::sleep(Duration::from_secs(30)).await;
                        }
                    }
                }
                // 保存を確認したので、Recall 側の録音を消してもらう
                c.ack_download(&bot_id).await?;
                anyhow::Ok(())
            }
            .await;
            if let Err(e) = r {
                crate::alog!("download bot audio: {e}");
            }
            me.downloading.lock().unwrap().remove(&bot_id);
        });
    }

    /// 開いたままの会議（記録中を含む）があるか
    pub fn has_open_meeting(&self) -> bool {
        self.active_meeting().is_some() || self.db.meetings_with_status(MeetingStatus::Active).map(|v| !v.is_empty()).unwrap_or(false)
    }

    /// アプリを終えるとき：記録を止め、開いたままの会議を終わりにする。
    /// これをしないと、次の起動で「途中で終了した会議」として復旧の知らせが出る。
    /// 録音ボットは退出させない（サーバー側で録音を続け、次の起動で取り込む）
    pub async fn shutdown(self: &Arc<Self>) {
        if let Some(id) = self.active_meeting() {
            let _ = self.stop_transcription(&id).await;
        }
        // 音声のまとめが終わるのを待つ（待たずに終わると、録音が会議に付かない）
        let jobs: Vec<_> = std::mem::take(&mut *self.finalizing.lock().unwrap());
        for j in jobs {
            let _ = j.await;
        }
        self.sync_kick.notify_one();
        let Ok(open) = self.db.meetings_with_status(MeetingStatus::Active) else { return };
        for m in open {
            let id = m.meeting.id;
            if let Err(e) = self.db.set_meeting_status(&id, MeetingStatus::Ended, Some(&clock::utc_now())) {
                crate::alog!("shutdown: {e}");
            }
            self.sink.emit("meeting_changed", json!({"meetingId": id}));
        }
        crate::alog!("shutdown: done");
    }

    /// まとめ損ねた音声を、起動時にまとめ直す。
    /// 0.1.1 までは、⌘Q で終えると音声のまとめが終わる前にアプリが終わり、録音が会議に付かないことがあった
    pub fn repair_unfinalized_audio(&self) -> usize {
        let mut fixed = 0;
        let Ok(rd) = std::fs::read_dir(self.data_dir.join("meetings")) else { return 0 };
        for dir in rd.flatten().map(|e| e.path()).filter(|p| p.join("tmp").is_dir()) {
            let Some(id) = dir.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
            if self.active_meeting().as_deref() == Some(id.as_str()) {
                continue;
            }
            let Ok(tracks) = self.db.tracks_of_meeting(&id) else { continue };
            for (run_id, k, path) in tracks {
                if path.as_deref().is_some_and(|p| Path::new(p).exists()) {
                    continue;
                }
                let chunks = chunk_files(&dir.join("tmp"), &format!("{}-{run_id}-", k.as_str()));
                if chunks.is_empty() {
                    continue;
                }
                let out = dir.join(format!("{}-{run_id}.m4a", k.as_str()));
                match audio::finalize_track(&chunks, &out) {
                    Ok(p) => {
                        let _ = self.db.set_track_audio(&run_id, k, &p.to_string_lossy());
                        crate::alog!("repaired audio: meeting {id} {} ({} chunks)", k.as_str(), chunks.len());
                        fixed += 1;
                    }
                    Err(e) => crate::alog!("repair {}: {e:#}", out.display()),
                }
            }
        }
        if fixed > 0 {
            self.sync_kick.notify_one();
        }
        fixed
    }

    // ---- 復旧（設計書 9章）----
    fn recover(&self) -> Result<()> {
        let n = self.db.requeue_sending()?;
        if n > 0 {
            crate::alog!("recovery: requeued {n} segments");
        }
        for m in self.db.meetings_with_status(MeetingStatus::Active)? {
            let id = m.meeting.id.clone();
            self.db.set_meeting_status(&id, MeetingStatus::Interrupted, None)?;
            let max_end = self.db.max_end_ms(&id)?.unwrap_or(0);
            for run_id in self.db.open_runs(&id)? {
                self.db.set_run_state(&run_id, RunState::Stopped, Some(max_end))?;
                for k in [TrackKind::Mic, TrackKind::Browser] {
                    let _ = self.db.set_track_state(&run_id, k, "stopped", None);
                    let chunks = chunk_files(&self.meeting_dir(&id).join("tmp"), &format!("{}-{run_id}-", k.as_str()));
                    if !chunks.is_empty() {
                        let out = self.meeting_dir(&id).join(format!("{}-{run_id}.m4a", k.as_str()));
                        if let Ok(p) = audio::finalize_track(&chunks, &out) {
                            let _ = self.db.set_track_audio(&run_id, k, &p.to_string_lossy());
                        }
                    }
                }
            }
            let ended = utc_after(&m.meeting.started_at, max_end);
            self.db.set_meeting_status(&id, MeetingStatus::Ended, Some(&ended))?;
            let count = self.db.utterance_count(&id)?;
            let pending = self.db.pending_count(&id)?;
            let mut body = format!("「{}」が途中で終了しました。確定済みの字幕 {count}件を保存しています。", m.meeting.title);
            if pending > 0 {
                body += &format!("文字にしていない区間 {pending}件は、これから送ります。");
            }
            self.notices.raise("recovered", Some(&id), "前回の会議を復旧しました", &body, &[("open_meeting", "会議を開く")]);
        }
        Ok(())
    }
}

// ---- カレンダー・ブラウザの URL・利用量・音声の自動削除（CONTRACTS.md 6章）----
impl Core {
    /// サーバーにつながるか、トークンが有効かを確かめる
    pub async fn test_server(&self) -> Value {
        let c = match self.bot_client() {
            Ok(c) => c,
            Err(e) => return json!({"ok": false, "message": e.to_string()}),
        };
        match c.usage().await {
            Ok(u) => json!({"ok": true, "message": format!("接続できました（今月の録音ボット {} 分）", u.bot_minutes)}),
            Err(e) => json!({"ok": false, "message": format!("{e:#}")}),
        }
    }

    /// 保存先のフォルダ
    pub fn data_dir_path(&self) -> String {
        self.data_dir.to_string_lossy().into()
    }

    pub async fn get_usage(&self) -> Option<Usage> {
        let c = self.bot_client().ok()?;
        c.usage().await.ok()
    }

    pub async fn list_upcoming_events(&self) -> Vec<CalendarEvent> {
        if !self.settings.read().unwrap().calendar_enabled {
            return vec![];
        }
        // カレンダーは myrec 本体の許可で読む（音声の補助プロセスは責任を手放しているので、許可を尋ねられない。17.16）
        let v = self.capture_call("list_events", json!({"hours": 12}), Duration::from_secs(320)).await.unwrap_or_else(|_| json!({"events": []}));
        let mut evs: Vec<CalendarEvent> = serde_json::from_value(v["events"].clone()).unwrap_or_default();
        // 17.17 Google と直接つないだアカウントの予定も（5 分おきに取り直す）
        evs.extend(self.google_upcoming().await);
        // 17.16：カレンダーの画面で隠したカレンダーの予定は使わない
        let hidden = self.settings.read().unwrap().hidden_calendars.clone();
        if !hidden.is_empty() {
            evs.retain(|e| e.calendar_id.as_ref().is_none_or(|c| !hidden.contains(c)));
        }
        let mut cache = self.events_cache.lock().unwrap();
        for e in &evs {
            cache.insert(e.id.clone(), e.clone());
        }
        evs
    }

    /// 試験用：予定を直接入れる
    pub fn cache_event(&self, e: CalendarEvent) {
        self.events_cache.lock().unwrap().insert(e.id.clone(), e);
    }

    pub async fn find_meeting_url(&self) -> Value {
        let browser = self.settings.read().unwrap().browser.clone();
        match self.helper() {
            Some(h) => match h.call("find_meeting_url", json!({"browser": browser}), Duration::from_secs(15)).await {
                Ok(v) => json!({"url": v["url"], "title": v["title"], "browser": browser, "reason": v.get("reason").cloned().unwrap_or(Value::Null)}),
                Err(e) => json!({"url": null, "title": null, "reason": e.message}),
            },
            None => json!({"url": null, "title": null, "reason": "helper not running"}),
        }
    }

    /// 録音中の別予定へ画面だけが移るのを防ぐ。開催回は日時も含める。
    fn event_recording_key(ev: &CalendarEvent) -> String {
        json!([ev.calendar_id, ev.uid, ev.id, ev.start, ev.end]).to_string()
    }

    fn remember_event_recording(&self, ev: &CalendarEvent, mid: &str) {
        self.event_recordings.lock().unwrap().insert(Self::event_recording_key(ev), mid.into());
    }

    fn existing_event_recording(&self, ev: &CalendarEvent) -> Result<Option<Meeting>> {
        let mid = self.event_recordings.lock().unwrap().get(&Self::event_recording_key(ev)).cloned();
        if let Some(active) = self.active_meeting() {
            if mid.as_deref() != Some(active.as_str()) {
                bail!("別の会議で文字起こし中です。先に停止してください。");
            }
        }
        match mid {
            Some(mid) => Ok(self.db.meeting(&mid)?.map(|m| m.meeting)),
            None => Ok(None),
        }
    }

    fn event_recording_needs_start(&self, mid: &str) -> Result<bool> {
        if self.active_meeting().is_some() {
            return Ok(false);
        }
        let runs = self.db.runs(mid)?;
        Ok(runs.is_empty() || runs.iter().all(|r| r.state == RunState::Failed))
    }

    /// ショートカットの作成も、予定開始と同じ排他内で行う。
    pub async fn start_quick_recording(self: &Arc<Self>) -> Result<Meeting> {
        let me = self.clone();
        crate::rt::spawn(async move {
            let _guard = me.recording_lock.lock().await;
            if let Some(mid) = me.active_meeting() {
                me.sink.emit("navigate", json!({"route": format!("#/meeting/{mid}"), "fromStart": true}));
                return me.db.meeting(&mid)?.map(|m| m.meeting).context("meeting");
            }
            let m = me.create_meeting(None, None)?;
            me.start_transcription_locked(&m.id, None).await?;
            Ok(m)
        }).await?
    }

    /// 予定から会議を作り、指定どおり文字起こし・ボットを始める
    pub async fn start_from_event(self: &Arc<Self>, event_id: &str, transcribe: bool, bot: bool) -> Result<Meeting> {
        self.start_from_event_with(event_id, transcribe, bot, None).await
    }

    /// 画面が持っている予定（given）からも始められる。カレンダーの画面の予定は、これから 12 時間の予定の控えにないことがある
    /// （明日以降の予定・設定の「カレンダー」がオフで Google と直接つないでいるとき）
    pub async fn start_from_event_with(self: &Arc<Self>, event_id: &str, transcribe: bool, bot: bool, given: Option<CalendarEvent>) -> Result<Meeting> {
        self.start_from_event_with_url(event_id, transcribe, bot, given, false).await
    }

    /// opened_url は参加操作で URL を開いた場合だけ指定する。既存 API は設定を尊重する。
    pub async fn start_from_event_with_url(self: &Arc<Self>, event_id: &str, transcribe: bool, bot: bool, given: Option<CalendarEvent>, opened_url: bool) -> Result<Meeting> {
        let me = self.clone();
        let event_id = event_id.to_string();
        crate::rt::spawn(async move {
            me.start_from_event_inner(&event_id, transcribe, bot, given, opened_url).await
        }).await?
    }

    async fn start_from_event_inner(self: &Arc<Self>, event_id: &str, transcribe: bool, bot: bool, given: Option<CalendarEvent>, opened_url: bool) -> Result<Meeting> {
        let mut ev = given.filter(|g| g.id == event_id && !g.id.is_empty())
            .or_else(|| self.events_cache.lock().unwrap().get(event_id).cloned());
        if ev.is_none() {
            self.list_upcoming_events().await;
            ev = self.events_cache.lock().unwrap().get(event_id).cloned();
        }
        let ev = ev.ok_or_else(|| anyhow!("予定が見つかりません"))?;
        let guard = self.recording_lock.lock().await;
        let m = match self.existing_event_recording(&ev)? {
            Some(m) if !transcribe || !self.event_recording_needs_start(&m.id)? => {
                self.sink.emit("navigate", json!({"route": format!("#/meeting/{}", m.id), "fromStart": true}));
                return Ok(m);
            }
            Some(m) => m, // 失敗からの再試行も、会議を追加せず同じ ID を使う。
            None => self.create_meeting(Some(&ev.title), ev.url.as_deref())?,
        };
        self.remember_event_recording(&ev, &m.id);
        self.attach_attendees(&m.id, &ev.attendees);
        self.link_event(&m.id, &ev);
        // 会議の画面へ先に移す。音声の開始（最大 20 秒）や議題の取り寄せ（通信）を待つと、
        // 会議に入ったあとも元の画面のままに見える
        if !transcribe {
            self.sink.emit("navigate", json!({"route": format!("#/meeting/{}", m.id), "fromStart": true}));
        }
        let mut errs: Vec<String> = vec![];
        if transcribe {
            if let Err(e) = self.start_transcription_with_url_locked(&m.id, None, opened_url).await {
                if self.db.runs(&m.id)?.is_empty() {
                    self.sink.emit("navigate", json!({"route": format!("#/meeting/{}", m.id), "fromStart": true}));
                }
                errs.push(format!("文字起こし：{e:#}"));
            }
        }
        drop(guard);
        if bot {
            match &ev.url {
                Some(u) => {
                    if let Err(e) = self.call_bot(&m.id, u).await {
                        errs.push(format!("録音ボット：{e:#}"));
                    }
                }
                None => errs.push("録音ボット：この予定には会議 URL がありません".into()),
            }
        }
        self.notices.dismiss(&format!("upcoming:{event_id}"));
        if !errs.is_empty() {
            self.notices.raise("start_failed", Some(&m.id), "一部を開始できませんでした", &errs.join("\n"), &[("dismiss", "閉じる")]);
        }
        // 議題・前提の写しは録音を始めたあと（通信を待って出だしを取りこぼさないように）
        self.apply_event_prep(&m.id, &ev).await;
        Ok(m)
    }

    fn spawn_background(self: &Arc<Self>) {
        // 論点整理モードの会議を記録しているあいだ、15 秒ごとに更新が要るか見る（17.7）
        let me = self.clone();
        crate::rt::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(15)).await;
                let Some(id) = me.active_meeting() else { continue };
                let on = me.db.meeting_extra(&id).ok().and_then(|(e, _)| e).and_then(|e| e.get("issueMode").and_then(Value::as_bool)).unwrap_or(false);
                if on {
                    let _ = me.update_issues(&id, false).await;
                }
            }
        });
        // 既定の名前のまま終わった最近の会議に名前を付ける（起動の少しあと。同期で届いた題名を先に反映させる）
        let me = self.clone();
        crate::rt::spawn(async move {
            tokio::time::sleep(Duration::from_secs(20)).await;
            me.name_unnamed_meetings().await;
            me.seed_vocabulary().await;
        });
        let me = self.clone();
        crate::rt::spawn(async move {
            loop {
                let on = me.settings.read().unwrap().calendar_enabled;
                if on {
                    me.check_upcoming(chrono::Utc::now()).await;
                }
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        });
        // 会議の見張り（17.13）：1 秒ごとに、始まり・終わりを決める
        let me = self.clone();
        crate::rt::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                me.detect_tick().await;
            }
        });
        let me = self.clone();
        crate::rt::spawn(async move {
            loop {
                // サーバーに置いた OpenAI のキー（10 分ごと）
                me.refresh_server_openai_key().await;
                tokio::time::sleep(Duration::from_secs(600)).await;
            }
        });
        let me = self.clone();
        crate::rt::spawn(async move {
            loop {
                if me.settings.read().unwrap().cloud_sync {
                    let _ = me.sync_now().await;
                }
                // 送れなかったキャプチャを送り直す（17.8）
                for id in me.db.meetings_with_unsent_captures() {
                    me.upload_captures(&id).await;
                }
                // 30 秒ごと、または会議の終了・設定の変更・「今すぐ同期」で
                let _ = tokio::time::timeout(Duration::from_secs(30), me.sync_kick.notified()).await;
            }
        });
        let me = self.clone();
        crate::rt::spawn(async move {
            loop {
                me.cleanup_local_audio();
                tokio::time::sleep(Duration::from_secs(3600)).await;
            }
        });
    }

    /// 開始1分前（から開始2分後まで）の予定を通知する。同じ予定は1回だけ
    pub async fn check_upcoming(&self, now: chrono::DateTime<chrono::Utc>) {
        let mut evs = self.list_upcoming_events().await;
        if evs.is_empty() {
            evs = self.events_cache.lock().unwrap().values().cloned().collect();
        }
        for e in evs.iter() {
            // 17.21 会議 URL のある予定は、3 分前に右上へ「参加する」を出す（1 つの予定に 1 回。記録中は出さない）
            let Ok(st) = chrono::DateTime::parse_from_rfc3339(&e.start) else { continue };
            let secs = (st.with_timezone(&chrono::Utc) - now).num_seconds();
            if e.url.is_some() && (0..=180).contains(&secs) && !self.has_open_meeting() && self.notified.lock().unwrap().insert(format!("join:{}", e.id)) {
                self.show_join_prompt(e, secs);
            }
        }
        for e in evs {
            let Ok(st) = chrono::DateTime::parse_from_rfc3339(&e.start) else { continue };
            let secs = (st.with_timezone(&chrono::Utc) - now).num_seconds();
            if !(-120..=60).contains(&secs) || !self.notified.lock().unwrap().insert(e.id.clone()) {
                continue;
            }
            let time = st.with_timezone(&chrono::Local).format("%H:%M");
            let mut actions = vec![("start_transcription", "文字起こしを開始")];
            if e.url.is_some() {
                actions.push(("call_bot", "ボットを呼ぶ"));
            }
            actions.push(("dismiss", "閉じる"));
            self.notices.raise_id(&format!("upcoming:{}", e.id), "upcoming", None, "まもなく会議が始まります", &format!("{time}「{}」", e.title), &actions);
        }
    }

    /// 手元の音声を、設定の日数を過ぎたら消す（ボットの録音と字幕は消さない）
    pub fn cleanup_local_audio(&self) -> usize {
        let Some(days) = self.settings.read().unwrap().keep_local_audio_days else { return 0 };
        let cutoff = (chrono::Utc::now() - chrono::Duration::days(days.max(0))).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut n = 0;
        for (run, kind, path) in self.db.local_audio_before(&cutoff).unwrap_or_default() {
            let _ = std::fs::remove_file(&path);
            if self.db.clear_track_audio(&run, kind).is_ok() {
                n += 1;
            }
        }
        n
    }
}

/// 開始時刻から ms だけ後の時刻（途中で止まった会議の終わり）
fn utc_after(started_at: &str, ms: i64) -> String {
    chrono::DateTime::parse_from_rfc3339(started_at)
        .map(|t| (t + chrono::Duration::milliseconds(ms)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(|_| clock::utc_now())
}

fn chunk_files(dir: &Path, prefix: &str) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok().map(|e| e.path()))
                .filter(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with(prefix) && n.ends_with(".wav")))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

// ---- クラウド同期（CONTRACTS.md 7章）----
impl Core {
    pub fn sync_status(&self) -> SyncStatus {
        let mut st = self.sync_status.lock().unwrap().clone();
        st.pending = crate::sync::pending_count(&self.db);
        st
    }

    fn set_sync_status(&self, f: impl FnOnce(&mut SyncStatus)) {
        let st = {
            let mut g = self.sync_status.lock().unwrap();
            f(&mut g);
            g.clone()
        };
        let mut st = st;
        st.pending = crate::sync::pending_count(&self.db);
        self.sink.emit("sync_state", json!(st));
    }

    /// 今すぐ同期する。設定で切っていれば何もしない
    /// 走っている同期が終わるまで待つ
    pub async fn wait_sync_idle(&self) {
        drop(self.sync_lock.lock().await);
    }

    pub async fn sync_now(self: &Arc<Self>) -> SyncStatus {
        let st = self.get_settings();
        if !st.cloud_sync {
            return self.sync_status();
        }
        let Ok(client) = self.bot_client() else {
            self.set_sync_status(|s| {
                s.state = "error".into();
                s.message = Some("サーバーの URL とトークンを設定してください。".into());
            });
            return self.sync_status();
        };
        let _guard = self.sync_lock.lock().await;
        // 順番を待つあいだに同期がオフにされたら、送らない（オフにした直後の会議を送ってしまわないように）
        let st = self.get_settings();
        if !st.cloud_sync {
            return self.sync_status();
        }
        self.set_sync_status(|s| s.state = "syncing".into());
        let active = self.active_meeting();
        let mut skip = std::collections::HashSet::new();
        if let Some(a) = &active {
            let mut lp = self.live_pushed.lock().unwrap();
            match &*lp {
                Some((id, t)) if id == a && t.elapsed() < Duration::from_secs(300) => {
                    skip.insert(a.clone());
                }
                _ => *lp = Some((a.clone(), std::time::Instant::now())),
            }
        }
        let syncer = crate::sync::Syncer { db: &self.db, client: &client, audio: st.cloud_sync_audio, active, skip, meetings_dir: self.data_dir.join("meetings") };
        match syncer.run().await {
            Ok(rep) => {
                for id in rep.changed.iter().chain(rep.deleted.iter()) {
                    self.sink.emit("meeting_changed", json!({"meetingId": id}));
                }
                let msg = if !rep.problems.is_empty() {
                    Some(rep.problems.join(" / "))
                } else if st.cloud_sync_audio && !rep.files_available {
                    Some("サーバーに音声の置き場（R2）がないため、音声は同期していません。".into())
                } else {
                    None
                };
                self.set_sync_status(|s| {
                    s.state = "idle".into();
                    s.last_synced_at = Some(clock::utc_now());
                    s.message = msg;
                    s.files_available = Some(rep.files_available);
                });
            }
            Err(e) => self.set_sync_status(|s| {
                s.state = "error".into();
                s.message = Some(format!("同期できませんでした：{e:#}"));
            }),
        }
        self.sync_status()
    }

    /// 手元に無い音声がクラウドにあれば、裏で取ってくる（音声も同期する設定のとき）
    fn fetch_cloud_audio(self: &Arc<Self>, meeting_id: &str) {
        let st = self.get_settings();
        if !(st.cloud_sync && st.cloud_sync_audio) {
            return;
        }
        let Ok(client) = self.bot_client() else { return };
        if !self.fetching_audio.lock().unwrap().insert(meeting_id.to_string()) {
            return;
        }
        let me = self.clone();
        let id = meeting_id.to_string();
        crate::rt::spawn(async move {
            match crate::sync::download_missing_audio(&me.db, &client, &id, &me.meeting_dir(&id)).await {
                Ok(n) if n > 0 => me.sink.emit("meeting_changed", json!({"meetingId": id})),
                Ok(_) => {}
                Err(e) => crate::alog!("download cloud audio: {e:#}"),
            }
            me.fetching_audio.lock().unwrap().remove(&id);
        });
    }
}

// ---- 会議の追加情報（CONTRACTS.md 9章）----
impl Core {
    /// 自分で書く項目（メモ・印）と、利用者が直した要約・議事メモ（17.85）。CRM などが足した項目は書き換えない
    pub fn set_meeting_extra(&self, meeting_id: &str, key: &str, value: Value) -> Result<()> {
        if !matches!(key, "notes" | "prep" | "calendarEvent" | "highlights" | "participants" | "assistMode" | "summary" | "summaryData" | "minutes") {
            bail!("この項目は書き換えられません");
        }
        self.put_extra(meeting_id, key, value)?;
        if matches!(key, "calendarEvent" | "summary") {
            // 予定の紐付けと一覧の要約を更新する。要約の手直しは summaryData → summary の最後に一度だけ知らせる。
            self.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
        }
        self.sync_kick.notify_one();
        Ok(())
    }

    /// 録画・音声の再生用 URL。`url` があればそのまま、`file` ならサーバーの置き場の期限つき URL
    pub async fn media_url(&self, meeting_id: &str, media: &Value) -> Option<String> {
        if let Some(u) = media.get("url").and_then(Value::as_str).filter(|u| u.starts_with("https://")) {
            return Some(u.to_string());
        }
        let file = media.get("file").and_then(Value::as_str)?;
        let c = self.bot_client().ok()?;
        c.sign_file(&crate::sync::file_key(meeting_id, file)).await.ok()
    }
}

// ---- 音声の確認（許可とテスト）----
impl Core {
    /// 許可の状態：mic / speech / calendar は granted・denied・undetermined など。systemAudio は "test"（取り込んで確かめる）
    pub async fn permissions(&self) -> Value {
        match self.helper() {
            Some(h) => h.call("permissions", json!({}), Duration::from_secs(5)).await.unwrap_or_else(|e| json!({"error": e.message})),
            None => json!({"error": "音声ヘルパーが動いていません"}),
        }
    }

    /// 許可を求める（mic / speech）。初回は macOS の確認が出る
    pub async fn request_permission(&self, kind: &str) -> Result<Value> {
        let h = self.helper().ok_or_else(|| anyhow!("音声ヘルパーが動いていません"))?;
        h.call("request_permission", json!({"kind": kind}), Duration::from_secs(300)).await.map_err(|e| anyhow!(e.message))
    }

    /// テストを始める：マイクとブラウザの音を取り込み、音量を audio_test 事件で流す（文字起こし中はできない）
    pub async fn start_audio_test(&self) -> Result<()> {
        if self.active_meeting().is_some() {
            bail!("文字起こし中はテストできません");
        }
        let h = self.helper().ok_or_else(|| anyhow!("音声ヘルパーが動いていません"))?;
        *self.audio_test.lock().unwrap() = Some(AudioTest { mic: Default::default(), last_emit: std::time::Instant::now(), levels: (0.0, 0.0), heard: (0.0, 0.0) });
        let st = self.get_settings();
        let prefixes = with_meeting_apps(self.browser_prefixes_for(&st.browser).await);
        let r = h
            .call(
                "start_capture",
                json!({"mic": {"enabled": true, "device_uid": st.mic_device_uid, "voice_processing": st.voice_processing},
                       "browser": {"enabled": true, "bundle_prefixes": prefixes, "call_prefixes": crate::detect::call_app_capture_prefixes(), "watch_elsewhere": false}}),
                Duration::from_secs(20),
            )
            .await;
        if let Err(e) = r {
            *self.audio_test.lock().unwrap() = None;
            bail!("音を取り込めませんでした：{}", e.message);
        }
        Ok(())
    }

    /// テストを止める。返り値はテスト中に聞こえた最大の音量 {mic, browser}（0〜1）
    pub async fn stop_audio_test(&self) -> Value {
        if let Some(h) = self.helper() {
            let _ = h.call("stop_capture", json!({}), Duration::from_secs(10)).await;
        }
        let t = self.audio_test.lock().unwrap().take();
        match t {
            Some(t) => json!({"mic": t.heard.0, "browser": t.heard.1}),
            None => json!({"mic": 0, "browser": 0}),
        }
    }

    fn on_test_audio(&self, v: &Value) {
        let Some(track) = v.get("track").and_then(Value::as_str).and_then(TrackKind::parse) else { return };
        let Some(b64) = v.get("pcm").and_then(Value::as_str) else { return };
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) else { return };
        let pcm: Vec<i16> = bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
        let level = (crate::vad::rms(&pcm) * 4.0).min(1.0);
        let mut g = self.audio_test.lock().unwrap();
        let Some(t) = g.as_mut() else { return };
        match track {
            TrackKind::Mic => {
                t.levels.0 = level;
                t.heard.0 = t.heard.0.max(level);
                t.mic.extend(pcm.iter().copied());
                while t.mic.len() > TEST_KEEP_SAMPLES {
                    t.mic.pop_front();
                }
            }
            TrackKind::Browser => {
                t.levels.1 = level;
                t.heard.1 = t.heard.1.max(level);
            }
        }
        if t.last_emit.elapsed() >= Duration::from_millis(90) {
            t.last_emit = std::time::Instant::now();
            self.sink.emit("audio_test", json!({"mic": t.levels.0, "browser": t.levels.1}));
        }
    }

    /// テスト中のマイクの直近の音（最大 8 秒）を、設定のエンジンで文字にする
    pub async fn audio_test_transcribe(&self) -> Result<Value> {
        let pcm: Vec<i16> = {
            let g = self.audio_test.lock().unwrap();
            let t = g.as_ref().ok_or_else(|| anyhow!("先にテストを始めてください"))?;
            t.mic.iter().copied().collect()
        };
        if pcm.len() < 16_000 || crate::vad::rms(&pcm) < 0.003 {
            bail!("マイクの音がほとんど入っていません。マイクに向かって話してから押してください");
        }
        let st = self.get_settings();
        let engine = self.queue.engines.read().unwrap().get(st.default_engine.as_str()).cloned();
        let engine = engine.ok_or_else(|| match st.default_engine {
            EngineId::Openai => anyhow!("OpenAI の API キーが設定されていません"),
            _ => anyhow!("Mac 内蔵の音声認識が使えません（音声ヘルパーが動いていません）"),
        })?;
        let dir = self.data_dir.join("tmp");
        std::fs::create_dir_all(&dir)?;
        let path = dir.join("audio-test.wav");
        audio::write_wav(&path, &pcm)?;
        let r = engine.transcribe(&path, &st.language).await;
        let _ = std::fs::remove_file(&path);
        match r {
            Ok(t) => Ok(json!({"text": t.text, "engine": t.engine})),
            Err(e) => bail!("文字にできませんでした：{e}"),
        }
    }
}

// ---- ログイン（Mac アプリ）----
/// 既定のサーバー（設定が空のとき）。ビルド時に .env.local の MYREC_SERVER_URL から入る。空もありうる
pub const DEFAULT_SERVER_URL: &str = env!("MYREC_DEFAULT_SERVER_URL");

impl Core {
    /// パスワードでサーバーにログインし、この Mac 用の端末トークンを受け取って保存する
    pub async fn login(self: &Arc<Self>, server_url: Option<&str>, email: Option<&str>, password: &str) -> Result<()> {
        let email = email.map(str::trim).filter(|s| !s.is_empty());
        let base = server_url.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(DEFAULT_SERVER_URL).trim_end_matches('/').to_string();
        if base.is_empty() {
            bail!("サーバーの URL を入れてください");
        }
        if !(base.starts_with("https://") || base.starts_with("http://")) {
            bail!("サーバーの URL は https:// から始まる形で入れてください");
        }
        let name = std::process::Command::new("scutil").args(["--get", "ComputerName"]).output().ok().and_then(|o| String::from_utf8(o.stdout).ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| "Mac".into());
        let r = reqwest::Client::new()
            .post(format!("{base}/v1/login"))
            .json(&json!({"email": email, "password": password, "client": "mac", "name": name}))
            .timeout(Duration::from_secs(20))
            .send()
            .await
            .map_err(|_| anyhow!("サーバーにつながりません。URL とネットワークを確かめてください"))?;
        let st = r.status();
        let v: Value = r.json().await.unwrap_or(Value::Null);
        if !st.is_success() {
            bail!("{}", v.get("message").and_then(Value::as_str).unwrap_or("ログインできませんでした"));
        }
        let token = v.get("token").and_then(Value::as_str).ok_or_else(|| anyhow!("サーバーの応答が正しくありません"))?;
        // ユーザーが変わったら、前のユーザーの会議を手元から消して同期をやり直す（13章）
        let user = v.get("user").cloned().unwrap_or(Value::Null);
        let new_id = user.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let old = self.get_settings();
        let switched = if !old.account_user_id.is_empty() {
            old.account_user_id != new_id
        } else {
            // ユーザーの記録がない：古い版のログイン（管理者）で同期していたなら、管理者以外に入ったときだけ切り替え
            crate::sync::has_synced(&self.db) && user.get("role").and_then(Value::as_str) != Some("admin")
        };
        if switched && !new_id.is_empty() {
            let _guard = self.sync_lock.lock().await;
            let ids = crate::sync::reset_for_account_switch(&self.db, &self.data_dir.join("meetings"))?;
            for id in ids {
                self.sink.emit("meeting_changed", json!({"meetingId": id}));
            }
        }
        self.set_account(&user);
        self.set_server_token(Some(token))?;
        // ログインしたら、ブラウザ版と同じ会議が見えるようにクラウド同期をオンにする
        let mut s = self.get_settings();
        s.server_url = base;
        s.cloud_sync = true;
        s.cloud_sync_decided = true;
        if !s.cloud_sync_audio_decided {
            s.cloud_sync_audio = true;
            s.cloud_sync_audio_decided = true;
        }
        self.save_settings(s)?;
        self.reload_bot();
        self.sync_kick.notify_one();
        Ok(())
    }

    /// ログアウト：サーバーでこの端末のトークンを使えなくし、手元からも消す（会議の記録は残る）
    pub async fn logout(self: &Arc<Self>) -> Result<()> {
        if let Ok(c) = self.bot_client() {
            let _ = reqwest::Client::new().post(format!("{}/v1/logout", c.base)).bearer_auth(&c.token).timeout(Duration::from_secs(10)).send().await;
        }
        self.set_server_token(None)?;
        // ユーザーの ID は残す（次に別のユーザーで入ったら、手元の会議を入れ替えるため）。表示だけ消す
        let mut s = self.get_settings();
        s.account_email.clear();
        s.account_name.clear();
        s.account_role.clear();
        self.save_account(s);
        Ok(())
    }

    fn save_account(self: &Arc<Self>, s: Settings) {
        self.account_write.store(true, std::sync::atomic::Ordering::Relaxed);
        let r = self.save_settings(s);
        self.account_write.store(false, std::sync::atomic::Ordering::Relaxed);
        if let Err(e) = r {
            crate::alog!("save account: {e:#}");
        }
    }

    fn set_account(self: &Arc<Self>, user: &Value) {
        let g = |k: &str| user.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let mut s = self.get_settings();
        s.account_user_id = g("id");
        s.account_email = g("email");
        s.account_name = g("name");
        s.account_role = g("role");
        self.save_account(s);
    }

    /// ログイン中のユーザーを取り直す（前の版でログインした Mac は、ユーザーの記録がないため）
    pub async fn refresh_account(self: &Arc<Self>) {
        let Ok(c) = self.bot_client() else { return };
        let Ok(r) = reqwest::Client::new().get(format!("{}/v1/me", c.base)).bearer_auth(&c.token).timeout(Duration::from_secs(10)).send().await else { return };
        if !r.status().is_success() {
            return;
        }
        let Ok(v) = r.json::<Value>().await else { return };
        if let Some(u) = v.get("user") {
            let cur = self.get_settings();
            let id = u.get("id").and_then(Value::as_str).unwrap_or("");
            if cur.account_user_id != id || cur.account_name != u.get("name").and_then(Value::as_str).unwrap_or("") || cur.account_role != u.get("role").and_then(Value::as_str).unwrap_or("") {
                self.set_account(u);
                self.sink.emit("settings_changed", json!({}));
            }
        }
    }
}

// ---- 入れ直したあとの許可（CONTRACTS.md 10.1）----
impl Core {
    /// 新しい版を初めて開いたとき、マイクが許可されていなければ、古い版に結びついた許可を消して求め直す。
    /// （アドホック署名だった版から入れ直すと、システム設定でオンにしても効かないことがあるため）
    pub async fn fix_permissions_after_update(self: &Arc<Self>, build_id: &str) {
        // 試しに動かすとき（17.92）と試験では、ふだん使っているアプリの許可に触らない
        if !self.secrets.is_keychain() {
            return;
        }
        let mark = self.data_dir.join("last-helper-build");
        let last = std::fs::read_to_string(&mark).unwrap_or_default();
        if last.trim() == build_id {
            return;
        }
        let _ = std::fs::write(&mark, build_id);
        let p = self.permissions().await;
        let mic = p.get("mic").and_then(Value::as_str).unwrap_or("");
        // 取り直すのは「拒否」になっているときだけ（古い版に結びついた許可が効かなくなった場合）。
        // 許可済み・まだ決めていない（未決定）なら何もしない（ほかの許可まで消さないため）
        if mic != "denied" {
            return;
        }
        for (service, id) in [("Microphone", "jp.myrec.helper"), ("Microphone", "jp.myrec.desktop"), ("AudioCapture", "jp.myrec.helper"), ("SpeechRecognition", "jp.myrec.helper")] {
            let _ = std::process::Command::new("/usr/bin/tccutil").args(["reset", service, id]).output();
        }
        crate::alog!("permissions: reset stale TCC entries after update (mic was {mic})");
        // 求め直す（macOS の確認が出る）
        let _ = self.request_permission("mic").await;
    }
}

/// 単語登録を整える：前後の空白と区切り文字を除き、空と重なりを捨て、200 語・1 語 50 文字まで
pub fn clean_vocabulary(terms: &[String]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for t in terms {
        let s: String = t.replace(['\r', '\n', '\t', ',', '、'], " ").trim().chars().take(50).collect();
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
        if out.len() >= 200 {
            break;
        }
    }
    out
}

/// 会議 URL を比べるための形（https・末尾の / と ? 以降を除き、小文字に）
fn same_meeting_url(u: &str) -> String {
    let u = u.trim().to_lowercase();
    let u = u.strip_prefix("https://").or_else(|| u.strip_prefix("http://")).unwrap_or(&u).to_string();
    let u = u.split(['?', '#']).next().unwrap_or("").trim_end_matches('/').to_string();
    u
}

#[cfg(test)]
mod meeting_start_tests {
    use super::*;
    use crate::events::RecordingSink;

    // Core::start を通さず、バックグラウンド通信・検知・実ヘルパーを起動しない。
    pub(super) fn isolated_core(dir: &Path, sink: Sink) -> Arc<Core> {
        crate::rt::remember_current();
        let db = Db::open(&dir.join("test.db")).unwrap();
        let settings = Arc::new(RwLock::new(Settings::default()));
        let notices = Notices::new(sink.clone());
        let queue = Queue::new(db.clone(), sink.clone(), notices.clone(), settings.clone());
        let core = Arc::new(Core {
            db,
            data_dir: dir.to_path_buf(),
            settings,
            sink,
            notices,
            queue: queue.clone(),
            secrets: Secrets::files(dir.join("secrets")),
            helper: RwLock::new(None),
            helper_exe: None,
            helper_restarts: Mutex::new(vec![]),
            stall_pending: std::sync::atomic::AtomicBool::new(false),
            stall_kill: std::sync::atomic::AtomicBool::new(false),
            capture_helper: tokio::sync::Mutex::new(None),
            capture_args: Mutex::new(None),
            browser_switched_from: Mutex::new(None),
            naming_sweep: std::sync::atomic::AtomicBool::new(false),
            issue_runs: Mutex::new(Default::default()),
            capture_target: Mutex::new(still_capture::CaptureSelection::default()),
            device_id: "test-device".into(),
            mic_muted: std::sync::atomic::AtomicBool::new(false),
            account_write: std::sync::atomic::AtomicBool::new(false),
            active: Mutex::new(None),
            recording_lock: tokio::sync::Mutex::new(()),
            speechmatics_lock: tokio::sync::Mutex::new(()),
            event_recordings: Mutex::new(std::collections::HashMap::new()),
            bot: RwLock::new(None),
            bot_task: Mutex::new(None),
            downloading: Default::default(),
            events_cache: Default::default(),
            notified: Default::default(),
            detector: session::default_detector,
            vad: VadConfig::default(),
            sync_status: Mutex::new(SyncStatus { state: "off".into(), ..Default::default() }),
            sync_kick: tokio::sync::Notify::new(),
            sync_lock: tokio::sync::Mutex::new(()),
            live_pushed: Mutex::new(None),
            fetching_audio: Default::default(),
            server_openai: RwLock::new(false),
            hints: Arc::new(RwLock::new(vec![])),
            summarizing: Default::default(),
            finalizing: Default::default(),
            audio_test: Mutex::new(None),
            call_detect: Mutex::new(crate::detect::Detector::new()),
            call_apps: Mutex::new(vec![]),
            call_prompt: Mutex::new(None),
            capture_override: Mutex::new(None),
            t0: std::time::Instant::now(),
            term_fixing: Default::default(),
            prep_lock: Mutex::new(()),
            google_upcoming: Mutex::new(None),
            google_has_accounts: Mutex::new(None),
            live_unknown_at: Mutex::new(None),
        });
        core.queue.set_engine(EngineId::Mac, Some(Arc::new(crate::engine::FakeEngine {
            f: Box::new(|_| unreachable!("no audio in lifecycle tests")),
        })));
        core
    }

    #[tokio::test]
    async fn summary_edit_notifies_meeting_list_once_after_both_writes() {
        let dir = tempfile::tempdir().unwrap();
        let sink = RecordingSink::default();
        let core = isolated_core(dir.path(), Arc::new(sink.clone()));
        let id = core.create_meeting(Some("週次の定例"), None).unwrap().id;
        core.put_extra(&id, "summary", json!("変更前")).unwrap();
        assert_eq!(core.list_meetings(None).unwrap()[0].summary_text.as_deref(), Some("変更前"));
        sink.events.lock().unwrap().clear();

        // 画面の summaryWrites と同じ順で保存する。
        core.set_meeting_extra(&id, "summaryData", json!({"overview": "変更後", "edited": true})).unwrap();
        assert!(sink.named("meeting_changed").is_empty());
        core.set_meeting_extra(&id, "summary", json!("変更後")).unwrap();
        assert_eq!(sink.named("meeting_changed"), vec![json!({"meetingId": id})]);
        assert_eq!(core.list_meetings(None).unwrap()[0].summary_text.as_deref(), Some("変更後"));
    }

    fn event() -> CalendarEvent {
        CalendarEvent { id: "test-event".into(), title: "synthetic".into(),
            start: "2026-12-12T01:00:00Z".into(), end: "2026-12-12T02:00:00Z".into(),
            url: None, calendar: None, calendar_id: None, uid: None, attendees: vec![] }
    }

    // JSON の応答だけを返す模擬プロセス。音声・画面・ネットの API は使わない。
    pub(super) async fn helper(dir: &Path) -> Arc<HelperClient> {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("fake-helper");
        std::fs::write(&path, r##"#!/usr/bin/env python3
import json, sys, time, threading
from pathlib import Path
root = Path(__file__).parent
print(json.dumps({'t': 'ready'}), flush=True)
for line in sys.stdin:
    req = json.loads(line)
    cmd = req['cmd']
    with (root / 'commands').open('a') as log:
        log.write(cmd + '\n')
    if cmd == 'list_browsers':
        with (root / 'browser_args').open('a') as log:
            log.write(json.dumps(req) + '\n')
        while not (root / 'release').exists():
            time.sleep(0.01)
    resp = {'t': 'ack', 'id': req['id']}
    if cmd == 'list_browsers':
        resp['name'] = 'Google Chrome'
    if cmd == 'prepare_caption_languages':
        resp.update(ready=True)
    if cmd == 'switch_browser':
        resp.update(browser_running=not (root / 'no_tap').exists(), mic_running=True)
        (root / 'switch_args').write_text(json.dumps(req))
        if (root / 'fail_switch').exists():
            resp.update(t='error', kind='test', message='synthetic switch failure')
    if cmd == 'start_capture' and (root / 'fail').exists():
        resp.update(t='error', kind='test', message='synthetic failure')
    if cmd == 'start_capture' and (root / 'block_start').exists():
        def finish(reply):
            while not (root / 'release_start').exists():
                time.sleep(0.01)
            print(json.dumps(reply), flush=True)
        threading.Thread(target=finish, args=(resp,), daemon=True).start()
        continue
    print(json.dumps(resp), flush=True)
"##).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        HelperClient::spawn(&path).await.unwrap()
    }

    pub(super) async fn wait_for_browser(dir: &Path) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if std::fs::read_to_string(dir.join("commands")).unwrap_or_default().contains("list_browsers") { break; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.unwrap();
    }

    #[tokio::test]
    async fn browser_audio_notices_recover_independently_and_clear_on_switch_and_stop() {
        let dir = tempfile::tempdir().unwrap();
        let core = isolated_core(dir.path(), Arc::new(RecordingSink::default()));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        std::fs::write(dir.path().join("release"), "").unwrap();
        let mid = core.create_meeting(None, None).unwrap().id;
        let silent = |ok: bool| core.on_helper_event(json!({"t":"browser_audio", "reason":"silent_after_change", "ok":ok}));
        let stalled = |ok: bool| core.on_helper_event(json!({"t":"browser_audio", "ok":ok}));
        let silence_id = format!("browser_silent_after_change:{mid}");
        let stall_id = format!("browser_no_audio:{mid}");
        silent(false);
        assert!(core.notices.list().is_empty());
        core.start_transcription(&mid, None).await.unwrap();
        silent(false);
        silent(false);
        stalled(false);
        assert_eq!(core.notices.list().len(), 2);
        stalled(true);
        assert!(core.notices.get(&stall_id).is_none());
        assert!(core.notices.get(&silence_id).is_some());
        stalled(false);
        silent(true);
        assert!(core.notices.get(&silence_id).is_none());
        assert!(core.notices.get(&stall_id).is_some());
        silent(false);
        core.choose_capture_browser("Microsoft Edge").await.unwrap();
        assert!(core.notices.list().is_empty());
        silent(false);
        stalled(false);
        core.stop_transcription(&mid).await.unwrap();
        silent(false);
        assert!(core.notices.list().is_empty());
    }

    #[tokio::test]
    async fn browser_audio_reconnect_preserves_capture_and_waits_for_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let core = isolated_core(dir.path(), Arc::new(RecordingSink::default()));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        std::fs::write(dir.path().join("release"), "").unwrap();
        let mid = core.create_meeting(None, None).unwrap().id;
        core.start_transcription(&mid, None).await.unwrap();
        core.set_mic_muted(&mid, true).unwrap();
        let args = core.capture_args.lock().unwrap().clone().unwrap();
        core.on_helper_event(json!({"t":"browser_audio", "reason":"silent_after_change", "ok":false}));
        let n = core.notices.get(&format!("browser_silent_after_change:{mid}")).unwrap();
        let action = &n.actions[0].id;
        assert_eq!(action, "reconnect_browser");
        std::fs::write(dir.path().join("fail_switch"), "").unwrap();
        assert!(core.notice_action(&n.id, action).await.is_err());
        assert!(core.notices.get(&n.id).is_some());
        std::fs::remove_file(dir.path().join("fail_switch")).unwrap();
        core.notice_action(&n.id, action).await.unwrap();
        assert!(core.notices.get(&n.id).is_some());
        assert!(core.mic_muted());
        let mut sent: Value = serde_json::from_slice(&std::fs::read(dir.path().join("switch_args")).unwrap()).unwrap();
        sent.as_object_mut().unwrap().remove("cmd");
        sent.as_object_mut().unwrap().remove("id");
        assert_eq!(sent, args["browser"]);
        assert_eq!(core.capture_args.lock().unwrap().as_ref(), Some(&args));
        // 録音操作を待っている間に復旧した場合、古い警告から再接続しない。
        let guard = core.recording_lock.lock().await;
        let mut delayed = Box::pin(core.notice_action(&n.id, action));
        assert!(tokio::time::timeout(Duration::from_millis(5), &mut delayed).await.is_err());
        core.on_helper_event(json!({"t":"browser_audio", "reason":"silent_after_change", "ok":true}));
        drop(guard);
        delayed.await.unwrap();
        assert!(core.notices.get(&n.id).is_none());
        core.stop_transcription(&mid).await.unwrap();
        core.notice_action(&n.id, action).await.unwrap();
        let commands = std::fs::read_to_string(dir.path().join("commands")).unwrap();
        assert_eq!(commands.lines().collect::<Vec<_>>(), vec!["list_browsers", "start_capture", "switch_browser", "switch_browser", "stop_capture"]);
    }

    #[tokio::test]
    async fn url_presence_does_not_override_setting_but_join_and_live_browser_do() {
        let dir = tempfile::tempdir().unwrap();
        let core = isolated_core(dir.path(), Arc::new(RecordingSink::default()));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        std::fs::write(dir.path().join("release"), "").unwrap();
        let m = core.create_meeting(Some("synthetic"), Some("https://meet.google.com/abc-defg-hij")).unwrap();
        assert_eq!(core.initial_audio_target(&m.id, "Microsoft Edge", false).await.0, "Microsoft Edge");
        assert_eq!(core.initial_audio_target(&m.id, "Microsoft Edge", true).await.0, "Google Chrome");
        *core.call_apps.lock().unwrap() = vec![crate::detect::Seen {
            bundle: "com.microsoft.edgemac".into(), name: "Microsoft Edge".into(),
            input: true, output: true, procs: vec![],
        }];
        assert_eq!(core.initial_audio_target(&m.id, "Google Chrome", true).await.0, "Microsoft Edge");
        assert_eq!(core.initial_audio_target(&m.id, "Google Chrome", false).await.0, "Microsoft Edge");
        core.call_apps.lock().unwrap().push(crate::detect::Seen {
            bundle: "com.google.Chrome".into(), name: "Google Chrome".into(),
            input: true, output: true, procs: vec![],
        });
        assert_eq!(core.initial_audio_target(&m.id, "Microsoft Edge", true).await.0, "Microsoft Edge");
        assert_eq!(core.get_settings().browser, "Google Chrome");
        let args = std::fs::read_to_string(dir.path().join("browser_args")).unwrap();
        let first: Value = serde_json::from_str(args.lines().next().unwrap()).unwrap();
        assert!(!first.to_string().contains("meet.google.com"));
    }

    #[tokio::test]
    async fn concurrent_event_starts_are_local_before_browser_and_create_one_meeting() {
        let dir = tempfile::tempdir().unwrap();
        let sink = RecordingSink::default();
        let core = isolated_core(dir.path(), Arc::new(sink.clone()));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        let ev = event();
        core.cache_event(ev.clone());
        let c = core.clone();
        let first = tokio::spawn(async move { c.start_from_event("test-event", true, false).await.unwrap() });
        wait_for_browser(dir.path()).await;
        let mid = core.active_meeting().expect("local ownership during browser wait");
        assert_eq!(sink.named("navigate")[0]["fromStart"], true);
        assert_eq!(sink.named("navigate")[0]["route"], format!("#/meeting/{mid}"));
        let c = core.clone();
        let second = tokio::spawn(async move { c.start_from_event("test-event", true, false).await.unwrap() });
        std::fs::write(dir.path().join("release"), "").unwrap();
        assert_eq!(first.await.unwrap().id, mid);
        assert_eq!(second.await.unwrap().id, mid);
        assert_eq!(core.db.runs(&mid).unwrap().len(), 1);
        let mut other = ev.clone();
        other.id = "other".into();
        assert!(core.start_from_event_with("other", true, false, Some(other)).await.is_err());
        assert_eq!(core.active_meeting(), Some(mid.clone()));
        assert_eq!(core.db.meetings_with_status(MeetingStatus::Active).unwrap().len(), 1);
        core.stop_transcription(&mid).await.unwrap();
        assert_eq!(core.start_from_event("test-event", true, false).await.unwrap().id, mid);
        assert!(core.active_meeting().is_none());
        let commands = std::fs::read_to_string(dir.path().join("commands")).unwrap();
        assert_eq!(commands.lines().filter(|s| *s == "start_capture").count(), 1);
    }

    #[tokio::test]
    async fn stop_during_browser_wait_survives_caller_cancellation_without_resurrection() {
        let dir = tempfile::tempdir().unwrap();
        let core = isolated_core(dir.path(), Arc::new(RecordingSink::default()));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        let m = core.create_meeting(None, None).unwrap();
        let mid = m.id.clone();
        let c = core.clone();
        let start = tokio::spawn(async move { c.start_transcription(&mid, None).await });
        wait_for_browser(dir.path()).await;
        start.abort(); // 所有タスクは開始・後始末を最後まで処理する
        let c = core.clone();
        let mid = m.id.clone();
        let stop = tokio::spawn(async move { c.stop_transcription(&mid).await.unwrap() });
        std::fs::write(dir.path().join("release"), "").unwrap();
        stop.await.unwrap();
        assert!(core.active_meeting().is_none());
        assert!(core.capture_args.lock().unwrap().is_none());
        let runs = core.db.runs(&m.id).unwrap();
        assert_eq!(runs.len(), 1);
        assert_eq!(runs[0].state, RunState::Stopped);
        let commands = std::fs::read_to_string(dir.path().join("commands")).unwrap();
        assert_eq!(commands.lines().collect::<Vec<_>>(), vec!["list_browsers", "start_capture", "stop_capture"]);
    }

    #[tokio::test]
    async fn failed_start_cleans_up_and_releases_lock_for_next_start() {
        let dir = tempfile::tempdir().unwrap();
        let core = isolated_core(dir.path(), Arc::new(RecordingSink::default()));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        std::fs::write(dir.path().join("release"), "").unwrap();
        std::fs::write(dir.path().join("fail"), "").unwrap();
        let m = core.create_meeting(None, None).unwrap();
        assert!(core.start_transcription(&m.id, None).await.is_err());
        assert!(core.active_meeting().is_none());
        assert!(core.capture_args.lock().unwrap().is_none());
        std::fs::remove_file(dir.path().join("fail")).unwrap();
        core.start_transcription(&m.id, None).await.unwrap();
        assert_eq!(core.db.runs(&m.id).unwrap().len(), 2);
        core.stop_transcription(&m.id).await.unwrap();
    }

    #[tokio::test]
    async fn event_retry_after_missing_helper_or_capture_failure_keeps_meeting_id() {
        let dir = tempfile::tempdir().unwrap();
        let sink = RecordingSink::default();
        let core = isolated_core(dir.path(), Arc::new(sink.clone()));
        core.cache_event(event());
        let first = core.start_from_event("test-event", true, false).await.unwrap();
        assert!(core.active_meeting().is_none());
        assert_eq!(sink.named("navigate")[0]["fromStart"], true);
        assert_eq!(sink.named("navigate")[0]["route"], format!("#/meeting/{}", first.id));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        std::fs::write(dir.path().join("release"), "").unwrap();
        std::fs::write(dir.path().join("fail"), "").unwrap();
        let retry = core.start_from_event("test-event", true, false).await.unwrap();
        assert_eq!(retry.id, first.id);
        assert_eq!(sink.named("navigate").len(), 2, "capture failure must not resend navigate");
        assert!(sink.named("navigate").iter().all(|v| v["fromStart"] == true));
        assert!(core.active_meeting().is_none());
        assert_eq!(core.db.runs(&first.id).unwrap()[0].state, RunState::Failed);
        std::fs::remove_file(dir.path().join("fail")).unwrap();
        assert_eq!(core.start_from_event("test-event", true, false).await.unwrap().id, first.id);
        assert_eq!(core.active_meeting(), Some(first.id.clone()));
        core.stop_transcription(&first.id).await.unwrap();
    }

    #[tokio::test]
    async fn quick_start_and_direct_start_reuse_active_recording() {
        let dir = tempfile::tempdir().unwrap();
        let core = isolated_core(dir.path(), Arc::new(RecordingSink::default()));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        std::fs::write(dir.path().join("release"), "").unwrap();
        let (a, b) = tokio::join!(core.start_quick_recording(), core.start_quick_recording());
        let a = a.unwrap();
        assert_eq!(a.id, b.unwrap().id);
        core.start_transcription(&a.id, None).await.unwrap();
        assert_eq!(core.db.runs(&a.id).unwrap().len(), 1);
        assert_eq!(core.db.meetings_with_status(MeetingStatus::Active).unwrap().len(), 1);
        core.stop_transcription(&a.id).await.unwrap();
    }

    #[tokio::test]
    async fn queued_manual_switch_cannot_restart_stopped_capture() {
        let dir = tempfile::tempdir().unwrap();
        let core = isolated_core(dir.path(), Arc::new(RecordingSink::default()));
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        std::fs::write(dir.path().join("release"), "").unwrap();
        let m = core.start_quick_recording().await.unwrap();
        let guard = core.recording_lock.lock().await;
        let c = core.clone();
        let stop = tokio::spawn(async move { c.stop_transcription(&m.id).await.unwrap() });
        tokio::task::yield_now().await;
        let c = core.clone();
        let switch = tokio::spawn(async move { c.choose_capture_browser("Microsoft Edge").await });
        tokio::task::yield_now().await;
        drop(guard);
        stop.await.unwrap();
        assert!(switch.await.unwrap().is_err());
        assert!(core.active_meeting().is_none());
        let commands = std::fs::read_to_string(dir.path().join("commands")).unwrap();
        assert!(!commands.lines().any(|s| s == "switch_browser"));
        assert_eq!(core.get_settings().browser, "Google Chrome");
    }

    #[tokio::test]
    async fn helper_recovery_cannot_finish_start_after_stop() {
        let dir = tempfile::tempdir().unwrap();
        let mut core = isolated_core(dir.path(), Arc::new(RecordingSink::default()));
        let h = helper(dir.path()).await;
        Arc::get_mut(&mut core).unwrap().helper_exe = Some(dir.path().join("fake-helper"));
        *core.helper.write().unwrap() = Some(h);
        std::fs::write(dir.path().join("release"), "").unwrap();
        let m = core.start_quick_recording().await.unwrap();
        std::fs::write(dir.path().join("block_start"), "").unwrap();
        let c = core.clone();
        let recovery = tokio::spawn(async move { c.restart_helper().await });
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let commands = std::fs::read_to_string(dir.path().join("commands")).unwrap();
                if commands.lines().filter(|s| *s == "start_capture").count() == 2 { break; }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.unwrap();
        let c = core.clone();
        let mid = m.id.clone();
        let stop = tokio::spawn(async move { c.stop_transcription(&mid).await.unwrap() });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!stop.is_finished(), "stop must wait for the recovery start acknowledgement");
        std::fs::write(dir.path().join("release_start"), "").unwrap();
        recovery.await.unwrap();
        stop.await.unwrap();
        assert!(core.active_meeting().is_none());
        assert!(core.capture_args.lock().unwrap().is_none());
        assert_eq!(core.db.runs(&m.id).unwrap()[0].state, RunState::Stopped);
    }

    #[test]
    fn recurring_event_keys_include_occurrence_and_calendar() {
        let a = event();
        let mut b = a.clone();
        b.start = "2026-12-13T01:00:00Z".into();
        assert_ne!(Core::event_recording_key(&a), Core::event_recording_key(&b));
        b = a.clone();
        b.calendar_id = Some("another-calendar".into());
        assert_ne!(Core::event_recording_key(&a), Core::event_recording_key(&b));
    }
}
