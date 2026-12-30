//! 実際の取り込みと同じ経路での切り替え。外部送信は明示的に選んだ試験だけ。
use myrec_core::audio::{read_wav_16k_mono, write_wav};
use myrec_core::engine::{FakeEngine, Transcript};
use myrec_core::events::RecordingSink;
use myrec_core::model::*;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use std::{path::Path, sync::Arc, time::Duration};

async fn setup(dir: &Path) -> (Arc<Core>, RecordingSink, String) {
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig {
            data_dir: dir.join("app"),
            helper_exe: None,
            secrets: Secrets::files(dir.join("keys")),
            detector: default_detector,
            vad: VadConfig::default(),
        },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    c.queue.set_engine(
        EngineId::Mac,
        Some(Arc::new(FakeEngine {
            f: Box::new(|_| {
                Ok(Transcript {
                    text: "元のエンジン".into(),
                    engine: "mac".into(),
                })
            }),
        })),
    );
    let m = c.create_meeting(Some("切り替えテスト"), None).unwrap();
    (c, sink, m.id)
}

#[tokio::test(flavor = "multi_thread")]
async fn no_key_or_wrong_meeting_keeps_original_run() {
    let d = tempfile::tempdir().unwrap();
    let (c, sink, mid) = setup(d.path()).await;
    assert!(c.switch_speechmatics(&mid, true, false).await.is_err());
    let run = c
        .start_transcription_from_files(&mid, Some(EngineId::Mac), vec![], 0.)
        .await
        .unwrap();
    assert!(c.switch_speechmatics("wrong", true, false).await.is_err());
    assert!(c.switch_speechmatics(&mid, true, false).await.is_err());
    let status = c.speechmatics_status().await.unwrap();
    assert_eq!(status["meetingId"], mid);
    assert_eq!(status["active"], false);
    assert_eq!(status["configured"], false);
    assert!(c.set_speechmatics_key(Some("bad\nkey")).await.is_err());
    c.set_speechmatics_key(Some("test-only")).await.unwrap();
    let status = c.speechmatics_status().await.unwrap();
    assert_eq!(status["configured"], true);
    assert_eq!(status["scope"], "local");
    assert_eq!(status["hasLocal"], true);
    assert_eq!(status["hasExisting"], false);
    assert!(status["syncError"].is_null());
    assert!(c.import_speechmatics_key().await.is_err());
    assert!(!status.to_string().contains("test-only"));
    c.set_speechmatics_key(None).await.unwrap();
    assert_eq!(c.speechmatics_status().await.unwrap()["configured"], false);
    c.switch_speechmatics(&mid, false, false).await.unwrap();
    assert_eq!(c.db.runs(&mid).unwrap()[0].id, run.id);
    assert!(sink.named("speechmatics_state").is_empty());
    c.stop_transcription(&mid).await.unwrap();
    assert!(c.speechmatics_status().await.unwrap()["meetingId"].is_null());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
#[ignore = "Speechmatics 課金あり。明示指定の試験音声のみ。キーは標準入力から読む"]
async fn real_enhanced_mid_meeting() {
    let d = tempfile::tempdir().unwrap();
    let (c, sink, mid) = setup(d.path()).await;
    let src = std::env::var("MYREC_SYNTHETIC_TEST_WAV").expect("試験用WAVを指定");
    let speech = read_wav_16k_mono(Path::new(&src)).unwrap();
    assert!(speech.len() <= 20 * 16000);
    // 入力ファイルの代わりに標準入力を利用し、テスト用の秘密値はディスクに書かない。
    let keys = d.path().join("keys");
    std::fs::create_dir_all(&keys).unwrap();
    std::os::unix::fs::symlink("/dev/stdin", keys.join("speechmatics_api_key")).unwrap();
    let browser = d.path().join("browser.wav");
    let mic = d.path().join("mic.wav");
    let mut pcm = vec![0; 16000 * 5];
    pcm.extend(&speech);
    pcm.extend(vec![0; 16000 * 2]);
    write_wav(&browser, &pcm).unwrap();
    write_wav(&mic, &vec![0; pcm.len()]).unwrap();
    let r = c
        .start_transcription_from_files(
            &mid,
            Some(EngineId::Mac),
            vec![(TrackKind::Browser, browser), (TrackKind::Mic, mic)],
            1.,
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    c.switch_speechmatics(&mid, true, false).await.unwrap();
    c.wait_feeder().await;
    c.switch_speechmatics(&mid, false, false).await.unwrap();
    c.stop_transcription(&mid).await.unwrap();
    c.shutdown().await;
    let saved = c.db.runs(&mid).unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].tracks.len(), 2);
    assert!(saved[0].tracks.iter().all(|t| t.audio_path.is_some()));
    let switches = sink.named("speechmatics_state");
    assert_eq!(switches.len(), 2, "{switches:?}");
    assert!(switches[1]["error"].is_null(), "{switches:?}");
    let lines = c.db.utterances(&mid).unwrap();
    let partial = sink
        .named("speechmatics_partial")
        .iter()
        .filter(|x| x["text"] != "")
        .count();
    let names = c.db.meeting_extra(&mid).unwrap().1;
    println!(
        "partial={partial} final={} labels={}",
        lines.len(),
        names.len()
    );
    for u in &lines {
        println!(
            "{}–{} {:?} {}",
            u.start_ms,
            u.end_ms,
            names.get(&u.id),
            u.text
        );
    }
    assert!(partial > 0 && !lines.is_empty());
    assert!(
        lines
            .iter()
            .all(|u| u.engine == "speechmatics" && u.speaker == Speaker::Browser)
    );
    assert_eq!(c.db.runs(&mid).unwrap()[0].id, r.id);
}
