//! 結合試験：コア ⇄ ボット用サーバー（RECALL_MODE=mock の本物のサーバーを起動する）
use myrec_core::events::RecordingSink;
use myrec_core::model::*;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

const SERVER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../server");

struct Server(std::process::Child);
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

fn start_server(dir: &Path) -> (Server, String, String) {
    let db = dir.join("server.sqlite");
    let out = Command::new("node")
        .args(["--disable-warning=ExperimentalWarning", "scripts/issue-token.ts", "core-e2e"])
        .current_dir(SERVER)
        .env("DATABASE_PATH", &db)
        .output()
        .expect("issue token");
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let token = text.split_whitespace().find(|w| w.len() >= 32 && w.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')).unwrap_or_else(|| panic!("token not found in: {text}")).to_string();
    let port = free_port();
    let child = Command::new("node")
        .args(["--disable-warning=ExperimentalWarning", "src/main.ts"])
        .current_dir(SERVER)
        .env("DATABASE_PATH", &db)
        .env("FILES_DIR", std::path::Path::new(&db).parent().unwrap().join("files"))
        .env("PORT", port.to_string())
        .env("RECALL_MODE", "mock")
        .env("MOCK_STEP_MS", "300")
        .env("MOCK_AUTO_END_SEC", "0")
        .env("OPENAI_MOCK", "1")
        .env("PUBLIC_BASE_URL", format!("http://127.0.0.1:{port}"))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start server");
    let url = format!("http://127.0.0.1:{port}");
    for _ in 0..100 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    (Server(child), url, token)
}

async fn wait_until<F: Fn() -> bool>(f: F, secs: u64) -> bool {
    for _ in 0..secs * 20 {
        if f() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread")]
async fn bot_lifecycle_against_mock_server() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: None, secrets: Secrets::files(d.path().join("secrets")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    // 未設定なら分かる言葉で断る
    let m = c.create_meeting(Some("ボット試験"), None).unwrap();
    let e = c.call_bot(&m.id, "https://meet.google.com/abc-defg-hij").await.unwrap_err();
    assert!(e.to_string().contains("サーバーが設定されていません"), "{e}");
    assert_eq!(c.test_server().await["ok"], false);
    // 設定
    let mut st = c.get_settings();
    st.server_url = url.clone();
    c.save_settings(st).unwrap();
    c.set_server_token(Some(&token)).unwrap();
    assert!(c.get_settings().server_token_set);
    // URL の形を確かめる
    assert!(c.call_bot(&m.id, "meet.google.com/x").await.is_err());

    // 接続の確認
    let t = c.test_server().await;
    assert_eq!(t["ok"], true, "{t}");
    // 利用量（まだ0分）
    let u = c.get_usage().await.expect("usage");
    assert_eq!(u.month.len(), 7);
    assert_eq!(u.bot_minutes, 0.0);
    let b = c.call_bot(&m.id, "https://meet.google.com/abc-defg-hij").await.unwrap();
    assert_eq!(b.state, BotState::Preparing);
    assert!(wait_until(|| c.db.bot(&m.id).unwrap().state == BotState::Recording, 10).await, "reached recording: {:?}", c.db.bot(&m.id).unwrap());
    let rec = c.db.bot(&m.id).unwrap();
    assert!(rec.recording_started_at.is_some());
    let off = rec.recording_offset_ms.unwrap();
    assert!((0..10_000).contains(&off), "offset {off}");
    // 2体目は呼べない
    assert!(c.call_bot(&m.id, "https://meet.google.com/abc-defg-hij").await.is_err());
    // 状態の流れ：入室待ち → 入室済み → 録音中 を画面に知らせた
    let states: Vec<String> = sink.named("bot_state").iter().map(|v| v["bot"]["state"].as_str().unwrap().to_string()).collect();
    for s in ["waiting", "joined", "recording"] {
        assert!(states.iter().any(|x| x == s), "{s} in {states:?}");
    }
    // 会議を終了 → ボット退出 → 取り込み → 録音が手元に保存される
    c.end_meeting(&m.id).await.unwrap();
    assert!(wait_until(|| c.db.bot(&m.id).unwrap().audio_path.is_some(), 15).await, "audio downloaded: {:?}", c.db.bot(&m.id).unwrap());
    let b = c.db.bot(&m.id).unwrap();
    assert_eq!(b.state, BotState::Done);
    let p = b.audio_path.unwrap();
    assert!(std::fs::metadata(&p).unwrap().len() > 1000, "{p}");
    assert!(c.list_meetings(None).unwrap()[0].has_recording);
    assert_eq!(c.db.meeting(&m.id).unwrap().unwrap().meeting.status, MeetingStatus::Ended);
    // 録画はサーバーの置き場に移り、会議に付く（ブラウザ版・同期先からも見える）
    assert!(
        wait_until(|| c.db.meeting_extra(&m.id).unwrap().0.and_then(|x| x.get("video").cloned()).is_some(), 10).await,
        "video attached: {:?}",
        c.db.meeting_extra(&m.id).unwrap().0
    );
    let v = c.db.meeting_extra(&m.id).unwrap().0.unwrap()["video"].clone();
    assert_eq!(v["status"], "ready");
    assert!(v["file"].as_str().unwrap().ends_with(".mp4"), "{v}");
    // 取り込みの通知は消える
    assert!(wait_until(|| !c.list_notices().iter().any(|n| n.kind == "ingesting"), 5).await);

    // 入室拒否：失敗と通知
    let m2 = c.create_meeting(Some("拒否"), None).unwrap();
    c.call_bot(&m2.id, "https://meet.google.com/mock-denied").await.unwrap();
    assert!(wait_until(|| c.db.bot(&m2.id).unwrap().state == BotState::Failed, 10).await);
    assert!(c.db.bot(&m2.id).unwrap().error.is_some());
    assert!(c.list_notices().iter().any(|n| n.kind == "bot_failed" && n.meeting_id.as_deref() == Some(m2.id.as_str())));
}

async fn core_at(dir: &Path, url: &str, token: &str) -> (Arc<Core>, RecordingSink) {
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: dir.join("app"), helper_exe: None, secrets: Secrets::files(dir.join("secrets")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    let mut st = c.get_settings();
    st.server_url = url.to_string();
    c.save_settings(st).unwrap();
    c.set_server_token(Some(token)).unwrap();
    (c, sink)
}

#[tokio::test(flavor = "multi_thread")]
async fn summary_and_vocabulary_against_mock_server() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (c, _sink) = core_at(&d.path().join("a"), &url, &token).await;

    // 単語登録：整えて保存し、サーバーにも置く
    let saved = c.set_vocabulary(&[" myrec ".into(), "myrec".into(), "".into(), "ミライ工房".into()]);
    assert_eq!(saved, vec!["myrec".to_string(), "ミライ工房".to_string()]);
    assert!(!c.get_settings().vocabulary_updated_at.is_empty());
    // 設定画面の保存（古い一覧を持っている）では、単語登録は変わらない
    let mut st = c.get_settings();
    st.vocabulary = vec![];
    assert_eq!(c.save_settings(st).unwrap().vocabulary.len(), 2);

    // 別の Mac（同じユーザー）に、サーバーの単語登録が届く
    let (c2, _s2) = core_at(&d.path().join("b"), &url, &token).await;
    let mut got = false;
    for _ in 0..50 {
        c2.pull_vocabulary().await;
        if c2.get_settings().vocabulary.len() == 2 {
            got = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(got, "{:?}", c2.get_settings().vocabulary);

    // 字幕がなければ断る
    let m = c.create_meeting(Some("要約の試験"), None).unwrap();
    let e = c.summarize_meeting(&m.id).await.unwrap_err();
    assert!(e.to_string().contains("字幕がない"), "{e}");

    // 字幕と印を入れて、要約を作る
    for (i, (who, text)) in [("me", "来週の金曜までに見積もりを出します。"), ("browser", "価格は標準プランで決めましょう。")].iter().enumerate() {
        let u = Utterance {
            id: format!("U{i}"), meeting_id: m.id.clone(), speaker: Speaker::parse(who), start_ms: 1000 + i as i64 * 8000, end_ms: 4000 + i as i64 * 8000,
            text: text.to_string(), engine: "mac".into(), finalized_at: "2026-11-29T00:00:00.000Z".into(), revision: 0, hidden: false,
        };
        c.db.upsert_utterance(&u, None).unwrap();
    }
    c.set_meeting_extra(&m.id, "highlights", serde_json::json!([{"ms": 9000, "text": "標準プラン"}])).unwrap();
    let s = c.summarize_meeting(&m.id).await.unwrap();
    assert_eq!(s["v"], 1);
    assert_eq!(s["decisions"][0]["ms"], 1000);
    assert_eq!(s["issues"][0]["ms"], 9000);
    assert!(s["overview"].as_str().unwrap().contains("用語集 2 語"), "{s}");
    let extra = c.get_meeting(&m.id).unwrap().extra.unwrap();
    assert!(extra["summary"].as_str().unwrap().contains("【決まったこと】"));
    assert_eq!(extra["summaryData"]["model"], "mock");
    // 印とメモは残っている
    assert_eq!(extra["highlights"][0]["ms"], 9000);
}

#[tokio::test(flavor = "multi_thread")]
async fn ai_title_against_mock_server() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (c, _sink) = core_at(&d.path().join("a"), &url, &token).await;
    let m = c.create_meeting(None, None).unwrap();
    // 字幕が短いうちは付けない（終えたときは黙って、ボタンなら理由を返す）
    assert_eq!(c.name_meeting(&m.id, false).await.unwrap(), None);
    assert!(c.name_meeting(&m.id, true).await.unwrap_err().to_string().contains("短い"));
    for i in 0..6 {
        let u = Utterance {
            id: format!("T{i}"), meeting_id: m.id.clone(), speaker: Speaker::parse(if i % 2 == 0 { "me" } else { "browser" }), start_ms: i * 5000, end_ms: i * 5000 + 4000,
            text: "在庫管理システムの導入について、見積もりと導入時期をご相談したいと思います。".into(), engine: "mac".into(), finalized_at: "2026-11-30T00:00:00.000Z".into(), revision: 0, hidden: false,
        };
        c.db.upsert_utterance(&u, None).unwrap();
    }
    c.set_meeting_extra(&m.id, "participants", serde_json::json!([{"name": "ABC商事", "email": null}])).unwrap();
    let t = c.name_meeting(&m.id, false).await.unwrap().unwrap();
    assert!(t.starts_with("ABC商事｜"), "{t}");
    let got = c.get_meeting(&m.id).unwrap();
    assert_eq!(got.meeting.title, t);
    assert_eq!(got.extra.unwrap()["titleSource"], "ai");
    // 自分で付けた名前は、終えたときの名前付けでは変えない。ボタンなら付け直す
    c.rename_meeting(&m.id, "自分で付けた名前").unwrap();
    assert_eq!(c.name_meeting(&m.id, false).await.unwrap(), None);
    assert_eq!(c.get_meeting(&m.id).unwrap().meeting.title, "自分で付けた名前");
    assert!(c.name_meeting(&m.id, true).await.unwrap().is_some());
    assert_eq!(c.get_meeting(&m.id).unwrap().extra.unwrap()["titleSource"], "ai");
}

#[tokio::test(flavor = "multi_thread")]
async fn ask_claude_against_mock_server() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (c, _sink) = core_at(&d.path().join("a"), &url, &token).await;
    let m = c.create_meeting(None, None).unwrap();
    assert!(c.ask_meeting(&m.id, "  ", false).await.unwrap_err().to_string().contains("質問"));
    let u = Utterance {
        id: "Q1".into(), meeting_id: m.id.clone(), speaker: Speaker::parse("browser"), start_ms: 65_000, end_ms: 68_000,
        text: "見積もりは来週お送りします。".into(), engine: "mac".into(), finalized_at: "2026-11-30T00:00:00.000Z".into(), revision: 0, hidden: false,
    };
    c.db.upsert_utterance(&u, None).unwrap();
    let a = c.ask_meeting(&m.id, "見積もりはいつ？", false).await.unwrap();
    assert_eq!(a["q"], "見積もりはいつ？");
    assert!(a["a"].as_str().unwrap().contains("見積もりは来週"), "{a}");
    c.ask_meeting(&m.id, "ほかには？", false).await.unwrap();
    let qa = c.get_meeting(&m.id).unwrap().extra.unwrap()["qa"].as_array().unwrap().clone();
    assert_eq!(qa.len(), 2);
    assert_eq!(qa[1]["q"], "ほかには？");
    // 17.88 メモの下書きは、質問の記録に残さない
    let memo = c.ask_meeting(&m.id, "まとめる", true).await.unwrap();
    assert!(memo["a"].as_str().unwrap().contains("- [ ] まとめる"), "{memo}");
    assert_eq!(c.get_meeting(&m.id).unwrap().extra.unwrap()["qa"].as_array().unwrap().len(), 2);
    // 17.85 利用者が触った「次にやること」は、要約を作り直しても残る
    let todos = serde_json::json!([{"text": "自分で足した宿題", "owner": null, "due": null, "ms": null, "done": true, "touched": true}]);
    c.set_meeting_extra(&m.id, "summaryData", serde_json::json!({"v": 1, "overview": "", "decisions": [], "issues": [], "todos": todos, "manual": true})).unwrap();
    let listed = |id: &str| c.list_meetings(None).unwrap().into_iter().find(|x| x.id == id).unwrap();
    assert!(!listed(&m.id).has_summary);
    let s = c.summarize_meeting(&m.id).await.unwrap();
    assert_eq!(s["todos"][0]["text"], "自分で足した宿題");
    assert_eq!(s["todos"][0]["done"], true);
    assert!(listed(&m.id).has_summary);
    assert!(c.set_meeting_extra(&m.id, "video", serde_json::json!({})).is_err());
}

/// 17.90 取り込み：終わった会議になり、検索・同期の対象になる。だめなものは会議を残さない
#[tokio::test(flavor = "multi_thread")]
async fn imports_transcripts_and_leaves_nothing_on_failure() {
    use serde_json::json;
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (c, _sink) = core_at(&d.path().join("a"), &url, &token).await;
    let lines = [
        json!({"startMs": 0, "endMs": 1500, "text": "始めます。", "me": true, "speaker": "自分"}),
        json!({"startMs": 60_000, "endMs": 61_000, "text": "見積もりを送ります。", "speaker": "山田"}),
        json!({"startMs": 70_000, "endMs": 1, "text": "  "}),
    ];
    let id = c.import_transcript("前の打ち合わせ", "2026-11-20T05:00:00.000Z", &lines).unwrap();
    let m = c.get_meeting(&id).unwrap();
    assert_eq!((m.meeting.title.as_str(), m.meeting.started_at.as_str()), ("前の打ち合わせ", "2026-11-20T05:00:00.000Z"));
    assert_eq!(m.meeting.ended_at.as_deref(), Some("2026-11-20T05:01:01.000Z"));
    assert_eq!(m.meeting.status, MeetingStatus::Ended);
    assert_eq!(m.utterances.len(), 2);
    assert_eq!(m.speaker_names.values().collect::<Vec<_>>(), ["山田"]);
    assert_eq!(c.list_meetings(Some("見積もり")).unwrap().len(), 1);
    assert!(c.import_transcript("x", "いつか", &lines).is_err());
    assert!(c.import_transcript("x", "2026-11-20T05:00:00Z", &[]).is_err());

    // 録音：続きの位置が合わないもの・名前の怪しいものは受け取らない。文字にできなければ会議を残さない（ここでは音声ヘルパーがない）
    c.import_audio_chunk("abc1", 0, "AAAA").unwrap();
    c.import_audio_chunk("abc1", 3, "AAAA").unwrap();
    assert!(c.import_audio_chunk("abc1", 3, "AAAA").is_err());
    assert!(c.import_audio_chunk("../x", 0, "AAAA").is_err());
    assert!(c.import_audio("abc1", "m4a", "録音", "2026-11-20T05:00:00Z").await.is_err());
    assert!(c.import_audio("abc1", "../m", "録音", "2026-11-20T05:00:00Z").await.is_err());
    assert_eq!(c.list_meetings(None).unwrap().len(), 1);
}

/// 17.91 送ったキャプチャを消すと、クラウドの画像もなくなる
#[tokio::test(flavor = "multi_thread")]
async fn deletes_uploaded_capture_from_cloud() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (c, _sink) = core_at(&d.path().join("a"), &url, &token).await;
    let m = c.create_meeting(Some("画像"), None).unwrap();
    let item = c.add_capture_image(&m.id, "iVBORw0KGgoAAAAA", None, None).await.unwrap();
    let caps = || c.get_meeting(&m.id).unwrap().extra.unwrap()["captures"].as_array().unwrap().clone();
    assert!(wait_until(|| caps()[0]["uploaded"] == true, 10).await);
    let stored = d.path().join("files/meetings").join(&m.id).join(item["file"].as_str().unwrap());
    assert!(stored.exists(), "{stored:?}");
    c.delete_capture(&m.id, item["id"].as_str().unwrap()).await.unwrap();
    assert!(!stored.exists());
    assert!(caps().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn names_meetings_left_with_the_default_title() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (c, _sink) = core_at(&d.path().join("a"), &url, &token).await;
    let m = c.create_meeting(None, None).unwrap();
    let kept = c.create_meeting(Some("週次定例"), None).unwrap();
    for (mid, k) in [(&m.id, "A"), (&kept.id, "B")] {
        for i in 0..6 {
            let u = Utterance {
                id: format!("{k}{i}"), meeting_id: mid.clone(), speaker: Speaker::parse("browser"), start_ms: i * 5000, end_ms: i * 5000 + 4000,
                text: "在庫管理システムの導入について、見積もりと導入時期をご相談したいと思います。".into(), engine: "mac".into(), finalized_at: "2026-11-30T00:00:00.000Z".into(), revision: 0, hidden: false,
            };
            c.db.upsert_utterance(&u, None).unwrap();
        }
        c.db.set_meeting_status(mid, MeetingStatus::Ended, Some("2026-11-30T05:00:00.000Z")).unwrap();
    }
    assert!(m.title.ends_with(" の会議"), "{}", m.title);
    c.name_unnamed_meetings().await;
    let got = c.get_meeting(&m.id).unwrap();
    assert!(got.meeting.title.contains("（模擬）"), "{}", got.meeting.title);
    assert_eq!(got.extra.unwrap()["titleSource"], "ai");
    // 予定の題名など、既定でない名前は変えない
    assert_eq!(c.get_meeting(&kept.id).unwrap().meeting.title, "週次定例");
}

#[tokio::test(flavor = "multi_thread")]
async fn title_failure_is_shown_as_a_notice() {
    let d = tempfile::tempdir().unwrap();
    // つながらないサーバー
    let (c, _sink) = core_at(&d.path().join("a"), "http://127.0.0.1:9", "x".repeat(40).as_str()).await;
    let m = c.create_meeting(None, None).unwrap();
    for i in 0..6 {
        let u = Utterance {
            id: format!("F{i}"), meeting_id: m.id.clone(), speaker: Speaker::parse("browser"), start_ms: i * 5000, end_ms: i * 5000 + 4000,
            text: "在庫管理システムの導入について、見積もりと導入時期をご相談したいと思います。".into(), engine: "mac".into(), finalized_at: "2026-11-30T00:00:00.000Z".into(), revision: 0, hidden: false,
        };
        c.db.upsert_utterance(&u, None).unwrap();
    }
    c.end_meeting(&m.id).await.unwrap();
    let mut shown = false;
    for _ in 0..100 {
        if c.list_notices().iter().any(|n| n.kind == "title_failed" && n.meeting_id.as_deref() == Some(m.id.as_str())) {
            shown = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(shown, "{:?}", c.list_notices());
    let n = c.list_notices().into_iter().find(|n| n.kind == "title_failed").unwrap();
    assert!(n.actions.iter().any(|a| a.id == "retry_title"));
}

#[tokio::test(flavor = "multi_thread")]
async fn issues_and_minutes_against_mock_server() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (c, _sink) = core_at(&d.path().join("a"), &url, &token).await;
    let m = c.create_meeting(None, None).unwrap();
    assert!(c.make_minutes(&m.id).await.unwrap_err().to_string().contains("字幕"));
    let add = |i: i64| {
        let u = Utterance {
            id: format!("I{i}"), meeting_id: m.id.clone(), speaker: Speaker::parse("browser"), start_ms: i * 5000, end_ms: i * 5000 + 4000,
            text: format!("設営の人数について{i}。"), engine: "mac".into(), finalized_at: "2026-11-30T00:00:00.000Z".into(), revision: 0, hidden: false,
        };
        c.db.upsert_utterance(&u, None).unwrap();
    };
    for i in 0..3 {
        add(i);
    }
    c.set_issue_mode(&m.id, true).unwrap();
    let a = c.update_issues(&m.id, false).await.unwrap().unwrap();
    assert_eq!(a["issues"].as_array().unwrap().len(), 1);
    assert_eq!(a["count"], 3);
    // 2 分たたず、20 件も増えていなければ更新しない
    add(3);
    assert!(c.update_issues(&m.id, false).await.unwrap().is_none());
    // 「今すぐ更新」は待たない。前回の一覧を土台に育てる
    let b = c.update_issues(&m.id, true).await.unwrap().unwrap();
    assert_eq!(b["issues"].as_array().unwrap().len(), 2);
    let ex = c.get_meeting(&m.id).unwrap().extra.unwrap();
    assert_eq!(ex["issueMode"], true);
    assert_eq!(ex["issues"]["issues"].as_array().unwrap().len(), 2);
    let mn = c.make_minutes(&m.id).await.unwrap();
    assert_eq!(mn["data"]["topics"].as_array().unwrap().len(), 2);
    assert!(c.get_meeting(&m.id).unwrap().extra.unwrap()["minutes"]["text"].as_str().unwrap().starts_with("# "));
}

/// 17.14：会議の中で単語を登録すると、サーバーの AI（模擬）が聞き間違いを探し、その言葉についてだけ字幕を直す。元に戻せる
#[tokio::test(flavor = "multi_thread")]
async fn term_fix_against_mock_server() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: None, secrets: Secrets::files(d.path().join("secrets")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    let mut st = c.get_settings();
    st.server_url = url.clone();
    c.save_settings(st).unwrap();
    c.set_server_token(Some(&token)).unwrap();
    let m = c.create_meeting(Some("聞き間違い"), None).unwrap();
    let mk = |id: &str, ms: i64, text: &str| Utterance {
        id: id.into(),
        meeting_id: m.id.clone(),
        speaker: Speaker::Browser,
        start_ms: ms,
        end_ms: ms + 1000,
        text: text.into(),
        engine: "mac".into(),
        finalized_at: format!("2026-12-02T00:00:{:02}Z", ms / 1000),
        revision: 0,
        hidden: false,
    };
    c.db.upsert_utterance(&mk("u1", 1000, "てあとるさんの件ですが"), None).unwrap();
    c.db.upsert_utterance(&mk("u2", 2000, "手当の話は別です"), None).unwrap();
    // 前から登録してある言葉（ミライ）への直しは、テアトルを登録したときには受け入れない
    c.db.upsert_utterance(&mk("u0", 500, "みらいの話"), None).unwrap();
    c.set_vocabulary(&["ミライ".to_string()]);
    let r = c.add_term_in_meeting(&m.id, "テアトル").await.unwrap();
    assert_eq!(r["added"], true);
    assert_eq!(r["fixed"], 1, "{r}");
    let utts: Vec<Utterance> = c.db.utterances(&m.id).unwrap().into_iter().filter(|u| u.id != "u0").collect();
    assert_eq!(c.db.utterance("u0").unwrap().unwrap().text, "みらいの話");
    assert_eq!(utts[0].text, "テアトルさんの件ですが");
    assert_eq!(utts[1].text, "手当の話は別です");
    assert!(c.get_settings().vocabulary.contains(&"テアトル".to_string()));
    assert_eq!(sink.named("terms_fixed").len(), 1);
    // 増えた字幕だけ見直す（前の字幕は直さない・二重に数えない）
    c.db.upsert_utterance(&mk("u3", 3000, "てあとるの資料"), None).unwrap();
    let r2 = c.fix_meeting_terms(&m.id, false, None).await.unwrap();
    assert_eq!(r2["fixed"], 2, "{r2}");
    // 元に戻す（その回だけ）
    let batch = r["batch"].as_str().unwrap().to_string();
    assert_eq!(c.undo_term_fixes(&m.id, Some(&batch)).unwrap(), 1);
    let utts: Vec<Utterance> = c.db.utterances(&m.id).unwrap().into_iter().filter(|u| u.id != "u0").collect();
    assert_eq!(utts[0].text, "てあとるさんの件ですが");
    assert_eq!(utts[2].text, "テアトルの資料");
}
