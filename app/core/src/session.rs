//! 文字起こしの1回ぶん：系統ごとの音声を受けて、保存・区切り・キュー投入をする（設計書 4.4、5.1）
use crate::audio::{write_wav, ChunkWriter};
use crate::clock;
use crate::db::{Db, SegmentRow};
use crate::events::Sink;
use crate::model::*;
use crate::notices::Notices;
use crate::silence::{SilenceAlert, SilenceWatch};
use crate::vad::{rms, Segmenter, VadConfig, VadEvent, VoiceDetector, WebRtcDetector};
use serde_json::json;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Notify;
mod enhanced;
pub use enhanced::Switch;

#[derive(Debug, Clone)]
pub struct AudioChunk {
    pub track: TrackKind,
    pub mono_ns: i64,
    pub pcm: Vec<i16>,
}

pub enum SessionMsg {
    Chunk(AudioChunk),
    Speechmatics(Switch),
    /// 自分のマイクをミュートする（true）・戻す（false）。ミュート中のマイクの音は無音として扱う（字幕にも録音にも入れない）
    MicMuted(bool),
    Stop(tokio::sync::oneshot::Sender<Vec<(TrackKind, Vec<PathBuf>)>>),
}

pub struct SessionConfig {
    pub meeting_id: String,
    pub run_id: String,
    pub t0_mono_ns: i64,
    pub engine: Arc<std::sync::RwLock<EngineId>>,
    pub meeting_dir: PathBuf,
    pub vad: VadConfig,
    pub detector: fn() -> Box<dyn VoiceDetector>,
}

pub fn default_detector() -> Box<dyn VoiceDetector> {
    Box::new(WebRtcDetector::new())
}

struct Track {
    seg: Segmenter,
    writer: ChunkWriter,
    /// 区切り器の 0ms が、会議内の何 ms か
    anchor_ms: i64,
    /// 次に来るはずの塊の時刻
    expected_ns: i64,
    level: f32,
}

/// 塊の間がこれ以上空いたら、無音で埋める
const GAP_FILL_NS: i64 = 300_000_000;
/// これ以上空いたら（スリープなど）、無音で埋めずに区切り直す
const GAP_RESET_NS: i64 = 60_000_000_000;

pub struct Session {
    cfg: SessionConfig,
    db: Db,
    sink: Sink,
    queue: Arc<Notify>,
    tracks: HashMap<TrackKind, Track>,
    last_levels_ns: i64,
    silence: SilenceWatch,
    mic_muted: bool,
    enhanced: Option<enhanced::Live>,
    switch_count: u64,
    notices: Option<Notices>,
}

impl Session {
    pub fn new(cfg: SessionConfig, db: Db, sink: Sink, queue: Arc<Notify>) -> Self {
        Session { cfg, db, sink, queue, tracks: HashMap::new(), last_levels_ns: 0, silence: SilenceWatch::new(), mic_muted: false, enhanced: None, switch_count: 0, notices: None }
    }

    /// 録音中の無音を知らせる先（17.1）。なければ知らせない
    pub fn set_notices(&mut self, n: Notices) {
        self.notices = Some(n);
    }

    fn silence_notice(&self, a: SilenceAlert, on: bool) {
        let Some(n) = &self.notices else { return };
        let mid = Some(self.cfg.meeting_id.as_str());
        let kind = match a {
            SilenceAlert::MicZero => "silence_mic",
            SilenceAlert::AllQuiet => "silence_all",
        };
        if !on {
            n.clear(kind, mid);
            return;
        }
        crate::alog!("silence: {kind} meeting={}", self.cfg.meeting_id);
        match a {
            SilenceAlert::MicZero => n.raise(kind, mid, "マイクの音が届いていません", "15秒以上、マイクからまったく音が来ていません。マイクのミュート、選ばれているマイク（設定）を確かめてください。録音は続けています。", &[("open_settings", "設定を開く"), ("dismiss", "閉じる")]),
            SilenceAlert::AllQuiet => n.raise(kind, mid, "音が入っていません", "1分半のあいだ、自分の声も相手の声も入っていません。会議の音が出ているか、マイクとブラウザの音を確かめてください。録音は続けています。", &[("open_meeting", "会議を開く"), ("dismiss", "閉じる")]),
        };
    }

    fn tmp_dir(&self) -> PathBuf {
        self.cfg.meeting_dir.join("tmp")
    }

    pub fn handle(&mut self, mut c: AudioChunk) {
        let muted = self.mic_muted && c.track == TrackKind::Mic;
        if muted {
            c.pcm.iter_mut().for_each(|x| *x = 0);
        }
        let meeting_ms = clock::meeting_ms(self.cfg.t0_mono_ns, c.mono_ns);
        // 録音に使うのと同じ、ミュート適用後の音声だけを流す。
        self.feed_enhanced(&c, meeting_ms);
        let dur_ns = (c.pcm.len() as i64) * 1_000_000_000 / 16_000;
        if !self.tracks.contains_key(&c.track) {
            let writer = match ChunkWriter::new(&self.tmp_dir(), &format!("{}-{}", c.track.as_str(), self.cfg.run_id)) {
                Ok(w) => w,
                Err(e) => {
                    crate::alog!("chunk writer: {e}");
                    return;
                }
            };
            self.tracks.insert(
                c.track,
                Track { seg: Segmenter::new((self.cfg.detector)(), self.cfg.vad.clone()), writer, anchor_ms: meeting_ms, expected_ns: c.mono_ns, level: 0.0 },
            );
        }
        // 区間の時刻は「区切り器の 0ms からの ms」なので、その時点の anchor を足して会議内の時刻にする
        let mut events: Vec<VadEvent> = vec![];
        let mut gap_record: Option<(i64, i64)> = None;
        {
            let t = self.tracks.get_mut(&c.track).unwrap();
            let gap = c.mono_ns - t.expected_ns;
            if gap > GAP_RESET_NS {
                gap_record = Some((clock::meeting_ms(self.cfg.t0_mono_ns, t.expected_ns), meeting_ms));
                let old_anchor = t.anchor_ms;
                events.extend(t.seg.flush().into_iter().map(|e| anchored(e, old_anchor)));
                // 区切り直し：以後の区間は新しい基準から数える
                t.seg = Segmenter::new((self.cfg.detector)(), self.cfg.vad.clone());
                t.anchor_ms = meeting_ms;
            } else if gap > GAP_FILL_NS {
                let ms = gap / 1_000_000;
                let a = t.anchor_ms;
                events.extend(t.seg.push_silence_ms(ms).into_iter().map(|e| anchored(e, a)));
                let _ = t.writer.write(&vec![0i16; (ms as usize) * 16]);
            }
            t.expected_ns = c.mono_ns + dur_ns;
            let _ = t.writer.write(&c.pcm);
            t.level = (rms(&c.pcm) * 4.0).min(1.0);
            let a = t.anchor_ms;
            events.extend(t.seg.push(&c.pcm).into_iter().map(|e| anchored(e, a)));
        }
        for e in events {
            self.on_vad(c.track, e);
        }
        // ミュート中のマイクは「音が届いていない」の見張りに入れない
        if !muted {
            for (a, on) in self.silence.push(c.track, c.mono_ns, &c.pcm) {
                self.silence_notice(a, on);
            }
        }
        if let Some((a, b)) = gap_record {
            // スリープなどで途切れた：字幕に「中断」と出せるよう記録する
            if let Ok(g) = self.db.add_gap(&self.cfg.meeting_id, a, b) {
                self.sink.emit("gap", json!({"meetingId": self.cfg.meeting_id, "gap": g}));
            }
        }
        if c.mono_ns - self.last_levels_ns >= 100_000_000 {
            self.last_levels_ns = c.mono_ns;
            let lv = |k| self.tracks.get(&k).map(|t| t.level).unwrap_or(0.0);
            self.sink.emit("levels", json!({"meetingId": self.cfg.meeting_id, "mic": lv(TrackKind::Mic), "browser": lv(TrackKind::Browser)}));
        }
    }

    fn on_vad(&mut self, track: TrackKind, e: VadEvent) {
        match e {
            VadEvent::SpeechStart => {
                self.sink.emit("speaking", json!({"meetingId": self.cfg.meeting_id, "speaker": track.speaker(), "active": true}));
            }
            VadEvent::SpeechEnd => {
                self.sink.emit("speaking", json!({"meetingId": self.cfg.meeting_id, "speaker": track.speaker(), "active": false}));
            }
            VadEvent::Segment { start_ms, end_ms, samples } => {
                if self.enhanced.is_some() { return; }
                let id = clock::new_id();
                let path = self.tmp_dir().join(format!("seg-{id}.wav"));
                // 区間の音声を先にディスクへ書いてからキューに入れる（落ちても失わない）
                if let Err(e) = write_wav(&path, &samples) {
                    crate::alog!("segment wav: {e}");
                    return;
                }
                let row = SegmentRow {
                    id,
                    meeting_id: self.cfg.meeting_id.clone(),
                    run_id: self.cfg.run_id.clone(),
                    track,
                    start_ms,
                    end_ms,
                    wav_path: path.to_string_lossy().into(),
                    engine: *self.cfg.engine.read().unwrap(),
                    state: "queued".into(),
                    attempts: 0,
                    last_error: None,
                };
                if let Err(e) = self.db.insert_segment(&row) {
                    crate::alog!("insert segment: {e}");
                    return;
                }
                if let Ok(n) = self.db.pending_count(&self.cfg.meeting_id) {
                    self.sink.emit("queue", json!({"meetingId": self.cfg.meeting_id, "pending": n}));
                }
                self.queue.notify_one();
            }
        }
    }

    /// 停止：話し中の区間を閉じ、5分ごとの WAV のパスを返す
    pub fn stop(&mut self) -> Vec<(TrackKind, Vec<PathBuf>)> {
        self.end_enhanced(None);
        self.silence_notice(SilenceAlert::MicZero, false);
        self.silence_notice(SilenceAlert::AllQuiet, false);
        let mut out = vec![];
        let kinds: Vec<TrackKind> = self.tracks.keys().copied().collect();
        for k in kinds {
            let (evs, anchor) = {
                let t = self.tracks.get_mut(&k).unwrap();
                (t.seg.flush(), t.anchor_ms)
            };
            for e in evs {
                self.on_vad(k, anchored(e, anchor));
            }
            let t = self.tracks.get_mut(&k).unwrap();
            out.push((k, t.writer.finish().unwrap_or_default()));
        }
        out
    }
}

fn anchored(e: VadEvent, anchor_ms: i64) -> VadEvent {
    match e {
        VadEvent::Segment { start_ms, end_ms, samples } => VadEvent::Segment { start_ms: start_ms + anchor_ms, end_ms: end_ms + anchor_ms, samples },
        other => other,
    }
}

/// セッションを専用スレッドで動かす
pub fn spawn(mut s: Session) -> std::sync::mpsc::Sender<SessionMsg> {
    let (tx, rx) = std::sync::mpsc::channel::<SessionMsg>();
    std::thread::Builder::new()
        .name("myrec-session".into())
        .spawn(move || {
            while let Ok(m) = rx.recv() {
                match m {
                    SessionMsg::Chunk(c) => s.handle(c),
                    SessionMsg::Speechmatics(command) => s.switch_enhanced(command),
                    SessionMsg::MicMuted(on) => {
                        s.mic_muted = on;
                        if on {
                            s.silence_notice(SilenceAlert::MicZero, false);
                        }
                    }
                    SessionMsg::Stop(reply) => {
                        let files = s.stop();
                        let _ = reply.send(files);
                        break;
                    }
                }
            }
        })
        .expect("spawn session thread");
    tx
}

#[cfg(test)]
mod enhanced_tests;
