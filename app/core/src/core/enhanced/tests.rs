//! 合成した端末認証とループバックだけを使う。実キーチェーン、音声、外部サービスに触れない。
use super::*;
use crate::core::meeting_start_tests::isolated_core;
use crate::events::RecordingSink;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

fn login(core: &Core, url: &str, user: &str) {
    let mut settings = core.settings.write().unwrap();
    settings.account_user_id = user.to_owned();
    settings.server_url = url.to_owned();
    settings.server_token_set = true;
    *core.bot.write().unwrap() = Some(BotClient::new(url, &format!("fake-{user}")));
}

fn metadata(registered: bool) -> Value {
    json!({"configured":registered,"updatedAt":registered.then_some("2026-12-30T00:00:00.000Z"), "verified":null})
}

// 応答を返す前に、受け手、宛先、本文を1件ずつ照合する。
async fn serve(
    steps: Vec<(&'static str, &'static str, Value, u16, Value)>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        for (user, expected, request, status, response) in steps {
            let (sock, _) = tokio::time::timeout(Duration::from_secs(4), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let mut conn = BufReader::new(sock);
            let mut header = String::new();
            conn.read_line(&mut header).await.unwrap();
            assert_eq!(header.trim_end(), format!("{} HTTP/1.1", expected));
            let mut auth = false;
            let mut length = 0;
            loop {
                header.clear();
                assert!(conn.read_line(&mut header).await.unwrap() > 0);
                if header == "\r\n" {
                    break;
                }
                let field = header.trim().to_lowercase();
                if let Some(token) = field.strip_prefix("authorization: bearer ") {
                    auth = token == format!("fake-{user}");
                }
                if let Some(size) = field.strip_prefix("content-length: ") {
                    length = size.parse::<usize>().unwrap();
                }
            }
            assert!(auth);
            let mut data = vec![0; length];
            conn.read_exact(&mut data).await.unwrap();
            if length == 0 {
                assert!(request.is_null());
            } else {
                assert_eq!(serde_json::from_slice::<Value>(&data).unwrap(), request);
            }
            let body = response.to_string();
            let msg = format!(
                "HTTP/1.1 {status} Test\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            conn.get_mut().write_all(msg.as_bytes()).await.unwrap();
        }
    });
    (url, server)
}

#[tokio::test]
async fn account_writes_are_read_back_and_tokens_are_never_reused_or_saved() {
    let d = tempfile::tempdir().unwrap();
    let sink = Arc::new(RecordingSink::default());
    let c = isolated_core(d.path(), sink.clone());
    c.set_speechmatics_key(Some("local-only")).await.unwrap();
    let (base, server) = serve(vec![
        ("a", "GET /v1/speechmatics", Value::Null, 200, metadata(false)),
        (
            "a",
            "PUT /v1/speechmatics",
            json!({"key":"account-a"}),
            200,
            metadata(true),
        ),
        ("a", "GET /v1/speechmatics", Value::Null, 200, metadata(true)),
        (
            "a",
            "POST /v1/speechmatics/test",
            json!({}),
            200,
            json!({"ok":true,"message":"account-a"}),
        ),
        (
            "a",
            "POST /v1/speechmatics/token",
            json!({}),
            200,
            json!({"token":"first"}),
        ),
        (
            "a",
            "POST /v1/speechmatics/token",
            json!({}),
            200,
            json!({"token":"second"}),
        ),
        ("b", "GET /v1/speechmatics", Value::Null, 200, metadata(false)),
        (
            "b",
            "POST /v1/speechmatics/token",
            json!({}),
            503,
            json!({"message":"not-visible"}),
        ),
        ("b", "PUT /v1/speechmatics", json!({"key":null}), 200, metadata(false)),
        ("b", "GET /v1/speechmatics", Value::Null, 200, metadata(false)),
    ])
    .await;
    login(&c, &base, "a");
    let status = c.speechmatics_status().await.unwrap();
    assert_eq!(status["scope"], "account");
    assert_eq!(status["hasLocal"], true);
    assert_eq!(status["configured"], false);
    assert!(status["syncError"].is_null());
    assert!(!status.to_string().contains("local-only"));
    c.set_speechmatics_key(Some("account-a")).await.unwrap();
    let check = c.test_speechmatics_key().await.unwrap();
    assert_eq!(check["ok"], true);
    assert!(!check.to_string().contains("account-a"));
    let (token, owner) = c.recognition_key(false).await.unwrap();
    assert_eq!(token, "first");
    assert_eq!(c.recognition_key(false).await.unwrap().0, "second");
    login(&c, &base, "b");
    assert!(c.check_speechmatics_owner(owner.as_ref()).is_err());
    assert_eq!(c.speechmatics_status().await.unwrap()["configured"], false);
    let err = c.recognition_key(false).await.err().unwrap();
    assert!(!err.to_string().contains("not-visible"));
    c.set_speechmatics_key(None).await.unwrap();
    assert_eq!(c.secrets.get(KEY).as_deref(), Some("local-only"));
    assert!(sink.events.lock().unwrap().is_empty());
    server.await.unwrap();
}

#[tokio::test]
async fn importing_is_explicit_and_never_replaces_another_devices_key() {
    let d = tempfile::tempdir().unwrap();
    let c = isolated_core(d.path(), Arc::new(RecordingSink::default()));
    c.set_speechmatics_key(Some("mine")).await.unwrap();
    let (base, server) = serve(vec![
        ("a", "GET /v1/speechmatics", Value::Null, 200, metadata(true)),
        ("a", "GET /v1/speechmatics", Value::Null, 200, metadata(false)),
        (
            "a",
            "PUT /v1/speechmatics",
            json!({"key":"mine","onlyIfEmpty":true}),
            409,
            json!({"message":"mine"}),
        ),
        ("a", "GET /v1/speechmatics", Value::Null, 200, metadata(false)),
        (
            "a",
            "PUT /v1/speechmatics",
            json!({"key":"mine","onlyIfEmpty":true}),
            200,
            metadata(true),
        ),
        ("a", "GET /v1/speechmatics", Value::Null, 200, metadata(true)),
    ])
    .await;
    login(&c, &base, "a");
    assert!(c.import_speechmatics_key().await.is_err());
    let conflict = c.import_speechmatics_key().await.unwrap_err();
    assert!(!conflict.to_string().contains("mine"));
    c.import_speechmatics_key().await.unwrap();
    assert_eq!(c.secrets.get(KEY).as_deref(), Some("mine"));
    server.await.unwrap();
}

#[tokio::test]
async fn account_errors_do_not_expose_response_bodies_or_fall_back_to_keychain() {
    let d = tempfile::tempdir().unwrap();
    let c = isolated_core(d.path(), Arc::new(RecordingSink::default()));
    c.set_speechmatics_key(Some("local-only")).await.unwrap();
    let (base, server) = serve(vec![
        (
            "a",
            "GET /v1/speechmatics",
            Value::Null,
            401,
            json!({"message":"sensitive"}),
        ),
        (
            "a",
            "POST /v1/speechmatics/test",
            json!({}),
            200,
            json!({"ok":false,"message":"sensitive"}),
        ),
        (
            "a",
            "PUT /v1/speechmatics",
            json!({"key":"incoming"}),
            200,
            metadata(true),
        ),
        ("a", "GET /v1/speechmatics", Value::Null, 200, metadata(false)),
        (
            "a",
            "POST /v1/speechmatics/token",
            json!({}),
            200,
            json!({"token":null,"message":"sensitive"}),
        ),
    ])
    .await;
    login(&c, &base, "a");
    let s = c.speechmatics_status().await.unwrap();
    assert_eq!(s["scope"], "account");
    assert_eq!(s["configured"], false);
    assert!(s["syncError"].is_string());
    assert!(!s.to_string().contains("sensitive"));
    let check = c.test_speechmatics_key().await.unwrap();
    assert_eq!(check["ok"], false);
    assert!(!check.to_string().contains("sensitive"));
    assert!(c.set_speechmatics_key(Some("incoming")).await.is_err());
    assert!(c.recognition_key(false).await.is_err());
    server.await.unwrap();
    *c.bot.write().unwrap() = None;
    assert_eq!(c.speechmatics_status().await.unwrap()["scope"], "account");
    assert!(c.set_speechmatics_key(None).await.is_err());
    assert_eq!(c.secrets.get(KEY).as_deref(), Some("local-only"));
}
