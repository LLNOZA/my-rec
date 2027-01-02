//! 結合試験：2台の Mac（コア A・B）が、ボット用サーバーを通して会議を同期する（CONTRACTS.md 7章）。
//! 既定では Node のサーバーを起動する。MYREC_TEST_SERVER_URL と MYREC_TEST_SERVER_TOKEN を渡すと、
//! そのサーバー（例：wrangler dev の Cloudflare 版）で試す。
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

struct Server(Option<std::process::Child>);
impl Drop for Server {
    fn drop(&mut self) {
        if let Some(c) = &mut self.0 {
            let _ = c.kill();
        }
    }
}

fn start_server(dir: &Path) -> (Server, String, String) {
    if let (Ok(u), Ok(t)) = (std::env::var("MYREC_TEST_SERVER_URL"), std::env::var("MYREC_TEST_SERVER_TOKEN")) {
        return (Server(None), u, t);
    }
    let db = dir.join("server.sqlite");
    let files = dir.join("server-files");
    let out = Command::new("node")
        .args(["--disable-warning=ExperimentalWarning", "scripts/issue-token.ts", "sync-e2e"])
        .current_dir(SERVER)
        .env("DATABASE_PATH", &db)
        .output()
        .expect("issue token");
    let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let child = Command::new("node")
        .args(["--disable-warning=ExperimentalWarning", "src/main.ts"])
        .current_dir(SERVER)
        .env("DATABASE_PATH", &db)
        .env("FILES_DIR", &files)
        .env("PORT", port.to_string())
        .env("RECALL_MODE", "mock")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("start server");
    for _ in 0..100 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    (Server(Some(child)), format!("http://127.0.0.1:{port}"), token)
}

async fn mac(dir: &Path, url: &str, token: &str) -> (Arc<Core>, RecordingSink) {
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: dir.join("app"), helper_exe: None, secrets: Secrets::files(dir.join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    c.set_server_token(Some(token)).unwrap();
    let mut s = c.get_settings();
    s.server_url = url.into();
    s.cloud_sync = true;
    s.cloud_sync_audio = true;
    c.save_settings(s).unwrap();
    (c, sink)
}

fn utt(id: &str, meeting: &str, sp: Speaker, a: i64, text: &str) -> Utterance {
    Utterance { id: id.into(), meeting_id: meeting.into(), speaker: sp, start_ms: a, end_ms: a + 1500, text: text.into(), engine: "mac".into(), finalized_at: "2026-11-28T05:00:00Z".into(), revision: 0, hidden: false }
}

async fn sync_ok(c: &Arc<Core>) {
    let st = c.sync_now().await;
    assert_eq!(st.state, "idle", "{st:?}");
    assert_eq!(st.pending, 0, "{st:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn two_macs_sync_meetings_edits_audio_and_deletes() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (a, _) = mac(&d.path().join("A"), &url, &token).await;
    let (b, sink_b) = mac(&d.path().join("B"), &url, &token).await;

    // ---- A で会議を記録して終える（発言・中断・音声つき）----
    let m = a.create_meeting(Some("週次定例"), Some("https://meet.google.com/abc-defg-hij")).unwrap();
    for (i, (sp, t)) in [(Speaker::Me, "始めます。"), (Speaker::Browser, "よろしくお願いします。"), (Speaker::Me, "議題は三つです。")].into_iter().enumerate() {
        a.db.upsert_utterance(&utt(&format!("{}-u{i}", m.id), &m.id, sp, (i as i64) * 5000, t), None).unwrap();
    }
    a.db.add_gap(&m.id, 20_000, 80_000).unwrap();
    a.db.insert_run("r1", &m.id, EngineId::Mac, 0).unwrap();
    let audio = a.meeting_dir(&m.id).join("mic-r1.m4a");
    std::fs::create_dir_all(audio.parent().unwrap()).unwrap();
    let bytes: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(&audio, &bytes).unwrap();
    a.db.insert_track("t1", "r1", TrackKind::Mic, None, Some(&audio.to_string_lossy())).unwrap();
    a.end_meeting(&m.id).await.unwrap();
    sync_ok(&a).await;
    // 音声を送ったので、文書にファイル名が入るまでもう一度
    sync_ok(&a).await;

    // ---- B に届く ----
    sync_ok(&b).await;
    let got = b.get_meeting(&m.id).unwrap();
    assert_eq!(got.meeting.title, "週次定例");
    assert_eq!(got.meeting.status, MeetingStatus::Ended);
    assert_eq!(got.utterances.iter().map(|u| u.text.as_str()).collect::<Vec<_>>(), vec!["始めます。", "よろしくお願いします。", "議題は三つです。"]);
    assert_eq!(got.gaps.len(), 1);
    assert!(!sink_b.named("meeting_changed").is_empty());
    // 検索もできる
    assert_eq!(b.list_meetings(Some("よろしく")).unwrap().len(), 1);
    // 話者名を直すと（6.7）、もう一方の Mac にも届き、書き出し・一覧・検索に使われる
    assert_eq!(a.rename_speaker(&m.id, "browser", None, "佐藤 花子").unwrap(), 1);
    assert_eq!(a.rename_speaker(&m.id, "me", None, "田中").unwrap(), 2);
    assert!(a.rename_speaker(&m.id, "nobody", None, "x").is_err());
    sync_ok(&a).await;
    sync_ok(&b).await;
    let got = b.get_meeting(&m.id).unwrap();
    assert_eq!(got.speaker_names.get(&format!("{}-u1", m.id)).map(String::as_str), Some("佐藤 花子"));
    assert!(b.export_meeting(&m.id, "txt").unwrap().contains("佐藤 花子"));
    assert_eq!(b.list_meetings(Some("佐藤")).unwrap().len(), 1);
    assert!(b.list_meetings(None).unwrap()[0].people.as_deref().unwrap().contains("田中"));
    // 名前を外すと「ブラウザ音声」に戻る
    assert_eq!(b.rename_speaker(&m.id, "browser", Some("佐藤 花子"), "").unwrap(), 1);
    assert!(b.get_meeting(&m.id).unwrap().speaker_names.get(&format!("{}-u1", m.id)).is_none());
    sync_ok(&b).await;
    sync_ok(&a).await;
    assert!(a.get_meeting(&m.id).unwrap().speaker_names.get(&format!("{}-u1", m.id)).is_none(), "外したことも A に届く");
    // B の Mac で記録した会議ではないので、復旧の対象にならない
    assert!(b.db.meetings_with_status(MeetingStatus::Ended).unwrap().is_empty());
    // 会議を開くと、音声をクラウドから取ってくる
    let mut path = None;
    for _ in 0..100 {
        path = b.db.tracks_of_meeting(&m.id).unwrap().into_iter().find_map(|(_, _, p)| p);
        if path.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let path = path.expect("audio downloaded");
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    // ダウンロードしただけでは、送り直す変更にならない
    assert_eq!(b.sync_status().pending, 0);

    // ---- B で直す → A に届く ----
    b.update_utterance(&format!("{}-u2", m.id), "議題は四つです。").unwrap();
    b.rename_meeting(&m.id, "週次定例（11/28）").unwrap();
    sync_ok(&b).await;
    sync_ok(&a).await;
    let ga = a.get_meeting(&m.id).unwrap();
    assert_eq!(ga.meeting.title, "週次定例（11/28）");
    let u2 = ga.utterances.iter().find(|u| u.id.ends_with("-u2")).unwrap();
    assert_eq!((u2.text.as_str(), u2.revision), ("議題は四つです。", 1));
    // A の送信待ちが、あとから来た文字起こしの結果で手直しを上書きしない
    a.db.upsert_utterance(&utt(&format!("{}-u2", m.id), &m.id, Speaker::Me, 10_000, "議題は三つです。"), None).unwrap();
    assert_eq!(a.db.utterance(&format!("{}-u2", m.id)).unwrap().unwrap().text, "議題は四つです。");

    // ---- 同時に直す：A は題名、B は別の発言。どちらも残る ----
    a.rename_meeting(&m.id, "定例 A案").unwrap();
    b.update_utterance(&format!("{}-u0", m.id), "では始めます。").unwrap();
    sync_ok(&a).await;
    sync_ok(&b).await; // 衝突 → 取り直して合わせ → 送り直す
    sync_ok(&a).await;
    for c in [&a, &b] {
        let g = c.get_meeting(&m.id).unwrap();
        assert_eq!(g.meeting.title, "定例 A案");
        assert_eq!(g.utterances[0].text, "では始めます。");
        assert_eq!(g.utterances.iter().find(|u| u.id.ends_with("-u2")).unwrap().text, "議題は四つです。");
    }

    // ---- A で消す → B からも消える。クラウドの音声も消える ----
    a.delete_meeting(&m.id).await.unwrap();
    sync_ok(&a).await;
    sync_ok(&b).await;
    assert!(b.db.meeting(&m.id).unwrap().is_none());
    assert!(!Path::new(&path).exists());
    let r = reqwest::Client::new().get(format!("{url}/v1/files/meetings/{}/mic-r1.m4a", m.id)).bearer_auth(&token).send().await.unwrap();
    assert_eq!(r.status().as_u16(), 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn sync_off_or_unconfigured_is_explained() {
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: None, secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    assert_eq!(c.sync_now().await.state, "off");
    let mut s = c.get_settings();
    s.cloud_sync = true;
    c.save_settings(s).unwrap();
    let st = c.sync_now().await;
    assert_eq!(st.state, "error");
    assert!(st.message.unwrap().contains("サーバーの URL"));
    // 古い設定ファイルでも読める（新しい項目は切ってある）
    assert!(!myrec_core::model::Settings::default().cloud_sync);
}

/// ブラウザ版で作った会議（ボットの録音だけ、録音はクラウドの置き場）が、Mac に届いて再生できる
#[tokio::test(flavor = "multi_thread")]
async fn meeting_made_in_browser_arrives_on_mac_with_bot_audio() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let http = reqwest::Client::new();
    let id = "01JWEB00000000000000000001";
    let audio: Vec<u8> = (0..50_000u32).map(|i| (i % 199) as u8).collect();
    let r = http.put(format!("{url}/v1/files/meetings/{id}/bot-b1.m4a")).bearer_auth(&token).body(audio.clone()).send().await.unwrap();
    assert!(r.status().is_success());
    let doc = serde_json::json!({"v":1,
        "meeting":{"id":id,"title":"ブラウザで呼んだ会議","meetingUrl":"https://meet.google.com/abc-defg-hij","startedAt":"2026-11-28T03:00:00.000Z","endedAt":"2026-11-28T03:30:00.000Z","status":"ended"},
        "runs":[],"utterances":[],"revisions":[],"gaps":[],
        "bot":{"botId":"b1","status":"done","events":"[]","recordingStartedUtc":"2026-11-28T03:01:00.000Z","recordingOffsetMs":60000,"error":null,"file":"bot-b1.m4a"}});
    let r = http.post(format!("{url}/v1/sync/push")).bearer_auth(&token).json(&serde_json::json!({"docs":[{"id":id,"baseSeq":0,"deleted":false,"data":doc}]})).send().await.unwrap();
    assert!(r.status().is_success());

    let (mac, _) = mac(&d.path().join("M"), &url, &token).await;
    sync_ok(&mac).await;
    let m = mac.get_meeting(id).unwrap();
    assert_eq!(m.meeting.title, "ブラウザで呼んだ会議");
    assert_eq!(m.bot.state, BotState::Done);
    assert_eq!(m.bot.recording_offset_ms, Some(60_000));
    let mut path = None;
    for _ in 0..100 {
        path = mac.db.bot(id).unwrap().audio_path;
        if path.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(std::fs::read(path.expect("bot audio downloaded")).unwrap(), audio);
    // Mac のボットの取り直し（自分のトークンで呼んだボットだけ）の対象にならない
    assert!(mac.db.active_bots().unwrap().is_empty());
    assert_eq!(mac.sync_status().pending, 0);
}

/// ブラウザ版で入れた OpenAI のキーを、キーのない Mac が使う。Mac で入れたキーがあればそちらを使う
#[tokio::test(flavor = "multi_thread")]
async fn mac_uses_openai_key_stored_on_server() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let key = "sk-test_abcdefghijklmnopqrstuvwxyz0123";
    let r = reqwest::Client::new().put(format!("{url}/v1/config")).bearer_auth(&token).json(&serde_json::json!({"openaiApiKey": key})).send().await.unwrap();
    assert!(r.status().is_success());
    let (mac, _) = mac(&d.path().join("M"), &url, &token).await;
    mac.refresh_server_openai_key().await;
    let s = mac.get_settings();
    assert!(s.openai_key_set && s.openai_key_from_server, "{s:?}");
    // Mac で自分のキーを入れたら、そちらを使う
    mac.set_openai_key(Some("sk-local_abcdefghijklmnopqrstuvwxyz")).unwrap();
    let s = mac.get_settings();
    assert!(s.openai_key_set && !s.openai_key_from_server, "{s:?}");
    // 消すと、またサーバーのキーに戻る
    mac.set_openai_key(None).unwrap();
    mac.refresh_server_openai_key().await;
    assert!(mac.get_settings().openai_key_from_server);
}

/// ほかのアプリが足した項目（参加者・要約・話者名・CRM の ID）を、Mac が直して送り返しても消さない
#[tokio::test(flavor = "multi_thread")]
async fn mac_keeps_fields_it_does_not_know() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let http = reqwest::Client::new();
    let id = "01JCRM00000000000000000001";
    let doc = serde_json::json!({"v":1,
        "meeting":{"id":id,"title":"CRM の会議","meetingUrl":null,"startedAt":"2026-11-20T01:00:00.000Z","endedAt":"2026-11-20T02:00:00.000Z","status":"ended"},
        "runs":[],"gaps":[],"revisions":[],"bot":null,
        "utterances":[{"id":"cu1","speaker":"browser","startMs":1000,"endMs":3000,"text":"よろしくお願いします。","engine":"crm","finalizedAt":"2026-11-20T01:00:03Z","revision":0,"hiddenReason":null,"speakerName":"山田"}],
        "crm":{"eventId":"ev-1","recordingId":"rec-1"},
        "participants":[{"name":"山田"},{"name":"佐藤"}],
        "summary":"見積もりの確認をした。"});
    let r = http.post(format!("{url}/v1/sync/push")).bearer_auth(&token).json(&serde_json::json!({"docs":[{"id":id,"baseSeq":0,"deleted":false,"data":doc}]})).send().await.unwrap();
    assert!(r.status().is_success());
    let (mac, _) = mac(&d.path().join("M"), &url, &token).await;
    sync_ok(&mac).await;
    mac.rename_meeting(id, "CRM の会議（確認）").unwrap();
    mac.update_utterance("cu1", "よろしくお願いいたします。").unwrap();
    sync_ok(&mac).await;
    let v: serde_json::Value = http.get(format!("{url}/v1/sync/pull?since=0")).bearer_auth(&token).send().await.unwrap().json().await.unwrap();
    let got = v["docs"].as_array().unwrap().iter().find(|x| x["id"] == id).unwrap()["data"].clone();
    assert_eq!(got["meeting"]["title"], "CRM の会議（確認）");
    assert_eq!(got["crm"]["recordingId"], "rec-1");
    assert_eq!(got["participants"][1]["name"], "佐藤");
    assert_eq!(got["summary"], "見積もりの確認をした。");
    assert_eq!(got["utterances"][0]["speakerName"], "山田");
    assert_eq!(got["utterances"][0]["text"], "よろしくお願いいたします。");
}

/// 17.11：会議中の同期。A で書いたメモ・論点・会議名・終了が、B に数秒で届く（同期を待たずに）。自分の変化は自分には取り込まない
#[tokio::test(flavor = "multi_thread")]
async fn live_changes_reach_the_other_mac_quickly() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (a, _) = mac(&d.path().join("A"), &url, &token).await;
    let (b, sink_b) = mac(&d.path().join("B"), &url, &token).await;
    assert_ne!(a.device_id, b.device_id);
    let m = a.create_meeting(Some("会議中の同期"), None).unwrap();
    sync_ok(&a).await;
    sync_ok(&b).await;
    assert!(b.get_meeting(&m.id).is_ok(), "meeting reached B by sync");
    // WebSocket がつながるのを少し待つ
    tokio::time::sleep(Duration::from_millis(800)).await;
    a.set_meeting_extra(&m.id, "notes", serde_json::json!("・設営は4人")).unwrap();
    a.rename_meeting(&m.id, "ABC商事｜展示会").unwrap();
    let mut got = false;
    for _ in 0..50 {
        let d = b.get_meeting(&m.id).unwrap();
        if d.extra.as_ref().and_then(|e| e.get("notes")).and_then(|n| n.as_str()) == Some("・設営は4人") && d.meeting.title == "ABC商事｜展示会" {
            got = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(got, "notes and title reached B within 5s");
    // B の画面には、流し返さない印付きで知らせている
    assert!(sink_b.named("extra_changed").iter().any(|v| v["_remote"] == true && v["key"] == "notes"));
    // 発言（A が記録していない会議として B に入る）
    let u = utt(&format!("{}-x", m.id), &m.id, Speaker::Browser, 1000, "見積もりは来週です。");
    a.sink.emit("utterance", serde_json::to_value(&u).unwrap());
    let mut got_u = false;
    for _ in 0..50 {
        if b.db.utterances(&m.id).unwrap().iter().any(|x| x.text == "見積もりは来週です。") {
            got_u = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(got_u, "utterance reached B");
    // 終了
    a.end_meeting(&m.id).await.unwrap();
    let mut ended = false;
    for _ in 0..50 {
        if b.get_meeting(&m.id).unwrap().meeting.status == MeetingStatus::Ended {
            ended = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ended, "end reached B");
}

#[tokio::test(flavor = "multi_thread")]
async fn missed_captions_are_fetched_again() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (a, _) = mac(&d.path().join("A"), &url, &token).await;
    let (b, sink_b) = mac(&d.path().join("B"), &url, &token).await;
    let m = a.create_meeting(Some("届かなかった字幕"), None).unwrap();
    sync_ok(&a).await;
    sync_ok(&b).await;
    // B が自分の送信と見なして捨てる形で送り、「届かなかった」状態を作る
    let post = |u: Utterance| {
        let (url, token, device, id) = (url.clone(), token.clone(), b.device_id.clone(), m.id.clone());
        async move {
            let r = reqwest::Client::new().post(format!("{url}/v1/live/{id}")).bearer_auth(token).json(&serde_json::json!({"kind":"utterance","data":u,"device":device})).send().await.unwrap();
            assert!(r.status().is_success());
        }
    };
    let mut u = utt(&format!("{}-miss", m.id), &m.id, Speaker::Me, 1000, "最初の文");
    post(u.clone()).await;
    assert!(b.db.utterance(&u.id).unwrap().is_none());
    b.refresh_live(&m.id).await.unwrap();
    let got = b.db.utterance(&u.id).unwrap().expect("取り直した字幕");
    assert_eq!((got.text.as_str(), got.speaker, got.engine.as_str(), got.finalized_at.as_str()), ("最初の文", Speaker::Me, "mac", "2026-11-28T05:00:00Z"));
    assert!(sink_b.named("utterance").iter().any(|v| v["text"] == "最初の文"));
    // 直した字幕は新しい方に替わり、同じものは二度知らせない
    u.revision = 1;
    u.text = "直した文".into();
    post(u.clone()).await;
    b.refresh_live(&m.id).await.unwrap();
    b.refresh_live(&m.id).await.unwrap();
    assert_eq!(b.db.utterance(&u.id).unwrap().unwrap().text, "直した文");
    assert_eq!(sink_b.named("utterance").iter().filter(|v| v["text"] == "直した文").count(), 1);
}

async fn cloud_doc(url: &str, token: &str, id: &str) -> (i64, serde_json::Value) {
    let v: serde_json::Value = reqwest::Client::new().get(format!("{url}/v1/sync/pull?since=0")).bearer_auth(token).send().await.unwrap().json().await.unwrap();
    let d = v["docs"].as_array().unwrap().iter().find(|x| x["id"] == id).unwrap().clone();
    (d["seq"].as_i64().unwrap(), d["data"].clone())
}

async fn push_doc(url: &str, token: &str, id: &str, base: i64, doc: &serde_json::Value) {
    let r = reqwest::Client::new().post(format!("{url}/v1/sync/push")).bearer_auth(token).json(&serde_json::json!({"docs":[{"id":id,"baseSeq":base,"deleted":false,"data":doc}]})).send().await.unwrap();
    let v: serde_json::Value = r.json().await.unwrap();
    assert_eq!(v["results"][0]["ok"], true, "{v}");
}

/// ブラウザ版で録音中にタブを閉じた会議（回が開いたまま）を、Mac から終える。終わりは最後の字幕の終わり
#[tokio::test(flavor = "multi_thread")]
async fn mac_ends_meeting_abandoned_by_another_device() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (mac, _) = mac(&d.path().join("M"), &url, &token).await;
    let make = |id: &str, utterances: serde_json::Value| {
        serde_json::json!({"v":1,
            "meeting":{"id":id,"title":"放置された会議","meetingUrl":null,"startedAt":"2026-11-28T03:00:00.000Z","endedAt":null,"status":"active"},
            "runs":[{"id":format!("{id}-r"),"engine":"openai","startedMs":0,"stoppedMs":null,"status":"degraded","tracks":[{"id":format!("{id}-t"),"kind":"mic","device":null,"status":"running","file":null}]}],
            "utterances":utterances,"revisions":[],"gaps":[],"bot":null})
    };
    let (with, without) = ("01JWEB00000000000000000011", "01JWEB00000000000000000012");
    let caption = serde_json::json!([{"id":"ab1","speaker":"me","startMs":60000,"endMs":90500,"text":"ここまでです。","engine":"openai","finalizedAt":"2026-11-28T03:01:31Z","revision":0,"hiddenReason":null}]);
    push_doc(&url, &token, with, 0, &make(with, caption)).await;
    push_doc(&url, &token, without, 0, &make(without, serde_json::json!([]))).await;
    sync_ok(&mac).await;
    for (id, ended_at, stopped_ms) in [(with, "2026-11-28T03:01:30.500Z", 90_500), (without, "2026-11-28T03:00:00.000Z", 0)] {
        assert_eq!(mac.get_meeting(id).unwrap().meeting.status, MeetingStatus::Active);
        mac.end_meeting(id).await.unwrap();
        let g = mac.get_meeting(id).unwrap();
        assert_eq!(g.meeting.status, MeetingStatus::Ended);
        assert_eq!(g.meeting.ended_at.as_deref(), Some(ended_at));
        assert_eq!(g.runs[0].state, RunState::Stopped);
        assert_eq!(g.runs[0].stopped_ms, Some(stopped_ms));
        assert_eq!(g.runs[0].tracks[0].state, "stopped");
        sync_ok(&mac).await;
        let (_, c) = cloud_doc(&url, &token, id).await;
        assert_eq!(c["meeting"]["status"], "ended");
        assert_eq!(c["meeting"]["endedAt"], ended_at);
        assert_eq!(c["runs"][0]["status"], "stopped");
    }
    // 開いた回が無い会議は、今までどおり「今」で終わる
    let m = mac.create_meeting(Some("回なし"), None).unwrap();
    mac.db.upsert_utterance(&utt("nr1", &m.id, Speaker::Me, 3_600_000, "先の時刻の字幕"), None).unwrap();
    mac.end_meeting(&m.id).await.unwrap();
    let ended = mac.get_meeting(&m.id).unwrap().meeting.ended_at.unwrap();
    let age = chrono::Utc::now() - chrono::DateTime::parse_from_rfc3339(&ended).unwrap().with_timezone(&chrono::Utc);
    assert!(age.num_seconds().abs() < 60, "{ended}");
}

/// ほかの端末が会議を終えたことにして、クラウドの文書を書き換える
async fn end_elsewhere(url: &str, token: &str, id: &str) {
    let (seq, mut doc) = cloud_doc(url, token, id).await;
    doc["meeting"]["status"] = "ended".into();
    doc["meeting"]["endedAt"] = "2026-11-28T03:00:00.000Z".into();
    doc["runs"][0]["status"] = "stopped".into();
    doc["runs"][0]["stoppedMs"] = 0.into();
    push_doc(url, token, id, seq, &doc).await;
}

/// 録音中の会議をほかの端末が終えても、録音している Mac では記録中のまま残り、クラウドも記録中に戻る。手元で終えていれば戻さない
#[tokio::test(flavor = "multi_thread")]
async fn recording_meeting_survives_end_from_another_device() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url, token) = start_server(d.path());
    let (mac, _) = mac(&d.path().join("M"), &url, &token).await;
    let client = myrec_core::bot::BotClient::new(&url, &token);
    // 録音中かどうかは Syncer の active で渡す（本物の録音は始めない）
    let syncer = |id: &str| myrec_core::sync::Syncer { db: &mac.db, client: &client, audio: false, active: Some(id.to_string()), skip: Default::default(), meetings_dir: d.path().join("M/app/meetings") };
    // 手元に送っていない変更があるとき（dirty）も、ないときも残す
    for dirty in [false, true] {
        let m = mac.create_meeting(Some("録音中"), None).unwrap();
        let run = format!("{}-r", m.id);
        mac.db.insert_run(&run, &m.id, EngineId::Mac, 0).unwrap();
        mac.db.set_run_state(&run, RunState::Running, None).unwrap();
        syncer(&m.id).run().await.unwrap();
        end_elsewhere(&url, &token, &m.id).await;
        if dirty {
            mac.db.upsert_utterance(&utt(&format!("{}-u", m.id), &m.id, Speaker::Me, 1000, "まだ話しています。"), None).unwrap();
        }
        syncer(&m.id).run().await.unwrap();
        let g = mac.get_meeting(&m.id).unwrap();
        assert_eq!(g.meeting.status, MeetingStatus::Active, "dirty={dirty}");
        assert_eq!(g.meeting.ended_at, None, "dirty={dirty}");
        assert_eq!(g.runs[0].state, RunState::Running, "dirty={dirty}");
        assert_eq!(g.runs[0].stopped_ms, None, "dirty={dirty}");
        let (_, c) = cloud_doc(&url, &token, &m.id).await;
        assert_eq!(c["meeting"]["status"], "active", "dirty={dirty}");
        assert!(c["meeting"]["endedAt"].is_null(), "dirty={dirty}");
        assert_eq!(c["runs"][0]["status"], "running", "dirty={dirty}");
    }

    // 手元が ended なら、録音中の印が残っていても戻さない
    let m = mac.create_meeting(Some("終えた会議"), None).unwrap();
    mac.db.insert_run("done-r", &m.id, EngineId::Mac, 0).unwrap();
    syncer(&m.id).run().await.unwrap();
    end_elsewhere(&url, &token, &m.id).await;
    mac.db.set_meeting_status(&m.id, MeetingStatus::Ended, Some("2026-11-28T04:00:00.000Z")).unwrap();
    syncer(&m.id).run().await.unwrap();
    assert_eq!(mac.get_meeting(&m.id).unwrap().meeting.status, MeetingStatus::Ended);
    assert_eq!(cloud_doc(&url, &token, &m.id).await.1["meeting"]["status"], "ended");
}
