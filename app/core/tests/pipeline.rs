//! 結合試験：音声 → VAD → 区間 → 送信キュー → エンジン → 発言（設計書 15章の自動試験）
use myrec_core::audio::{read_wav_16k_mono, write_wav};
use myrec_core::engine::{EngineError, FakeEngine, Transcript};
use myrec_core::events::RecordingSink;
use myrec_core::model::*;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

const SPEECH: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../spikes/speech/audio");

fn s(n: &str) -> Vec<i16> {
    read_wav_16k_mono(&Path::new(SPEECH).join(format!("{n}.wav"))).unwrap()
}
fn silence(ms: usize) -> Vec<i16> {
    vec![0; ms * 16]
}
fn cat(parts: &[Vec<i16>]) -> Vec<i16> {
    parts.concat()
}

/// 区間の長さ（0.25秒単位）を文字にする偽エンジン。同じ音声なら同じ文字になる
fn duration_text(p: &Path) -> String {
    const S: [&str; 7] = [
        "発言の長さで決まる文です。見積もりは金曜に送ります",
        "テスト環境の更新は昨日終わりました",
        "リリース日は予定どおりで進めましょう",
        "採用面接の日程調整をお願いしています",
        "サーバーの費用が先月より増えています",
        "デザインの修正案を三つ用意しました",
        "先方の担当者が変わったので注意してください",
    ];
    let n = hound::WavReader::open(p).map(|r| r.len()).unwrap_or(0);
    S[((n as f64 / 8000.0).round() as usize) % S.len()].to_string()
}

async fn core(dir: &Path) -> (Arc<Core>, RecordingSink) {
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: dir.to_path_buf(), helper_exe: None, secrets: Secrets::files(dir.join("secrets")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    (c, sink)
}

fn fake_ok() -> Arc<FakeEngine> {
    Arc::new(FakeEngine { f: Box::new(|p| Ok(Transcript { text: duration_text(p), engine: "fake".into() })) })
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

fn write_tracks(dir: &Path, mic: &[i16], browser: &[i16]) -> Vec<(TrackKind, PathBuf)> {
    let m = dir.join("in-mic.wav");
    let b = dir.join("in-browser.wav");
    write_wav(&m, mic).unwrap();
    write_wav(&b, browser).unwrap();
    vec![(TrackKind::Mic, m), (TrackKind::Browser, b)]
}

#[tokio::test(flavor = "multi_thread")]
async fn two_tracks_are_segmented_ordered_and_not_duplicated() {
    let d = tempfile::tempdir().unwrap();
    let (c, sink) = core(d.path()).await;
    c.queue.set_engine(EngineId::Mac, Some(fake_ok()));
    // 会話：ブラウザ s01 → 自分 s04 → ブラウザ s03 → 自分 s07
    let a = s("s01");
    let b = s("s04");
    let x = s("s03");
    let y = s("s07");
    let gap = 1500;
    let t_a = 500;
    let t_b = t_a + a.len() / 16 + gap;
    let t_x = t_b + b.len() / 16 + gap;
    let t_y = t_x + x.len() / 16 + gap;
    let browser = cat(&[silence(t_a), a.clone(), silence(t_x - t_a - a.len() / 16), x.clone(), silence(3000)]);
    let mic = cat(&[silence(t_b), b.clone(), silence(t_y - t_b - b.len() / 16), y.clone(), silence(3000)]);
    let m = c.create_meeting(Some("試験"), None).unwrap();
    c.start_transcription_from_files(&m.id, Some(EngineId::Mac), write_tracks(d.path(), &mic, &browser), 0.0).await.unwrap();
    c.wait_feeder().await;
    c.stop_transcription(&m.id).await.unwrap();
    let changed = || sink.named("meeting_changed").iter().filter(|v| v["meetingId"] == m.id.as_str()).count();
    let changed_at_stop = changed();
    assert!(wait_until(|| c.db.pending_count(&m.id).unwrap() == 0, 10).await, "queue drained");
    let us = c.db.utterances(&m.id).unwrap();
    let speakers: Vec<Speaker> = us.iter().map(|u| u.speaker).collect();
    assert_eq!(speakers, vec![Speaker::Browser, Speaker::Me, Speaker::Browser, Speaker::Me], "{us:#?}");
    // 区間の時刻が、音声を置いた位置と合っている（±400ms）
    for (u, t) in us.iter().zip([t_a, t_b, t_x, t_y]) {
        assert!((u.start_ms - t as i64).abs() <= 400, "start {} vs {}", u.start_ms, t);
    }
    // 画面への事件
    assert_eq!(sink.named("utterance").len(), 4);
    assert!(sink.named("speaking").iter().any(|v| v["active"] == true));
    assert!(!sink.named("levels").is_empty());
    // 区間の WAV は確定後に消える
    let tmp = c.meeting_dir(&m.id).join("tmp");
    let segs = std::fs::read_dir(&tmp).map(|r| r.filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().starts_with("seg-")).count()).unwrap_or(0);
    assert_eq!(segs, 0);
    // 停止後に手元の音声がまとまる
    assert!(
        wait_until(
            || {
                let runs = c.db.tracks_of_meeting(&m.id).unwrap();
                runs.iter().all(|(_, _, p)| p.as_deref().is_some_and(|p| Path::new(p).exists()))
            },
            20
        )
        .await,
        "track audio finalized"
    );
    // 音声がまとまったら、開いている詳細の画面にも知らせる（再生のバーを出すため）
    assert!(wait_until(|| changed() > changed_at_stop, 5).await, "meeting_changed after audio is attached");

    // 同じ区間をもう一度確定しても（再送・復旧の想定）1行のまま
    let u0 = us[0].clone();
    let seg = c.db.segment(&u0.id).unwrap().unwrap();
    std::fs::create_dir_all(Path::new(&seg.wav_path).parent().unwrap()).unwrap();
    c.queue.complete(&seg, "まったく別の文になりました", "fake").unwrap();
    assert_eq!(c.db.utterances(&m.id).unwrap().len(), 4);
    // 検索
    let probe: String = us[1].text.chars().take(5).collect();
    assert_eq!(c.list_meetings(Some(&probe)).unwrap().len(), 1, "full-text search for {probe}");
    let short: String = us[1].text.chars().take(2).collect();
    assert_eq!(c.list_meetings(Some(&short)).unwrap().len(), 1, "short search for {short}");
    assert_eq!(c.list_meetings(Some("存在しない言葉")).unwrap().len(), 0);
    assert_eq!(c.list_meetings(Some("試験")).unwrap().len(), 1);
    // 書き出し
    let txt = c.export_meeting(&m.id, "txt").unwrap();
    assert_eq!(txt.lines().count(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn retryable_errors_are_retried_once_then_succeed() {
    let d = tempfile::tempdir().unwrap();
    let (c, _sink) = core(d.path()).await;
    let calls = Arc::new(AtomicUsize::new(0));
    let c2 = calls.clone();
    c.queue.set_engine(
        EngineId::Mac,
        Some(Arc::new(FakeEngine {
            f: Box::new(move |p| {
                if c2.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err(EngineError::Retryable { message: "network".into(), retry_after: Some(Duration::from_millis(100)) })
                } else {
                    Ok(Transcript { text: duration_text(p), engine: "fake".into() })
                }
            }),
        })),
    );
    let m = c.create_meeting(None, None).unwrap();
    let mic = cat(&[silence(300), s("s02"), silence(2000)]);
    c.start_transcription_from_files(&m.id, None, vec![(TrackKind::Mic, { let p = d.path().join("m.wav"); write_wav(&p, &mic).unwrap(); p })], 0.0).await.unwrap();
    c.wait_feeder().await;
    c.stop_transcription(&m.id).await.unwrap();
    assert!(wait_until(|| c.db.utterances(&m.id).unwrap().len() == 1, 10).await);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn fatal_mac_error_holds_segments_and_falls_back_to_openai() {
    let d = tempfile::tempdir().unwrap();
    let (c, sink) = core(d.path()).await;
    c.queue.set_engine(EngineId::Mac, Some(Arc::new(FakeEngine { f: Box::new(|_| Err(EngineError::Fatal { message: "not authorized".into() })) })));
    let m = c.create_meeting(None, None).unwrap();
    let mic = cat(&[silence(300), s("s02"), silence(2000)]);
    let p = d.path().join("m.wav");
    write_wav(&p, &mic).unwrap();
    c.start_transcription_from_files(&m.id, None, vec![(TrackKind::Mic, p)], 0.0).await.unwrap();
    c.wait_feeder().await;
    c.stop_transcription(&m.id).await.unwrap();
    assert!(wait_until(|| c.list_notices().iter().any(|n| n.kind == "engine_unavailable"), 10).await, "notice raised");
    assert_eq!(c.db.pending_count(&m.id).unwrap(), 1, "segment kept (held)");
    assert!(c.db.utterances(&m.id).unwrap().is_empty());
    // 利用者が「OpenAI で続ける」を押す
    c.queue.set_engine(EngineId::Openai, Some(Arc::new(FakeEngine { f: Box::new(|p| Ok(Transcript { text: duration_text(p), engine: "openai".into() })) })));
    let nid = c.list_notices().iter().find(|n| n.kind == "engine_unavailable").unwrap().id.clone();
    c.notice_action(&nid, "use_openai").await.unwrap();
    assert!(wait_until(|| c.db.utterances(&m.id).unwrap().len() == 1, 10).await);
    assert_eq!(c.db.utterances(&m.id).unwrap()[0].engine, "openai");
    assert!(sink.named("notice").iter().any(|v| v["kind"] == "dismissed"));
}

#[tokio::test(flavor = "multi_thread")]
async fn echo_on_mic_is_hidden() {
    let d = tempfile::tempdir().unwrap();
    let (c, _sink) = core(d.path()).await;
    c.queue.set_engine(EngineId::Mac, Some(fake_ok()));
    let m = c.create_meeting(None, None).unwrap();
    let a = s("s05");
    // マイクには、ブラウザの音が小さく遅れて入る（スピーカーからの回り込み）
    let echo: Vec<i16> = a.iter().map(|x| x / 3).collect();
    let browser = cat(&[silence(500), a.clone(), silence(2000)]);
    let mic = cat(&[silence(560), echo, silence(1940)]);
    c.start_transcription_from_files(&m.id, None, write_tracks(d.path(), &mic, &browser), 0.0).await.unwrap();
    c.wait_feeder().await;
    c.stop_transcription(&m.id).await.unwrap();
    // s05 は2文（間に無音）なので、系統ごとに2区間になる
    let ok = wait_until(|| c.db.pending_count(&m.id).unwrap() == 0 && c.db.utterances(&m.id).unwrap().len() == 4, 10).await;
    assert!(ok, "utterances={:#?}", c.db.utterances(&m.id).unwrap());
    let us = c.db.utterances(&m.id).unwrap();
    assert!(us.iter().filter(|u| u.speaker == Speaker::Me).all(|u| u.hidden), "mic echo hidden: {us:#?}");
    assert!(us.iter().filter(|u| u.speaker == Speaker::Browser).all(|u| !u.hidden));
    // 書き出しにも出ない
    assert_eq!(c.export_meeting(&m.id, "txt").unwrap().lines().count(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn crash_recovery_finishes_meeting_and_sends_leftover_segments() {
    let d = tempfile::tempdir().unwrap();
    let meeting_id;
    {
        // 1回目：取得中に落ちた状態を作る（エンジンなし → 区間はキューに残る）
        let (c, _sink) = core(d.path()).await;
        let m = c.create_meeting(Some("落ちる会議"), None).unwrap();
        meeting_id = m.id.clone();
        let mic = cat(&[silence(300), s("s02"), silence(1000), s("s03"), silence(2000)]);
        let p = d.path().join("m.wav");
        write_wav(&p, &mic).unwrap();
        c.queue.set_engine(EngineId::Mac, Some(Arc::new(FakeEngine { f: Box::new(|_| Err(EngineError::Retryable { message: "offline".into(), retry_after: Some(Duration::from_secs(3600)) })) })));
        c.start_transcription_from_files(&m.id, None, vec![(TrackKind::Mic, p)], 0.0).await.unwrap();
        c.wait_feeder().await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        // stop を呼ばずに終わる（強制終了の想定）
        assert_eq!(c.db.meeting(&m.id).unwrap().unwrap().meeting.status, MeetingStatus::Active);
    }
    // 2回目の起動：復旧
    let (c, _sink) = core(d.path()).await;
    let row = c.db.meeting(&meeting_id).unwrap().unwrap();
    assert_eq!(row.meeting.status, MeetingStatus::Ended);
    assert!(row.meeting.ended_at.is_some());
    let n = c.list_notices();
    assert!(n.iter().any(|n| n.kind == "recovered" && n.body.contains("2件")), "{n:#?}");
    // 5分ごとの WAV が1つにまとまっている
    let tracks = c.db.tracks_of_meeting(&meeting_id).unwrap();
    assert!(tracks.iter().any(|(_, k, p)| *k == TrackKind::Mic && p.as_deref().is_some_and(|p| Path::new(p).exists())), "{tracks:?}");
    // 残っていた区間は、エンジンが使えるようになったら送られる（待ち時間を消してから）
    c.db.release_held(None, EngineId::Mac).unwrap();
    c.queue.set_engine(EngineId::Mac, Some(fake_ok()));
    // next_try_at が先なので、直接キューに戻す
    for _ in 0..1 {
        let _ = c.db.requeue_sending();
    }
    reset_next_try(&c, &meeting_id);
    assert!(wait_until(|| c.db.utterances(&meeting_id).unwrap().len() == 2, 10).await, "leftover segments transcribed");
}

fn reset_next_try(c: &Core, meeting_id: &str) {
    // 試験用：再送待ちの時刻を今にする
    let conn = rusqlite::Connection::open(c.data_dir.join("myrec.db")).unwrap();
    conn.execute("UPDATE segments SET next_try_at=0 WHERE meeting_id=?", [meeting_id]).unwrap();
    c.queue.notify.notify_one();
}

#[tokio::test(flavor = "multi_thread")]
async fn one_capture_at_a_time_and_edit_keeps_revision() {
    let d = tempfile::tempdir().unwrap();
    let (c, _sink) = core(d.path()).await;
    c.queue.set_engine(EngineId::Mac, Some(fake_ok()));
    let m1 = c.create_meeting(None, None).unwrap();
    let m2 = c.create_meeting(None, None).unwrap();
    let mic = cat(&[silence(300), s("s01"), silence(2000)]);
    let p = d.path().join("m.wav");
    write_wav(&p, &mic).unwrap();
    c.start_transcription_from_files(&m1.id, None, vec![(TrackKind::Mic, p.clone())], 0.0).await.unwrap();
    let e = c.start_transcription_from_files(&m2.id, None, vec![(TrackKind::Mic, p)], 0.0).await.unwrap_err();
    assert!(e.to_string().contains("別の会議"));
    c.wait_feeder().await;
    c.stop_transcription(&m1.id).await.unwrap();
    assert!(wait_until(|| c.db.utterances(&m1.id).unwrap().len() == 1, 10).await);
    let u = &c.db.utterances(&m1.id).unwrap()[0];
    let e = c.update_utterance(&u.id, "では今週の進捗から順番にお願いします。").unwrap();
    assert_eq!(e.revision, 1);
    // 手直し後に同じ区間の結果が届いても、手直しを上書きしない
    let seg = c.db.segment(&u.id).unwrap().unwrap();
    c.queue.complete(&seg, "上書きされては困る", "fake").unwrap();
    assert_eq!(c.db.utterance(&u.id).unwrap().unwrap().text, "では今週の進捗から順番にお願いします。");
    // OpenAI はキーがなければ開始できない
    let e = c.start_transcription_from_files(&m2.id, Some(EngineId::Openai), vec![], 0.0).await.unwrap_err();
    assert!(e.to_string().contains("API キー"));
}

#[tokio::test(flavor = "multi_thread")]
async fn shutdown_while_recording_keeps_audio_attached() {
    let d = tempfile::tempdir().unwrap();
    let (c, _sink) = core(d.path()).await;
    let m = c.create_meeting(Some("⌘Q の会議"), None).unwrap();
    let mic = cat(&[silence(300), s("s02"), silence(1500)]);
    let p = d.path().join("m.wav");
    write_wav(&p, &mic).unwrap();
    c.queue.set_engine(EngineId::Mac, Some(Arc::new(FakeEngine { f: Box::new(|_| Ok(myrec_core::engine::Transcript { text: "はい".into(), engine: "mac_fake".into() })) })));
    c.start_transcription_from_files(&m.id, None, vec![(TrackKind::Mic, p)], 0.0).await.unwrap();
    c.wait_feeder().await;
    // 記録中のまま終了する（⌘Q）。戻ってきた時点で、録音が会議に付いている
    c.shutdown().await;
    let tracks = c.db.tracks_of_meeting(&m.id).unwrap();
    assert!(tracks.iter().any(|(_, k, p)| *k == TrackKind::Mic && p.as_deref().is_some_and(|p| Path::new(p).exists())), "{tracks:?}");
    assert_eq!(c.db.meeting(&m.id).unwrap().unwrap().meeting.status, MeetingStatus::Ended);
    // 画面に渡す会議の中身に、録音の場所が入っている（これがないと、再生ボタンが出ない）
    let d = c.get_meeting(&m.id).unwrap();
    let t = d.runs[0].tracks.iter().find(|t| t.kind == TrackKind::Mic).unwrap();
    assert!(t.audio_path.as_deref().is_some_and(|p| Path::new(p).exists()), "{:?}", d.runs);
    // ファイルが消えたら（自動削除など）、ないものとして返す
    std::fs::remove_file(t.audio_path.as_ref().unwrap()).unwrap();
    assert!(c.get_meeting(&m.id).unwrap().runs[0].tracks.iter().all(|t| t.audio_path.is_none()));
}

#[tokio::test(flavor = "multi_thread")]
async fn startup_repairs_audio_left_unmerged_by_an_older_version() {
    let d = tempfile::tempdir().unwrap();
    let id;
    {
        let (c, _sink) = core(d.path()).await;
        let m = c.create_meeting(Some("前の版で ⌘Q した会議"), None).unwrap();
        id = m.id.clone();
        let mic = cat(&[silence(300), s("s02"), silence(1500)]);
        let p = d.path().join("m.wav");
        write_wav(&p, &mic).unwrap();
        c.queue.set_engine(EngineId::Mac, Some(Arc::new(FakeEngine { f: Box::new(|_| Ok(myrec_core::engine::Transcript { text: "はい".into(), engine: "mac_fake".into() })) })));
        c.start_transcription_from_files(&m.id, None, vec![(TrackKind::Mic, p)], 0.0).await.unwrap();
        c.wait_feeder().await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        // 前の版の動き：回と会議は終わりにしたが、音声をまとめる前にアプリが終わった
        for run in c.db.open_runs(&id).unwrap() {
            c.db.set_run_state(&run, RunState::Stopped, Some(3000)).unwrap();
        }
        c.db.set_meeting_status(&id, MeetingStatus::Ended, Some("2026-11-29T10:00:00.000Z")).unwrap();
        assert!(c.db.tracks_of_meeting(&id).unwrap().iter().all(|(_, _, p)| p.is_none()));
    }
    let (c, _sink) = core(d.path()).await;
    let mut ok = false;
    for _ in 0..100 {
        let t = c.db.tracks_of_meeting(&id).unwrap();
        if t.iter().any(|(_, k, p)| *k == TrackKind::Mic && p.as_deref().is_some_and(|p| Path::new(p).exists())) {
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(ok, "起動時に、まとめ損ねた音声が会議に付く");
    assert!(!c.list_notices().iter().any(|n| n.kind == "recovered"));
}
