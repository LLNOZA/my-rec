//! 合成音と一時DBによる言語・表示境界の検証。音声デバイス、ネット接続は不要。
use super::*;
use crate::{events::RecordingSink, queue::Queue, vad::EnergyDetector};

fn setup() -> (tempfile::TempDir, Session, Arc<Queue>, Arc<RecordingSink>) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::open_in_memory().unwrap();
    let now = clock::mono_ns();
    db.create_meeting("m", "言語切替", None, &clock::utc_now(), now).unwrap();
    let sink = Arc::new(RecordingSink::default());
    let q = Queue::new(db.clone(), sink.clone(), Notices::new(sink.clone()), Default::default());
    let cfg = SessionConfig {
        meeting_id: "m".into(),
        run_id: "r".into(),
        t0_mono_ns: now,
        engine: Arc::new(std::sync::RwLock::new(EngineId::Mac)),
        meeting_dir: dir.path().to_owned(),
        vad: VadConfig::default(),
        detector: || Box::new(EnergyDetector { threshold: 0.01 }),
    };
    let mut session = Session::new(cfg, db, sink.clone(), q.notify.clone());
    session.set_recognition_queue(q.clone());
    (dir, session, q, sink)
}

fn chunk(s: &mut Session, track: TrackKind, at: i64, ms: i64, value: i16) {
    s.handle(AudioChunk {
        track,
        mono_ns: s.cfg.t0_mono_ns + at * 1_000_000,
        pcm: vec![value; ms as usize * 16],
    });
}

#[test]
fn locale_is_frozen_and_only_audio_before_begin_is_excluded() {
    let (_dir, mut s, q, sink) = setup();
    let mic = TrackKind::Mic;
    let browser = TrackKind::Browser;
    chunk(&mut s, mic, 0, 600, 1000);
    let t = s.caption_boundary(Some("ja-JP".into())).max(600);
    chunk(&mut s, mic, t, 5100, 1000);
    chunk(&mut s, mic, t + 5100, 420, 0);
    chunk(&mut s, browser, t, 600, 2000);
    chunk(&mut s, browser, t + 600, 420, 0);
    chunk(&mut s, mic, t + 5520, 600, 1000);
    chunk(&mut s, mic, t + 6120, 420, 0);
    q.settings.write().unwrap().language = "en-US".into();
    let rows = q.db.claim_segments(EngineId::Mac, clock::wall_ms(), 10).unwrap();
    assert_eq!(rows.len(), 5);
    assert_eq!(rows.iter().map(|r| r.end_ms - r.start_ms).max(), Some(4500));
    for row in &rows {
        let other = row.track == browser;
        assert_eq!(row.asr_locale.as_deref(), Some(if other { "en-US" } else { "ja-JP" }));
        q.complete(row, if other { "English speech" } else { "日本語" }, "test")
            .unwrap();
        let last = sink.named("utterance").pop().unwrap();
        assert_eq!(last["sourceLocale"], row.asr_locale.as_ref().unwrap().as_str());
        assert_eq!(last["runId"], "r");
        assert_eq!(last["captionEligible"] == true, other || row.start_ms >= t);
        let (_, _, data) = crate::live::to_live("utterance", &last).unwrap();
        for field in ["runId", "captionEligible", "sourceLocale"] {
            assert!(data.get(field).is_none());
        }
    }
    s.stop();
}

// 切れ目なく話す相手でも、表示開始の直後から字幕に出す。
#[test]
fn continuous_speech_is_captioned_from_begin() {
    let (_dir, mut s, q, sink) = setup();
    s.cfg.t0_mono_ns -= 10_000_000_000; // 会議の開始から10秒後に表示を始める
    let browser = TrackKind::Browser;
    chunk(&mut s, browser, 9000, 600, 2000);
    let since = s.caption_boundary(Some("ja-JP".into()));
    // ヘルパーから遅れて届いた、開始をまたぐ音声から始まる。
    let t = since - 100;
    for i in 0..100 {
        chunk(&mut s, browser, t + i * 100, 100, 2000);
    }
    chunk(&mut s, browser, t + 10_000, 450, 0);
    let rows = q.db.claim_segments(EngineId::Mac, clock::wall_ms(), 10).unwrap();
    assert_eq!(rows.len(), 4);
    for (i, row) in rows.iter().enumerate() {
        q.complete(row, "English speech", "test").unwrap();
        let last = sink.named("utterance").pop().unwrap();
        assert_eq!(last["captionEligible"] == true, i > 0, "{}..{}", row.start_ms - since, row.end_ms - since);
    }
    s.stop();
}

// 送信待ちだった、開始までに終わった発話は出さない。
#[test]
fn delayed_speech_ending_before_begin_is_excluded() {
    let (_dir, mut s, q, sink) = setup();
    s.cfg.t0_mono_ns -= 10_000_000_000;
    let since = s.caption_boundary(Some("ja-JP".into()));
    chunk(&mut s, TrackKind::Browser, since - 2000, 600, 2000);
    chunk(&mut s, TrackKind::Browser, since - 1400, 420, 0);
    let rows = q.db.claim_segments(EngineId::Mac, clock::wall_ms(), 10).unwrap();
    assert_eq!(rows.len(), 1);
    q.complete(&rows[0], "old", "test").unwrap();
    assert!(sink.named("utterance").pop().unwrap().get("captionEligible").is_none());
    s.stop();
}

#[test]
fn resume_revokes_pending_segments_and_restores_normal_segmentation() {
    let (_dir, mut s, q, sink) = setup();
    let t = s.caption_boundary(Some("en-US".into()));
    for k in [TrackKind::Mic, TrackKind::Browser] {
        chunk(&mut s, k, t, 600, 1000);
        chunk(&mut s, k, t + 600, 420, 0);
    }
    s.caption_boundary(Some("ja-JP".into()));
    let rows = q.db.claim_segments(EngineId::Mac, clock::wall_ms(), 10).unwrap();
    assert_eq!(rows.len(), 2);
    for row in &rows {
        assert_eq!(
            row.asr_locale.as_deref(),
            Some(if row.track == TrackKind::Mic { "en-US" } else { "ja-JP" })
        );
        q.complete(row, "old", "test").unwrap();
    }
    assert!(sink.named("utterance").iter().all(|u| u.get("captionEligible").is_none()));
    s.caption_boundary(None);
    chunk(&mut s, TrackKind::Mic, t + 1020, 4800, 1000);
    chunk(&mut s, TrackKind::Mic, t + 5820, 420, 0);
    assert_eq!(q.db.pending_count("m").unwrap(), 0);
    chunk(&mut s, TrackKind::Mic, t + 6240, 180, 0);
    assert_eq!(q.db.pending_count("m").unwrap(), 1);
    s.stop();
}

#[tokio::test]
async fn retry_uses_saved_locale_and_old_database_uses_current_locale() {
    use crate::engine::{BoxFut, Engine, EngineError, Transcript};
    use std::path::Path;
    use std::time::Duration;
    // 旧版の行は言語列がない。テスト用DBのみを旧形式にしてから開き直す。
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("old.db");
    let db = Db::open(&path).unwrap();
    db.create_meeting("m", "移行テスト", None, &clock::utc_now(), 0).unwrap();
    drop(db);
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch("ALTER TABLE segments DROP COLUMN asr_locale;").unwrap();
    conn.execute(
        "INSERT INTO segments (id,meeting_id,run_id,track,start_ms,end_ms,wav_path,engine,state)
     VALUES ('old','m','r','mic',0,500,?1,'mac','queued')",
        [dir.path().join("old.wav").to_string_lossy()],
    )
    .unwrap();
    drop(conn);
    let db = Db::open(&path).unwrap();
    let mut row = db.segment("old").unwrap().unwrap();
    assert_eq!(row.asr_locale, None);
    row.id = "retry".into();
    row.track = TrackKind::Browser;
    row.asr_locale = Some("en-US".into());
    row.wav_path = dir.path().join("retry.wav").to_string_lossy().into();
    db.insert_segment(&row).unwrap();
    db.segment_retry("retry", "synthetic", 0).unwrap();

    struct LocaleEngine;
    impl Engine for LocaleEngine {
        fn transcribe<'a>(&'a self, _: &'a Path, locale: &'a str) -> BoxFut<'a, Result<Transcript, EngineError>> {
            Box::pin(async move {
                Ok(Transcript {
                    text: locale.to_owned(),
                    engine: "test".into(),
                })
            })
        }
    }
    let sink = Arc::new(RecordingSink::default());
    let q = Queue::new(db, sink.clone(), Notices::new(sink.clone()), Default::default());
    q.set_engine(EngineId::Mac, Some(Arc::new(LocaleEngine)));
    q.allow_caption("retry", TrackKind::Browser);
    q.pump();
    tokio::time::timeout(Duration::from_secs(2), async {
        while sink.named("utterance").len() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let events = sink.named("utterance");
    assert!(events.iter().all(|ev| ev.get("captionEligible").is_none()));
    assert!(events.iter().any(|ev| ev["id"] == "retry" && ev["text"] == "en-US"));
    assert!(events.iter().any(|ev| ev["id"] == "old" && ev["text"] == "ja-JP"));
}
