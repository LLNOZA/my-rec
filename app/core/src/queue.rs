//! 送信キュー（設計書 5.5、9章）。区間をエンジンに送り、発言として確定する。
//! 失敗しても区間は消えず、再送しても ID で upsert するので重複しない。
use crate::clock;
use crate::db::{Db, SegmentRow};
use crate::echo;
use crate::engine::{Engine, EngineError};
use crate::events::Sink;
use crate::model::*;
use crate::notices::Notices;
use serde_json::json;
use std::collections::HashMap;
use std::path::Path;

/// 17.34 ボットの録音の発言が、ライブの字幕と「重なる」とみなす前後の余裕（録音とライブの時刻のずれ）
const BOT_REPLACE_MARGIN_MS: i64 = 500;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;
use tokio::sync::Notify;

pub const MAX_INFLIGHT: usize = 6;

/// 17.32 Mac の音声認識が固まったときに呼ぶ（補助プロセスを起動し直す）
pub type StallHook = Arc<dyn Fn() + Send + Sync>;

enum CaptionSource<'a> {
    Segment(&'a SegmentRow, &'a str),
    Speechmatics { speaker_name: Option<&'a str> },
}

pub struct Queue {
    pub db: Db,
    pub sink: Sink,
    pub notices: Notices,
    pub notify: Arc<Notify>,
    pub engines: RwLock<HashMap<&'static str, Arc<dyn Engine>>>,
    pub settings: Arc<RwLock<Settings>>,
    inflight: HashMap<&'static str, Arc<AtomicUsize>>,
    mac_timeouts: Mutex<Vec<std::time::Instant>>,
    stall_hook: RwLock<Option<StallHook>>,
    /// 今回の字幕表示開始以降に作られた区間だけ。許可は再起動、再試行に引き継がない。
    captions: Mutex<std::collections::VecDeque<(String, TrackKind)>>,
}

fn key(e: EngineId) -> &'static str {
    e.as_str()
}

impl Queue {
    pub fn new(db: Db, sink: Sink, notices: Notices, settings: Arc<RwLock<Settings>>) -> Arc<Queue> {
        let mut inflight = HashMap::new();
        inflight.insert("mac", Arc::new(AtomicUsize::new(0)));
        inflight.insert("openai", Arc::new(AtomicUsize::new(0)));
        Arc::new(Queue { db, sink, notices, notify: Arc::new(Notify::new()), engines: RwLock::new(HashMap::new()), settings, inflight, mac_timeouts: Mutex::new(Vec::new()), stall_hook: RwLock::new(None), captions: Mutex::default() })
    }

    pub(crate) fn allow_caption(&self, id: &str, track: TrackKind) {
        let mut pending = self.captions.lock().unwrap();
        if pending.len() >= 128 { pending.pop_front(); }
        pending.push_back((id.to_owned(), track));
    }

    pub(crate) fn clear_captions(&self, track: Option<TrackKind>) {
        self.captions.lock().unwrap().retain(|(_, k)| track.is_some() && Some(*k) != track);
    }

    fn take_caption(&self, id: &str) -> bool {
        let mut pending = self.captions.lock().unwrap();
        let Some(i) = pending.iter().position(|(seg, _)| seg == id) else { return false };
        pending.remove(i);
        true
    }

    pub fn set_engine(&self, id: EngineId, e: Option<Arc<dyn Engine>>) {
        let mut m = self.engines.write().unwrap();
        match e {
            Some(e) => {
                m.insert(key(id), e);
            }
            None => {
                m.remove(key(id));
            }
        }
        drop(m);
        self.notify.notify_one();
    }

    pub fn set_stall_hook(&self, h: StallHook) {
        *self.stall_hook.write().unwrap() = Some(h);
    }

    pub fn has_engine(&self, id: EngineId) -> bool {
        self.engines.read().unwrap().contains_key(key(id))
    }

    /// キューを回し続ける（tokio のタスクとして起動する）
    pub async fn run(self: Arc<Self>) {
        loop {
            self.pump();
            tokio::select! {
                _ = self.notify.notified() => {},
                _ = tokio::time::sleep(Duration::from_millis(500)) => {},
            }
        }
    }

    /// 空いている枠の数だけ区間を取り出して送る
    pub fn pump(self: &Arc<Self>) {
        for id in [EngineId::Mac, EngineId::Openai] {
            let Some(engine) = self.engines.read().unwrap().get(key(id)).cloned() else { continue };
            let counter = self.inflight[key(id)].clone();
            let free = MAX_INFLIGHT.saturating_sub(counter.load(Ordering::SeqCst));
            if free == 0 {
                continue;
            }
            let segs = match self.db.claim_segments(id, clock::wall_ms(), free) {
                Ok(s) => s,
                Err(e) => {
                    crate::alog!("claim: {e}");
                    continue;
                }
            };
            for seg in segs {
                counter.fetch_add(1, Ordering::SeqCst);
                let q = self.clone();
                let engine = engine.clone();
                let counter = counter.clone();
                crate::rt::spawn(async move {
                    let lang = seg.asr_locale.clone().unwrap_or_else(|| q.settings.read().unwrap().language.clone());
                    let r = engine.transcribe(Path::new(&seg.wav_path), &lang).await;
                    q.finish(&seg, r);
                    counter.fetch_sub(1, Ordering::SeqCst);
                    q.notify.notify_one();
                });
            }
        }
    }

    fn emit_pending(&self, meeting_id: &str) {
        if let Ok(n) = self.db.pending_count(meeting_id) {
            self.sink.emit("queue", json!({"meetingId": meeting_id, "pending": n}));
        }
    }

    pub fn finish(&self, seg: &SegmentRow, r: Result<crate::engine::Transcript, EngineError>) {
        if r.is_err() { self.take_caption(&seg.id); }
        match r {
            Ok(t) => {
                if let Err(e) = self.complete(seg, &t.text, &t.engine) {
                    crate::alog!("complete {}: {e}", seg.id);
                    let _ = self.db.segment_retry(&seg.id, &e.to_string(), clock::wall_ms() + 2000);
                }
                if seg.engine == EngineId::Openai {
                    self.notices.clear("openai_key", None);
                }
            }
            Err(EngineError::Retryable { message, retry_after }) => {
                // 17.32 Mac の音声認識が答えない（120 秒で打ち切り）が 5 分で 3 回：固まったとみなし、補助プロセスを起動し直す
                if seg.engine == EngineId::Mac && message.contains("helper timeout (transcribe)") {
                    let stalled = {
                        let mut t = self.mac_timeouts.lock().unwrap();
                        let now = std::time::Instant::now();
                        t.retain(|x| now.duration_since(*x) < Duration::from_secs(300));
                        t.push(now);
                        let s = t.len() >= 3;
                        if s {
                            t.clear();
                        }
                        s
                    };
                    if stalled {
                        crate::alog!("queue: mac engine stalled (3 timeouts in 5 min); restarting helper");
                        if let Some(h) = self.stall_hook.read().unwrap().clone() {
                            h();
                        }
                    }
                }
                let backoff = retry_after.unwrap_or_else(|| Duration::from_secs((1u64 << seg.attempts.min(6)).min(60)));
                let _ = self.db.segment_retry(&seg.id, &message, clock::wall_ms() + backoff.as_millis() as i64);
            }
            Err(EngineError::Fatal { message }) => {
                let _ = self.db.segment_hold(&seg.id, &message);
                self.on_fatal(seg, &message);
            }
        }
        self.emit_pending(&seg.meeting_id);
    }

    fn on_fatal(&self, seg: &SegmentRow, message: &str) {
        match seg.engine {
            EngineId::Mac => {
                let fallback = self.settings.read().unwrap().fallback_to_openai;
                if fallback && self.has_engine(EngineId::Openai) {
                    let _ = self.db.release_held(Some(&seg.meeting_id), EngineId::Openai);
                    self.notify.notify_one();
                    return;
                }
                self.notices.raise(
                    "engine_unavailable",
                    Some(&seg.meeting_id),
                    "Mac 内蔵の音声認識が使えません",
                    &format!("日本語の音声モデルが入っていないか、音声認識が許可されていません。OpenAI に切り替えて続けられます。（{message}）"),
                    &[("use_openai", "OpenAI で続ける"), ("open_settings", "設定を開く")],
                );
            }
            EngineId::Openai => {
                self.notices.raise(
                    "openai_key",
                    Some(&seg.meeting_id),
                    "API キーを確認してください",
                    &format!("OpenAI に送れませんでした。区間は保存してあり、キーを直すと送り直します。（{message}）"),
                    &[("open_settings", "設定を開く")],
                );
            }
        }
    }

    /// 文字になった区間を発言として確定する。回り込みの判定もここで行う
    pub fn complete(&self, seg: &SegmentRow, text: &str, engine: &str) -> anyhow::Result<()> {
        self.save_final(&seg.meeting_id, seg.track, seg.start_ms, seg.end_ms, text, CaptionSource::Segment(seg, engine))
    }

    /// ライブ認識の確定字幕。時刻は会議開始からの ms。送信区間や WAV ファイルは作らない。
    pub(crate) fn save_speechmatics(
        &self, meeting_id: &str, track: TrackKind, start_ms: i64, end_ms: i64, text: &str, speaker_name: Option<&str>,
    ) -> anyhow::Result<()> {
        let speaker_name = speaker_name.map(str::trim).filter(|s| !s.is_empty());
        self.save_final(meeting_id, track, start_ms, end_ms, text, CaptionSource::Speechmatics { speaker_name })
    }

    fn save_final(
        &self, meeting_id: &str, track: TrackKind, start_ms: i64, end_ms: i64, text: &str, source: CaptionSource<'_>,
    ) -> anyhow::Result<()> {
        let (id, engine, speaker_name, segment) = match source {
            CaptionSource::Segment(seg, engine) => (seg.id.clone(), engine, None, Some(seg)),
            CaptionSource::Speechmatics { speaker_name } => (clock::new_id(), "speechmatics", speaker_name, None),
        };
        let finish_segment = || -> anyhow::Result<()> {
            if let Some(seg) = segment {
                self.db.segment_done(&seg.id)?;
                let _ = std::fs::remove_file(&seg.wav_path);
            }
            Ok(())
        };
        // 認識した文をそのまま残す（言葉の置き換えはしない。17.14）
        let text = text.trim();
        // 句読点だけ（「。」など）は、雑音や小さな声を認識しただけなので発言にしない
        if text.is_empty() || !text.chars().any(char::is_alphanumeric) {
            // 雑音だけの区間：発言は作らない
            self.take_caption(&id);
            return finish_segment();
        }
        let speaker = track.speaker();
        let mut hidden = None;
        let mut also_hide: Vec<(String, &str)> = vec![];
        let from_bot = crate::core::is_bot_segment(&id);
        if from_bot {
            // 17.34 ボットの録音から文字になった発言：時間が重なるライブの字幕（自分・相手とも）を置き換えとして隠す
            for sp in [Speaker::Me, Speaker::Browser] {
                for u in self.db.overlapping(meeting_id, sp, start_ms, end_ms, BOT_REPLACE_MARGIN_MS)? {
                    if !u.hidden && !crate::core::is_bot_segment(&u.id) {
                        also_hide.push((u.id, "bot"));
                    }
                }
            }
        } else { match speaker {
            Speaker::Me => {
                for b in self.db.overlapping(meeting_id, Speaker::Browser, start_ms, end_ms, echo::MARGIN_MS)? {
                    if echo::is_echo(text, &b.text) {
                        hidden = Some("echo");
                        break;
                    }
                }
            }
            Speaker::Browser => {
                for m in self.db.overlapping(meeting_id, Speaker::Me, start_ms, end_ms, echo::MARGIN_MS)? {
                    if !m.hidden && m.revision == 0 && echo::is_echo(&m.text, text) {
                        also_hide.push((m.id, "echo"));
                    }
                }
            }
        } }
        let u = Utterance {
            id,
            meeting_id: meeting_id.to_owned(),
            speaker,
            start_ms,
            end_ms,
            text: text.to_string(),
            engine: engine.to_string(),
            finalized_at: clock::utc_now(),
            revision: 0,
            hidden: hidden.is_some(),
        };
        let saved = self.db.upsert_utterance_with_speaker(&u, hidden, speaker_name)?;
        finish_segment()?;
        self.emit_utterance(&saved, speaker_name, segment.filter(|_| !from_bot))?;
        for (id, reason) in also_hide {
            if let Some(h) = self.db.set_hidden(&id, Some(reason))? {
                self.emit_utterance(&h, self.db.utterance_speaker_name(&id)?.as_deref(), None)?;
            }
        }
        // 回り込みが1会議で3回以上 → イヤホンを案内する
        if self.db.echo_count(meeting_id)? >= 3 {
            self.notices.raise(
                "echo",
                Some(meeting_id),
                "相手の声がマイクに入っています",
                "スピーカーの音がマイクに回り込んでいる可能性があります。イヤホンを使うと字幕の重複を防げます。",
                &[("dismiss", "閉じる")],
            );
        }
        Ok(())
    }

    fn emit_utterance(&self, u: &Utterance, speaker_name: Option<&str>, segment: Option<&SegmentRow>) -> anyhow::Result<()> {
        let mut payload = serde_json::to_value(u)?;
        if let Some(name) = speaker_name {
            payload["speakerName"] = json!(name);
        }
        if let Some(seg) = segment {
            payload["runId"] = json!(seg.run_id);
            payload["sourceLocale"] = json!(seg.asr_locale);
            if self.take_caption(&seg.id) && seg.attempts == 0 && !u.hidden && u.revision == 0 {
                payload["captionEligible"] = json!(true);
            }
        }
        self.sink.emit("utterance", payload);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::RecordingSink;

    fn setup() -> anyhow::Result<(Arc<Queue>, Arc<RecordingSink>)> {
        let db = Db::open_in_memory()?;
        db.create_meeting("m", "定例", None, &clock::utc_now(), 0)?;
        let sink = Arc::new(RecordingSink::default());
        let q = Queue::new(db, sink.clone(), Notices::new(sink.clone()), Default::default());
        Ok((q, sink))
    }

    #[test]
    fn speechmatics_saves_named_caption_without_segment() -> anyhow::Result<()> {
        let (q, sink) = setup()?;
        q.save_speechmatics("m", TrackKind::Browser, 12000, 12500, "。", None)?;
        q.save_speechmatics("m", TrackKind::Browser, 13000, 15000, " 来期の予算です。 ", Some("話者1"))?;
        let rows = q.db.utterances("m")?;
        assert_eq!(rows.len(), 1);
        let u = &rows[0];
        assert_eq!(u.engine, "speechmatics");
        assert_eq!(u.speaker, Speaker::Browser);
        assert_eq!((u.start_ms, u.end_ms), (13000, 15000));
        assert_eq!(u.text, "来期の予算です。");
        assert!(q.db.segment_spans("m")?.is_empty());
        assert_eq!(q.db.meeting_extra("m")?.1[&u.id], "話者1");
        let mut expected = serde_json::to_value(u)?;
        expected["speakerName"] = json!("話者1");
        assert_eq!(sink.named("utterance"), vec![expected]);
        assert_eq!(q.db.list_meetings(Some("話者1 来期の予算"))?.len(), 1);

        q.db.rename_speaker("m", "browser", Some("話者1"), "佐藤")?;
        q.db.edit_utterance(&u.id, "今期の計画です。", &clock::utc_now())?;
        q.db.upsert_utterance_with_speaker(u, None, Some("話者1"))?;
        assert_eq!(q.db.list_meetings(Some("佐藤 今期の計画"))?.len(), 1);
        assert!(q.db.list_meetings(Some("来期の予算"))?.is_empty());
        Ok(())
    }

    #[test]
    fn speechmatics_hides_mic_echo_in_both_arrival_orders() -> anyhow::Result<()> {
        let (q, sink) = setup()?;
        let text = "今週の進捗をお願いします";
        q.save_speechmatics("m", TrackKind::Mic, 1000, 2000, text, Some("自分"))?;
        q.save_speechmatics("m", TrackKind::Browser, 1000, 2000, text, None)?;
        q.save_speechmatics("m", TrackKind::Browser, 9000, 10000, text, None)?;
        q.save_speechmatics("m", TrackKind::Mic, 9000, 10000, text, None)?;
        assert_eq!(q.db.utterance_count("m")?, 4);
        assert_eq!(q.db.echo_count("m")?, 2);
        let events = sink.named("utterance");
        assert_eq!(events.len(), 5);
        assert_eq!(events[0]["hidden"], false);
        assert_eq!(events[2]["id"], events[0]["id"]);
        assert_eq!(events[2]["hidden"], true);
        assert_eq!(events[2]["speakerName"], "自分");
        assert_eq!(events[4]["hidden"], true);
        assert!(events[4].get("speakerName").is_none());
        Ok(())
    }
}
