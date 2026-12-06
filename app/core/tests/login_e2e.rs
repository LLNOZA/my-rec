//! 結合試験：Mac アプリのパスワードログイン（本物のサーバーを起動する）
use myrec_core::events::RecordingSink;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

struct Server(std::process::Child);

fn start_server(d: &std::path::Path) -> (Server, String) {
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let srv = Server(
        Command::new("node")
            .args(["--disable-warning=ExperimentalWarning", "src/main.ts"])
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../server"))
            .env("DATABASE_PATH", d.join("s.sqlite"))
            .env("FILES_DIR", d.join("files"))
            .env("PORT", port.to_string())
            .env("RECALL_MODE", "mock")
            .env("LOGIN_PASSWORD", "pw-login-test")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    for _ in 0..100 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    (srv, format!("http://127.0.0.1:{port}"))
}
impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn mac_login_and_logout() {
    let d = tempfile::tempdir().unwrap();
    let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let _srv = Server(
        Command::new("node")
            .args(["--disable-warning=ExperimentalWarning", "src/main.ts"])
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../server"))
            .env("DATABASE_PATH", d.path().join("s.sqlite"))
            .env("FILES_DIR", d.path().join("files"))
            .env("PORT", port.to_string())
            .env("RECALL_MODE", "mock")
            .env("LOGIN_PASSWORD", "pw-login-test")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    for _ in 0..100 {
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let url = format!("http://127.0.0.1:{port}");
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: None, secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(RecordingSink::default()),
    )
    .await
    .unwrap();
    // 違うパスワードは分かる言葉で断る
    let e = c.login(Some(&url), None, "wrong").await.unwrap_err().to_string();
    assert!(e.contains("パスワードが違います"), "{e}");
    assert!(!c.get_settings().server_token_set);
    // 正しければ、URL とトークンが保存され、サーバーにつながる
    c.login(Some(&url), None, "pw-login-test").await.unwrap();
    let s = c.get_settings();
    assert!(s.server_token_set && s.server_url == url, "{s:?}");
    assert_eq!(s.account_email, "admin");
    assert_eq!(s.account_role, "admin");
    let t = c.test_server().await;
    assert_eq!(t["ok"], true, "{t}");
    // ログインしたらクラウド同期がオンになる（ブラウザ版と同じ会議が見えるように）
    assert!(c.get_settings().cloud_sync, "cloud sync should be on after login");
    // 画面から同期を切ったら、その選択を守る（画面は cloudSyncDecided を送らない）
    let mut s = c.get_settings();
    s.cloud_sync = false;
    s.cloud_sync_decided = false;
    let s = c.save_settings(s).unwrap();
    assert!(!s.cloud_sync && s.cloud_sync_decided);
    // ログアウトでトークンが消え、サーバーでも使えなくなる
    c.logout().await.unwrap();
    assert!(!c.get_settings().server_token_set);
    assert_eq!(c.test_server().await["ok"], false);
}

/// 前の版でログインしたが同期がオフのままの Mac：起動したら同期をオンにする（一度だけ）
#[tokio::test(flavor = "multi_thread")]
async fn logged_in_mac_gets_cloud_sync_turned_on() {
    let d = tempfile::tempdir().unwrap();
    let app = d.path().join("app");
    std::fs::create_dir_all(&app).unwrap();
    std::fs::write(app.join("settings.json"), r#"{"serverUrl":"http://127.0.0.1:9","cloudSync":false}"#).unwrap();
    let sec = Secrets::files(d.path().join("sec"));
    sec.set(myrec_core::secrets::SERVER_TOKEN, Some("tok")).unwrap();
    let start = || Core::start(
        CoreConfig { data_dir: app.clone(), helper_exe: None, secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(RecordingSink::default()),
    );
    let c = start().await.unwrap();
    let s = c.get_settings();
    assert!(s.cloud_sync && s.cloud_sync_decided, "{s:?}");
    assert!(s.cloud_sync_audio, "audio sync is turned on too: {s:?}");
    // ユーザーが切ったら、次の起動でもオフのまま
    let mut s = s;
    s.cloud_sync = false;
    c.save_settings(s).unwrap();
    drop(c);
    let c2 = start().await.unwrap();
    assert!(!c2.get_settings().cloud_sync);
}

/// ユーザーを切り替えると、前のユーザーの会議は手元から消え、新しいユーザーの会議だけになる（13章）
#[tokio::test(flavor = "multi_thread")]
async fn switching_user_swaps_meetings() {
    let d = tempfile::tempdir().unwrap();
    let (_srv, url) = start_server(d.path());
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: None, secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(RecordingSink::default()),
    )
    .await
    .unwrap();
    // 管理者で入り、会議を作って同期する
    c.login(Some(&url), Some("admin"), "pw-login-test").await.unwrap();
    let m = c.create_meeting(Some("管理者の会議"), None).unwrap();
    let st = c.sync_now().await;
    assert_eq!(st.state, "idle", "{st:?}");
    // 管理者がユーザーを作る
    let admin_tok = std::fs::read_to_string(d.path().join("sec").join(myrec_core::secrets::SERVER_TOKEN)).unwrap();
    let http = reqwest::Client::new();
    let r = http.post(format!("{url}/v1/users")).bearer_auth(admin_tok.trim())
        .json(&serde_json::json!({"email": "hana@example.com", "name": "花子", "password": "hana-pass-1"})).send().await.unwrap();
    assert_eq!(r.status().as_u16(), 201);
    // 手元だけの会議（同期していない）は、切り替えても残る
    let mut s = c.get_settings();
    s.cloud_sync = false;
    c.save_settings(s).unwrap();
    c.wait_sync_idle().await; // オフにする前から走っていた同期が終わるのを待つ
    let local = c.create_meeting(Some("手元だけ"), None).unwrap();

    // 花子に切り替える：管理者の会議は手元から消える
    c.login(Some(&url), Some("hana@example.com"), "hana-pass-1").await.unwrap();
    let s = c.get_settings();
    assert_eq!((s.account_email.as_str(), s.account_role.as_str(), s.account_name.as_str()), ("hana@example.com", "member", "花子"));
    let ids: Vec<String> = c.list_meetings(None).unwrap().into_iter().map(|x| x.id).collect();
    assert!(!ids.contains(&m.id), "{ids:?}");
    assert!(ids.contains(&local.id), "{ids:?}");
    assert!(c.get_settings().cloud_sync, "login turns sync on");
    c.sync_now().await;
    let ids: Vec<String> = c.list_meetings(None).unwrap().into_iter().map(|x| x.id).collect();
    assert!(!ids.contains(&m.id), "admin meeting must not come back for hana: {ids:?}");

    // 管理者に戻すと、管理者の会議が戻る
    c.login(Some(&url), Some("admin"), "pw-login-test").await.unwrap();
    c.sync_now().await;
    let ids: Vec<String> = c.list_meetings(None).unwrap().into_iter().map(|x| x.id).collect();
    assert!(ids.contains(&m.id), "{ids:?}");
}

/// 同期はオンで音声だけオフの Mac（前の版）：起動したら音声もオンにする。ユーザーが切ったらそのまま
#[tokio::test(flavor = "multi_thread")]
async fn synced_mac_gets_audio_sync_turned_on() {
    let d = tempfile::tempdir().unwrap();
    let app = d.path().join("app");
    std::fs::create_dir_all(&app).unwrap();
    std::fs::write(app.join("settings.json"), r#"{"serverUrl":"http://127.0.0.1:9","cloudSync":true,"cloudSyncDecided":true,"cloudSyncAudio":false}"#).unwrap();
    Secrets::files(d.path().join("sec")).set(myrec_core::secrets::SERVER_TOKEN, Some("tok")).unwrap();
    let start = || Core::start(
        CoreConfig { data_dir: app.clone(), helper_exe: None, secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(RecordingSink::default()),
    );
    let c = start().await.unwrap();
    let mut s = c.get_settings();
    assert!(s.cloud_sync && s.cloud_sync_audio, "{s:?}");
    s.cloud_sync_audio = false;
    c.save_settings(s).unwrap();
    drop(c);
    let c2 = start().await.unwrap();
    let s = c2.get_settings();
    assert!(s.cloud_sync && !s.cloud_sync_audio, "{s:?}");
}
