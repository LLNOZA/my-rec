//! 結合試験：コア ⇄ 本物の音声ヘルパー ⇄ Mac 内蔵の音声認識（SpeechAnalyzer）
//! ヘルパーの `_feed_file` で、音声ファイルを本物の変換・分割に通して流す（許可のない環境でも動く）。
//! ヘルパーが未ビルド、または macOS 26 未満なら飛ばす。
use myrec_core::audio::{read_wav_16k_mono, write_wav};
use myrec_core::events::RecordingSink;
use myrec_core::model::*;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const SPEECH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../spikes/speech/audio");
const HELPER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../app/helper/build/myrec-helper.app/Contents/MacOS/myrec-helper");

fn s(n: &str) -> Vec<i16> {
    read_wav_16k_mono(&Path::new(SPEECH).join(format!("{n}.wav"))).unwrap()
}
fn sil(ms: usize) -> Vec<i16> {
    vec![0; ms * 16]
}
fn norm(t: &str) -> Vec<char> {
    // 表記の違いは誤りに数えない（漢数字→算用数字、どおり→通り）
    let t = t.replace("十五", "15").replace("どおり", "通り");
    t.chars().filter(|c| !c.is_whitespace() && !"、。，．,.？?！!".contains(*c)).collect()
}
fn cer(r: &str, h: &str) -> f64 {
    let (a, b) = (norm(r), norm(h));
    let mut p: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.iter().enumerate() {
        let mut c = vec![i + 1];
        for (j, y) in b.iter().enumerate() {
            c.push((p[j + 1] + 1).min(c[j] + 1).min(p[j] + usize::from(x != y)));
        }
        p = c;
    }
    p[b.len()] as f64 / a.len().max(1) as f64
}

async fn wait_until<F: Fn() -> bool>(f: F, secs: u64) -> bool {
    for _ in 0..secs * 10 {
        if f() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread")]
async fn real_helper_and_mac_speech_end_to_end() {
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    let h = c.helper().expect("helper attached");
    if !h.analyzer_available() {
        eprintln!("skip: SpeechAnalyzer unavailable (macOS < 26)");
        return;
    }
    // 一覧
    let browsers = c.list_browsers().await;
    assert!(browsers.as_array().unwrap().iter().any(|b| b["name"] == "Google Chrome"), "{browsers}");

    let m = c.create_meeting(Some("実ヘルパー試験"), None).unwrap();
    let run = c.start_transcription(&m.id, Some(EngineId::Mac)).await.unwrap();
    assert_eq!(run.engine, EngineId::Mac);
    // 初回の許可確認が終わった後の状態で判定する。DB の初期値も running なので、機器名の到着まで待つ。
    let permissions = c.permissions().await;
    let mic_granted = match permissions["mic"].as_str() {
        Some("granted") => true,
        Some("denied" | "restricted") => false,
        other => panic!("unexpected mic permission after capture start: {other:?}"),
    };
    let mic_ready = wait_until(|| {
        let runs = c.db.runs(&m.id).unwrap();
        let mic = runs.iter().find(|r| r.id == run.id).unwrap().tracks.iter().find(|t| t.kind == TrackKind::Mic).unwrap();
        let failed_notice = c.list_notices().iter().any(|n| n.kind == "track_failed_mic" && n.meeting_id.as_deref() == Some(&m.id));
        if mic_granted { mic.state == "running" && mic.device.is_some() && !failed_notice } else { mic.state == "failed" && failed_notice }
    }, 5).await;

    // ブラウザ音声：s01 → s03 → s06、自分：s02 → s04
    let browser = [s("s01"), sil(1500), s("s03"), sil(1500), s("s06"), sil(1500)].concat();
    let mic = [sil(500), s("s02"), sil(1500), s("s04"), sil(1500)].concat();
    let bp = d.path().join("browser.wav");
    let mp = d.path().join("mic.wav");
    write_wav(&bp, &browser).unwrap();
    write_wav(&mp, &mic).unwrap();
    let r = h.call("_feed_file", json!({"path": bp.to_string_lossy(), "track": "browser", "realtime": false}), Duration::from_secs(30)).await.expect("feed browser");
    assert!(r["chunks"].as_i64().unwrap() > 50);
    h.call("_feed_file", json!({"path": mp.to_string_lossy(), "track": "mic", "realtime": false}), Duration::from_secs(30)).await.expect("feed mic");

    let ok = wait_until(|| c.db.utterances(&m.id).unwrap().len() >= 5 && c.db.pending_count(&m.id).unwrap() == 0, 30).await;
    c.stop_transcription(&m.id).await.unwrap();
    let us = c.db.utterances(&m.id).unwrap();
    for u in &us {
        eprintln!("{:>6}ms {:<7} {} [{}]", u.start_ms, u.speaker.as_str(), u.text, u.engine);
    }
    assert!(ok, "5 utterances expected, got {}", us.len());
    let refs = [
        (Speaker::Browser, "では今週の進捗から順番にお願いします。"),
        (Speaker::Browser, "了解です。金額の確認は誰が見ますか。"),
        (Speaker::Browser, "リリース日は予定どおり来月の十五日で進めましょう。"),
        (Speaker::Me, "先週お話しした見積もりの件ですが、金曜までに先方へ送る予定です。"),
        (Speaker::Me, "私が一度見て、水曜に共有します。"),
    ];
    for (sp, text) in refs {
        let best = us.iter().filter(|u| u.speaker == sp).map(|u| cer(text, &u.text)).fold(f64::INFINITY, f64::min);
        assert!(best < 0.2, "{text}: best CER {best:.2}");
    }
    assert!(us.iter().all(|u| u.engine == "mac_analyzer"));
    assert!(mic_ready, "mic track and failure notice must match permission {}", permissions["mic"]);
    let txt = c.export_meeting(&m.id, "md").unwrap();
    assert!(txt.contains("ブラウザ音声") && txt.contains("自分"));
}

/// 音声の確認：許可の状態を読み、テスト中に流した声の音量が届き、直近のマイクの音が文字になる
#[tokio::test(flavor = "multi_thread")]
async fn audio_test_levels_and_transcription() {
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    let h = c.helper().expect("helper attached");
    if !h.analyzer_available() {
        eprintln!("skip: SpeechAnalyzer unavailable (macOS < 26)");
        return;
    }
    let p = c.permissions().await;
    assert!(p.get("mic").and_then(|v| v.as_str()).is_some(), "{p}");
    assert_eq!(p["systemAudio"], "test");
    // テスト中は文字にできない（まだ始めていない）
    assert!(c.audio_test_transcribe().await.is_err());
    c.start_audio_test().await.unwrap();
    // 本物の機器の代わりに、試験用の声をマイクとして流す
    let wav = d.path().join("s01.wav");
    write_wav(&wav, &s("s01")).unwrap();
    h.call("_feed_file", json!({"path": wav.to_string_lossy(), "track": "mic", "realtime": false}), Duration::from_secs(30)).await.expect("feed mic");
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!sink.named("audio_test").is_empty(), "levels were not emitted");
    let r = c.audio_test_transcribe().await.expect("transcribe");
    let text = r["text"].as_str().unwrap();
    eprintln!("test transcription: {text}");
    assert!(cer("では今週の進捗から順番にお願いします。", text) < 0.3, "{text}");
    let heard = c.stop_audio_test().await;
    assert!(heard["mic"].as_f64().unwrap() > 0.05, "{heard}");
    // 止めたあとは文字にできない
    assert!(c.audio_test_transcribe().await.is_err());
}

/// 補助プロセスが終わったら、コアが起動し直してつなぎ直す
#[tokio::test(flavor = "multi_thread")]
async fn helper_is_restarted_after_exit() {
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    let h1 = c.helper().expect("helper attached");
    let _ = h1.call("shutdown", json!({}), Duration::from_secs(5)).await;
    assert!(wait_until(|| c.helper().is_none(), 5).await, "helper not detached after exit");
    assert!(wait_until(|| c.helper().map(|h| !Arc::ptr_eq(&h, &h1)).unwrap_or(false), 15).await, "helper not restarted");
    let h2 = c.helper().unwrap();
    let r = h2.call("hello", json!({}), Duration::from_secs(5)).await;
    assert!(r.is_ok(), "{r:?}");
}

/// 選んだブラウザ（Chrome）が鳴らず、Edge が鳴っていたら、録音を続けたまま Edge に切り替え、お知らせを出す。「戻す」で元に戻る。
/// 切り替えるのはこの録音の対象だけで、保存した設定は変えない（17.71）。
/// 見えない Edge（--headless）で無音のファイルを流して試す。Edge がない、または Chrome が鳴っている環境では飛ばす。
#[tokio::test(flavor = "multi_thread")]
async fn switches_to_the_browser_that_is_playing() {
    const EDGE: &str = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    if !Path::new(HELPER).exists() || !Path::new(EDGE).exists() {
        eprintln!("skip: helper or Edge missing");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let wav: Vec<i16> = vec![0; 16_000 * 60];
    write_wav(&d.path().join("silent.wav"), &wav).unwrap();
    std::fs::write(d.path().join("play.html"), r#"<audio src="silent.wav" autoplay loop></audio>"#).unwrap();
    let mut edge = std::process::Command::new(EDGE)
        .args(["--headless=new", "--autoplay-policy=no-user-gesture-required", "--no-first-run"])
        .arg(format!("--user-data-dir={}", d.path().join("prof").display()))
        .arg(format!("file://{}", d.path().join("play.html").display()))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    let mut st = c.get_settings();
    st.browser = "Google Chrome".into();
    c.save_settings(st).unwrap();
    let m = c.create_meeting(Some("ブラウザ切り替え試験"), None).unwrap();
    c.start_transcription(&m.id, Some(EngineId::Mac)).await.unwrap();
    let switched = wait_until(|| c.list_notices().iter().any(|n| n.kind == "browser_switched"), 30).await;
    if !switched {
        let _ = c.stop_transcription(&m.id).await;
        let _ = edge.kill();
        eprintln!("skip: no switch (Chrome may be playing in this session)");
        return;
    }
    let n = c.list_notices().into_iter().find(|n| n.kind == "browser_switched").unwrap();
    assert!(n.title.contains("Microsoft Edge"), "{}", n.title);
    assert!(n.actions.iter().any(|a| a.id == "undo_browser_switch" && a.label.contains("Google Chrome")), "{:?}", n.actions);
    assert_eq!(c.current_audio_target().as_deref(), Some("Microsoft Edge"));
    assert_eq!(c.get_settings().browser, "Google Chrome", "saved setting is kept");
    // 録音は続いている
    assert_eq!(c.active_meeting().as_deref(), Some(m.id.as_str()));
    // 戻す：この録音の対象が Chrome に戻り、もう切り替えない
    c.notice_action(&n.id, "undo_browser_switch").await.unwrap();
    assert_eq!(c.current_audio_target().as_deref(), Some("Google Chrome"));
    tokio::time::sleep(Duration::from_secs(16)).await;
    assert!(!c.list_notices().iter().any(|n| n.kind == "browser_switched"), "switched again after undo");
    c.stop_transcription(&m.id).await.unwrap();
    let _ = edge.kill();
}

/// 会議中に、取り込むブラウザを自分で選ぶ。その場で切り替わるが、保存した設定は変わらない（17.71）
#[tokio::test(flavor = "multi_thread")]
async fn choose_capture_browser_while_recording() {
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    // 録音していないときは、設定だけ変わる
    c.choose_capture_browser("Microsoft Edge").await.unwrap();
    assert_eq!(c.get_settings().browser, "Microsoft Edge");
    let m = c.create_meeting(Some("ブラウザを選ぶ試験"), None).unwrap();
    c.start_transcription(&m.id, Some(EngineId::Mac)).await.unwrap();
    assert_eq!(c.current_audio_target().as_deref(), Some("Microsoft Edge"));
    c.choose_capture_browser("Google Chrome").await.unwrap();
    assert_eq!(c.current_audio_target().as_deref(), Some("Google Chrome"));
    assert_eq!(c.get_settings().browser, "Microsoft Edge", "saved setting is kept");
    assert_eq!(c.active_meeting().as_deref(), Some(m.id.as_str()), "recording continues");
    assert!(c.choose_capture_browser("  ").await.is_err());
    c.stop_transcription(&m.id).await.unwrap();
    assert_eq!(c.current_audio_target(), None, "the choice was only for that recording");
}

/// 会議の見張り（17.13）：本物のヘルパーが、マイクを使うアプリ（bundle ID が Zoom の試験用アプリ）を見つけ、
/// コアが右上の知らせを出し、アプリがマイクを離したら下げる。
/// MYREC_FAKE_MIC_APP に、マイクを指定秒数使う実行ファイル（Contents/Info.plist の CFBundleIdentifier が us.zoom.xos の .app の中）を渡す
#[tokio::test(flavor = "multi_thread")]
async fn real_helper_detects_meeting_app() {
    let Ok(fake) = std::env::var("MYREC_FAKE_MIC_APP") else {
        eprintln!("skip: MYREC_FAKE_MIC_APP not set");
        return;
    };
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    assert!(c.get_settings().detect_enabled);
    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut child = std::process::Command::new(&fake).arg("9").spawn().unwrap();
    let shown = wait_until(|| sink.named("call_prompt").iter().any(|v| v["type"] == "start"), 15).await;
    assert!(shown, "no prompt: {:?}", sink.named("call_prompt"));
    let p = sink.named("call_prompt").into_iter().find(|v| v["type"] == "start").unwrap();
    assert_eq!(p["app"], "Zoom");
    assert_eq!(p["title"], "会議が始まったようです");
    assert_eq!(c.call_prompt_state()["id"], p["id"]);
    // アプリがマイクを離したら、知らせを下げる
    let _ = child.wait();
    let closed = wait_until(|| sink.named("call_prompt").last().is_some_and(|v| v.is_null()), 10).await;
    assert!(closed, "prompt not closed: {:?}", sink.named("call_prompt"));
    assert!(c.call_prompt_state().is_null());
    c.shutdown().await;
}

/// 会議の見張り（17.13）：「記録する」で会議を作り、相手の音をそのアプリ（ここでは Zoom の接頭辞）から取る
#[tokio::test(flavor = "multi_thread")]
async fn real_helper_detect_start_records_from_app() {
    let Ok(fake) = std::env::var("MYREC_FAKE_MIC_APP") else {
        eprintln!("skip: MYREC_FAKE_MIC_APP not set");
        return;
    };
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut child = std::process::Command::new(&fake).arg("12").spawn().unwrap();
    assert!(wait_until(|| sink.named("call_prompt").iter().any(|v| v["type"] == "start"), 15).await);
    let id = c.call_prompt_state()["id"].as_str().unwrap().to_string();
    let r = c.clone().call_prompt_action(&id, "start").await;
    eprintln!("start result: {r:?}");
    let ms = c.list_meetings(None).unwrap();
    assert_eq!(ms.len(), 1, "meeting created");
    if r.is_ok() {
        let mid = c.active_meeting().expect("recording");
        let det = c.meeting_detail(&mid).unwrap();
        let run = det.runs.last().unwrap();
        let browser = run.tracks.iter().find(|t| t.kind == TrackKind::Browser).unwrap();
        eprintln!("tracks: {:?}", run.tracks.iter().map(|t| (t.kind, t.state.clone(), t.device.clone())).collect::<Vec<_>>());
        // 相手の音は Zoom のプロセスから取る（設定のブラウザではない）
        if browser.state == "running" {
            assert!(browser.device.as_deref().unwrap_or("").starts_with("us.zoom"), "{:?}", browser.device);
        }
        // 記録中は新しい知らせを出さない。アプリがマイクを離して 30 秒で「終わったようです」
        let _ = child.wait();
        assert!(wait_until(|| sink.named("call_prompt").iter().any(|v| v["type"] == "end"), 45).await, "{:?}", sink.named("call_prompt"));
        let id = c.call_prompt_state()["id"].as_str().unwrap().to_string();
        c.clone().call_prompt_action(&id, "stop").await.unwrap();
        assert!(c.active_meeting().is_none());
    } else {
        let _ = child.wait();
        assert_eq!(c.call_prompt_state()["type"], "error");
    }
    c.shutdown().await;
}

/// 17.33 ボットを呼んだ会議は、ボットの録音から字幕を作る：ライブの文字起こしは最初の発言だけ（途中で止まった）。
/// ボットの録音には最初の発言・50 秒の無音・2 つの発言 → 会議を終えると、3 つとも録音から字幕になり、ライブの字幕は重なった発言ができたところで「bot」で隠れる
#[tokio::test(flavor = "multi_thread")]
async fn transcribes_the_whole_bot_recording() {
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    let h = c.helper().expect("helper attached");
    if !h.analyzer_available() {
        eprintln!("skip: SpeechAnalyzer unavailable (macOS < 26)");
        return;
    }
    let m = c.create_meeting(Some("ボットの録音から字幕"), None).unwrap();
    c.start_transcription(&m.id, Some(EngineId::Mac)).await.unwrap();
    let first = [s("s01"), sil(1500)].concat();
    let fp = d.path().join("first.wav");
    write_wav(&fp, &first).unwrap();
    h.call("_feed_file", json!({"path": fp.to_string_lossy(), "track": "browser", "realtime": false}), Duration::from_secs(30)).await.expect("feed");
    assert!(wait_until(|| c.db.utterances(&m.id).unwrap().len() >= 1 && c.db.pending_count(&m.id).unwrap() == 0, 30).await, "live caption");
    let live: Vec<String> = c.db.utterances(&m.id).unwrap().iter().map(|u| u.id.clone()).collect();

    let bot_audio = [s("s01"), sil(1500), sil(50_000), s("s03"), sil(1500), s("s06"), sil(1500)].concat();
    let bp = c.meeting_dir(&m.id).join("bot-test.wav");
    std::fs::create_dir_all(bp.parent().unwrap()).unwrap();
    write_wav(&bp, &bot_audio).unwrap();
    let mut b = BotSession::none();
    b.state = BotState::Done;
    b.bot_id = Some("bot-test".into());
    b.recording_offset_ms = Some(0);
    b.audio_path = Some(bp.to_string_lossy().into());
    c.db.save_bot(&m.id, &b).unwrap();

    c.end_meeting(&m.id).await.unwrap();
    let visible = || c.db.utterances(&m.id).unwrap().into_iter().filter(|u| !u.hidden).collect::<Vec<_>>();
    let ok = wait_until(|| visible().len() >= 3 && c.db.pending_count(&m.id).unwrap() == 0, 90).await;
    for u in c.db.utterances(&m.id).unwrap() {
        eprintln!("{:>6}ms {:<7} hidden={} {} [{}]", u.start_ms, u.speaker.as_str(), u.hidden, u.text, u.engine);
    }
    assert!(ok, "3 captions from the bot recording expected, got {}", visible().len());
    let vis = visible();
    assert!(vis.iter().all(|u| !live.contains(&u.id)), "live captions are replaced");
    for (text, after_ms) in [("では今週の進捗から順番にお願いします。", 0), ("了解です。金額の確認は誰が見ますか。", 45_000), ("リリース日は予定どおり来月の十五日で進めましょう。", 45_000)] {
        let best = vis.iter().filter(|u| u.start_ms >= after_ms).map(|u| cer(text, &u.text)).fold(f64::INFINITY, f64::min);
        assert!(best < 0.2, "{text}: best CER {best:.2}");
    }
    let (extra, _) = c.db.meeting_extra(&m.id).unwrap();
    assert!(extra.unwrap()["botTranscript"]["segments"].as_i64().unwrap() >= 3);
    assert!(c.list_notices().iter().any(|n| n.kind == "bot_transcript"));
    // 自動では二度しない
    assert_eq!(c.transcribe_from_bot_for_test(&m.id, false).await.unwrap(), 0);
    // 作り直しても二重にならず、ライブの字幕は隠れたまま
    let before = vis.len();
    c.retranscribe_from_bot(&m.id).await.unwrap();
    assert!(wait_until(|| c.db.pending_count(&m.id).unwrap() == 0 && visible().len() >= before, 90).await);
    let again = visible();
    assert_eq!(again.len(), before, "no duplicates after re-transcribing");
    assert!(again.iter().all(|u| !live.contains(&u.id) && !vis.iter().any(|v| v.id == u.id)), "new bot captions replace the old ones");
}

/// 17.90 録音のファイル（m4a）の取り込み：受け取り → 本物の復号 → 区切り → 文字起こし
#[tokio::test(flavor = "multi_thread")]
async fn imports_an_audio_file() {
    use base64::Engine as _;
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("secrets")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(RecordingSink::default()),
    )
    .await
    .unwrap();
    let (wav, m4a) = (d.path().join("in.wav"), d.path().join("in.m4a"));
    write_wav(&wav, &[s("s01"), sil(1500), s("s03"), sil(1500)].concat()).unwrap();
    assert!(std::process::Command::new("afconvert").args(["-f", "m4af", "-d", "aac"]).arg(&wav).arg(&m4a).status().unwrap().success());
    let bytes = std::fs::read(&m4a).unwrap();
    let mut at = 0;
    for part in bytes.chunks(30_000) {
        c.import_audio_chunk("up1", at, &base64::engine::general_purpose::STANDARD.encode(part)).unwrap();
        at += part.len() as u64;
    }
    let id = c.import_audio("up1", "m4a", "ボイスメモ", "2026-11-20T05:00:00Z").await.unwrap();
    let m = c.get_meeting(&id).unwrap();
    assert_eq!(m.meeting.status, MeetingStatus::Ended);
    assert!(m.bot.audio_path.as_deref().is_some_and(|p| Path::new(p).exists()));
    let extra = m.extra.unwrap();
    assert!(extra["botTranscript"]["segments"].as_i64().unwrap() >= 2, "{extra}");
    assert!(extra["botTranscript"]["durationMs"].as_i64().unwrap() > 5_000, "{extra}");
    assert_ne!(m.meeting.ended_at.as_deref(), Some("2026-11-20T05:00:00.000Z"));
    // 壊れたファイルは、会議を残さない
    c.import_audio_chunk("up2", 0, "AAAA").unwrap();
    assert!(c.import_audio("up2", "m4a", "壊れた", "2026-11-20T05:00:00Z").await.is_err());
    assert_eq!(c.list_meetings(None).unwrap().len(), 1);
    if wait_until(|| c.db.pending_count(&id).unwrap() == 0, 90).await {
        for u in c.db.utterances(&id).unwrap() {
            eprintln!("import: {}ms {}", u.start_ms, u.text);
        }
    }
}

/// 17.34 ボットの録音が無音（文字にならない）なら、ライブの字幕は隠さない。作り直しても同じ
#[tokio::test(flavor = "multi_thread")]
async fn keeps_live_captions_when_bot_recording_is_silent() {
    if !Path::new(HELPER).exists() {
        eprintln!("skip: helper not built");
        return;
    }
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: Some(PathBuf::from(HELPER)), secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    let h = c.helper().expect("helper attached");
    if !h.analyzer_available() {
        eprintln!("skip: SpeechAnalyzer unavailable (macOS < 26)");
        return;
    }
    let m = c.create_meeting(Some("無音のボット録音"), None).unwrap();
    c.start_transcription(&m.id, Some(EngineId::Mac)).await.unwrap();
    let first = [s("s01"), sil(1500)].concat();
    let fp = d.path().join("first.wav");
    write_wav(&fp, &first).unwrap();
    h.call("_feed_file", json!({"path": fp.to_string_lossy(), "track": "browser", "realtime": false}), Duration::from_secs(30)).await.expect("feed");
    assert!(wait_until(|| c.db.utterances(&m.id).unwrap().len() >= 1 && c.db.pending_count(&m.id).unwrap() == 0, 30).await, "live caption");
    let live = c.db.utterances(&m.id).unwrap().len();

    let bp = c.meeting_dir(&m.id).join("bot-silent.wav");
    std::fs::create_dir_all(bp.parent().unwrap()).unwrap();
    write_wav(&bp, &sil(60_000)).unwrap();
    let mut b = BotSession::none();
    b.state = BotState::Done;
    b.bot_id = Some("bot-silent".into());
    b.recording_offset_ms = Some(0);
    b.audio_path = Some(bp.to_string_lossy().into());
    c.db.save_bot(&m.id, &b).unwrap();

    c.end_meeting(&m.id).await.unwrap();
    let visible = || c.db.utterances(&m.id).unwrap().into_iter().filter(|u| !u.hidden).count();
    assert!(wait_until(|| c.db.meeting_extra(&m.id).ok().and_then(|(e, _)| e).is_some_and(|e| e.get("botTranscript").is_some()), 60).await, "bot transcript ran");
    assert!(wait_until(|| c.db.pending_count(&m.id).unwrap() == 0, 60).await);
    assert_eq!(visible(), live, "live captions stay when the bot recording has no speech");
    c.retranscribe_from_bot(&m.id).await.unwrap();
    assert!(wait_until(|| c.db.pending_count(&m.id).unwrap() == 0, 60).await);
    assert_eq!(visible(), live, "and after re-transcribing");
}
