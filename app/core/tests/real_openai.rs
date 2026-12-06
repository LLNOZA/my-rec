//! 本物の OpenAI で文字起こしする試験（費用がかかるので既定では動かさない）。
//! MYREC_REAL_SERVER_URL と MYREC_REAL_SERVER_TOKEN（Mac 用の端末トークン）を渡すと、
//! サーバーに置いた OpenAI のキーを受け取り、試験用の音声（s01.wav、約 4 秒）を OpenAI で文字にする。
use myrec_core::events::RecordingSink;
use myrec_core::model::*;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

#[tokio::test(flavor = "multi_thread")]
async fn openai_with_key_from_server() {
    let (Ok(url), Ok(token)) = (std::env::var("MYREC_REAL_SERVER_URL"), std::env::var("MYREC_REAL_SERVER_TOKEN")) else {
        eprintln!("skip: MYREC_REAL_SERVER_URL / MYREC_REAL_SERVER_TOKEN がない");
        return;
    };
    let d = tempfile::tempdir().unwrap();
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: d.path().join("app"), helper_exe: None, secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    c.set_server_token(Some(&token)).unwrap();
    let mut s = c.get_settings();
    s.server_url = url;
    c.save_settings(s).unwrap();
    c.refresh_server_openai_key().await;
    let s = c.get_settings();
    assert!(s.openai_key_set && s.openai_key_from_server, "サーバーのキーを受け取れていない: {s:?}");
    let t = c.test_openai().await;
    assert_eq!(t["ok"], true, "{t}");

    let m = c.create_meeting(Some("OpenAI 試験"), None).unwrap();
    let wav = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../spikes/speech/audio/s01.wav"));
    c.start_transcription_from_files(&m.id, Some(EngineId::Openai), vec![(TrackKind::Browser, wav)], 8.0).await.unwrap();
    c.wait_feeder().await;
    c.stop_transcription(&m.id).await.unwrap();
    let mut us = vec![];
    for _ in 0..300 {
        us = c.db.utterances(&m.id).unwrap();
        if !us.is_empty() && c.db.pending_count(&m.id).unwrap() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    for u in &us {
        println!("[{}] {} ({}): {}", u.start_ms, u.speaker.label(), u.engine, u.text);
    }
    assert!(!us.is_empty(), "発言が1つもない。通知: {:#?}", c.list_notices());
    assert!(us.iter().all(|u| u.engine.contains("openai") || u.engine.contains("gpt")), "{us:#?}");
}
