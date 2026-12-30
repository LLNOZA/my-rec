//! 音声チャンクと切り替え指示を同じ列で処理し、切り替え前の音を外部へ送らない。
use super::*;
use crate::queue::Queue;
use crate::speechmatics::{Caption, Stream};
use std::collections::VecDeque;
use std::sync::{
    OnceLock,
    atomic::{AtomicI64, Ordering},
    mpsc,
};
use std::time::{Duration, Instant};
use tokio::{runtime::Handle, sync::oneshot};

type Tx = mpsc::Sender<SessionMsg>;
type Ready = ((Stream, Stream), Arc<Queue>, Handle);

pub struct Switch(Command);
enum Command {
    Status(oneshot::Sender<bool>),
    Change(Option<Box<Ready>>, Tx, oneshot::Sender<()>),
    Failed(u64, String),
    AccountChanged,
}
impl Switch {
    pub(crate) fn account_changed(tx: &Tx) {
        let _ = tx.send(SessionMsg::Speechmatics(Self(Command::AccountChanged)));
    }
    pub(crate) async fn status(tx: &Tx) -> Option<bool> {
        let (reply, rx) = oneshot::channel();
        tx.send(SessionMsg::Speechmatics(Self(Command::Status(reply))))
            .ok()?;
        rx.await.ok()
    }
    pub(crate) async fn change(tx: &Tx, ready: Option<Ready>) -> anyhow::Result<()> {
        let (reply, rx) = oneshot::channel();
        tx.send(SessionMsg::Speechmatics(Self(Command::Change(
            ready.map(Box::new),
            tx.clone(),
            reply,
        ))))
        .map_err(|_| anyhow::anyhow!("記録は停止しています"))?;
        Ok(rx.await?)
    }
}

pub(super) struct Live {
    tracks: HashMap<TrackKind, Pipe>,
}

// 接続が切れたときだけ未確定部分を元のエンジンで処理する。直近30秒を超えて音を保持しない。
const TAIL: usize = 30 * 16000;
struct Pipe {
    audio: Option<tokio::sync::mpsc::Sender<Vec<i16>>>,
    base: Arc<OnceLock<i64>>,
    confirmed: Arc<AtomicI64>,
    tail: VecDeque<i16>,
    sent: usize,
    done: mpsc::Receiver<Result<(), String>>,
    worker: tokio::task::JoinHandle<()>,
}

impl Pipe {
    fn new(
        stream: Stream,
        track: TrackKind,
        mid: String,
        queue: Arc<Queue>,
        tx: Tx,
        generation: u64,
        runtime: &Handle,
    ) -> Self {
        let (audio, rx) = tokio::sync::mpsc::channel(128);
        let (complete, done) = mpsc::channel();
        let base = Arc::new(OnceLock::new());
        let anchor = base.clone();
        let confirmed = Arc::new(AtomicI64::new(0));
        let last = confirmed.clone();
        let worker = runtime.spawn(async move {
            let mut save_failed = false;
            let mut result = stream
                .run(rx, |c: Caption| {
                    let Some(&offset) = anchor.get() else { return };
                    let label = if track == TrackKind::Browser {
                        c.speaker.as_deref().map(|s| {
                            let n = s.trim_start_matches('S');
                            if generation == 1 {
                                format!("相手 {n}")
                            } else {
                                format!("相手 {generation}-{n}")
                            }
                        })
                    } else {
                        None
                    };
                    if c.is_final && !save_failed {
                        if queue
                            .save_speechmatics(
                                &mid,
                                track,
                                offset + c.start_ms,
                                offset + c.end_ms,
                                &c.text,
                                label.as_deref(),
                            )
                            .is_ok()
                        {
                            last.fetch_max(c.end_ms, Ordering::Release);
                        } else {
                            save_failed = true;
                            let _ = tx.send(SessionMsg::Speechmatics(Switch(Command::Failed(
                                generation,
                                "字幕を保存できませんでした。".into(),
                            ))));
                        }
                    }
                    queue.sink.emit(
                        "speechmatics_partial",
                        json!({
                            "meetingId":mid,"speaker":track.speaker(),"speakerName":label,
                            "text":if c.is_final {""} else {c.text.as_str()}
                        }),
                    );
                })
                .await;
            if save_failed {
                result = Err("字幕を保存できませんでした。".into());
            }
            if let Err(e) = &result {
                let _ = tx.send(SessionMsg::Speechmatics(Switch(Command::Failed(
                    generation,
                    e.clone(),
                ))));
            }
            let _ = complete.send(result);
        });
        Self {
            audio: Some(audio),
            base,
            confirmed,
            tail: VecDeque::new(),
            sent: 0,
            done,
            worker,
        }
    }

    fn feed(&mut self, ms: i64, samples: &[i16]) -> Result<(), String> {
        let base = *self.base.get_or_init(|| ms);
        let gap = ms - base - (self.sent / 16) as i64;
        // 長い停止後に古いセッションを引き延ばさない。
        if gap > 60_000 {
            return Err("音声の入力が長く途切れました。".into());
        }
        let mut pcm = Vec::with_capacity(samples.len());
        if gap > 300 {
            pcm.resize(gap as usize * 16, 0);
        }
        pcm.extend_from_slice(samples);
        // チャネルが詰まった塊はそのまま通常の VAD が引き取る。
        let permit = self
            .audio
            .as_ref()
            .unwrap()
            .try_reserve()
            .map_err(|_| "Speechmatics に音声を送れませんでした。".to_string())?;
        self.sent += pcm.len();
        self.tail.extend(&pcm);
        self.tail.drain(..self.tail.len().saturating_sub(TAIL));
        permit.send(pcm);
        Ok(())
    }

    fn unconfirmed(&self) -> Option<(i64, Vec<i16>)> {
        let first = (self.confirmed.load(Ordering::Acquire).max(0) as usize * 16)
            .max(self.sent - self.tail.len());
        if first >= self.sent {
            return None;
        }
        let start = *self.base.get()? + (first / 16) as i64;
        Some((
            start,
            self.tail
                .iter()
                .skip(first - (self.sent - self.tail.len()))
                .copied()
                .collect(),
        ))
    }
}

impl Session {
    pub(super) fn switch_enhanced(&mut self, command: Switch) {
        match command.0 {
            Command::AccountChanged => self.end_enhanced(None),
            Command::Status(reply) => {
                let _ = reply.send(self.enhanced.is_some());
            }
            Command::Failed(id, reason) if id == self.switch_count => {
                self.end_enhanced(Some(reason))
            }
            Command::Failed(..) => {}
            Command::Change(ready, tx, reply) => {
                if reply.is_closed() {
                    return;
                }
                if let Some(prepared) = ready {
                    let ((mic, browser), queue, runtime) = *prepared;
                    self.close_segments();
                    self.switch_count += 1;
                    let tracks = [(TrackKind::Mic, mic), (TrackKind::Browser, browser)]
                        .into_iter()
                        .map(|(track, stream)| {
                            (
                                track,
                                Pipe::new(
                                    stream,
                                    track,
                                    self.cfg.meeting_id.clone(),
                                    queue.clone(),
                                    tx.clone(),
                                    self.switch_count,
                                    &runtime,
                                ),
                            )
                        })
                        .collect();
                    self.enhanced = Some(Live { tracks });
                    self.sink.emit(
                        "speechmatics_state",
                        json!({"meetingId":self.cfg.meeting_id,"active":true,"error":null}),
                    );
                } else {
                    self.end_enhanced(None);
                }
                let _ = reply.send(());
            }
        }
    }

    fn close_segments(&mut self) {
        let mut pending = Vec::new();
        for (&k, t) in &mut self.tracks {
            let a = t.anchor_ms;
            pending.extend(t.seg.flush().into_iter().map(|e| (k, anchored(e, a))));
            t.seg = Segmenter::new((self.cfg.detector)(), self.cfg.vad.clone());
            t.anchor_ms = clock::meeting_ms(self.cfg.t0_mono_ns, t.expected_ns);
        }
        for (k, e) in pending {
            self.on_vad(k, e);
        }
    }

    pub(super) fn feed_enhanced(&mut self, c: &AudioChunk, ms: i64) {
        let Some(live) = self.enhanced.as_mut() else {
            return;
        };
        let pipe = live.tracks.get_mut(&c.track).unwrap();
        if let Err(reason) = pipe.feed(ms, &c.pcm) {
            self.end_enhanced(Some(reason));
        }
    }

    pub(super) fn end_enhanced(&mut self, mut reason: Option<String>) {
        if self.enhanced.is_none() {
            return;
        }
        self.close_segments(); // Speechmatics に渡した区間は通常キューに入れない
        let mut live = self.enhanced.take().unwrap();
        // 両系統を同時に閉じる。停止中もキャプチャ自体は別スレッドで継続し、次の塊は入力列に残る。
        for p in live.tracks.values_mut() {
            p.audio.take();
        }
        let until = Instant::now() + Duration::from_secs(11);
        for (k, p) in live.tracks {
            let result = p
                .done
                .recv_timeout(until.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|_| {
                    p.worker.abort();
                    Err("Speechmatics の最終結果を取得できませんでした。".into())
                });
            if let Err(error) = result {
                reason.get_or_insert(error);
                if let Some((base, pcm)) = p.unconfirmed() {
                    let mut seg = Segmenter::new((self.cfg.detector)(), self.cfg.vad.clone());
                    for e in seg.push(&pcm).into_iter().chain(seg.flush()) {
                        if matches!(e, VadEvent::Segment { .. }) {
                            self.on_vad(k, anchored(e, base));
                        }
                    }
                }
            }
            self.sink.emit(
                "speechmatics_partial",
                json!({"meetingId":self.cfg.meeting_id,"speaker":k.speaker(),"text":""}),
            );
        }
        let error = reason.map(|e| format!("{e} 元の文字起こしに戻しました。"));
        self.sink.emit(
            "speechmatics_state",
            json!({"meetingId":self.cfg.meeting_id,"active":false,"error":error}),
        );
    }
}
