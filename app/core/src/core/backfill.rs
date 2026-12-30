//! 17.32 / 17.33 ボットを呼んだ会議は、ボットの録音（Recall）から字幕を作る。
//! ボットは会議の最初から最後まで録音しているので、この Mac のライブの文字起こし（途中で止まる・抜けることがある）ではなく、
//! 会議のあとでボットの録音を全部文字にし、それを会議の字幕にする（ライブと同じ区切り器・キュー・音声認識を通す）。
//! 17.34 ライブの字幕は、ボットの録音から文字になった発言と時間が重なるものだけを「ボットの録音に置き換え」
//! （hidden_reason = "bot"）として隠す（消さない）。録音が無音・文字にならなかったところは、ライブの字幕が残る。
//! 録音から作った区間・発言の ID は BOT_SEG_PREFIX で始まる（queue.rs の complete が見分ける）。
use super::*;
use crate::audio::write_wav;
use crate::db::SegmentRow;
use crate::vad::{Segmenter, VadEvent};

/// ボットの録音から作った区間（と発言）の ID の頭
pub const BOT_SEG_PREFIX: &str = "bot";

pub fn is_bot_segment(id: &str) -> bool {
    id.starts_with(BOT_SEG_PREFIX)
}

impl Core {
    #[doc(hidden)]
    pub async fn transcribe_from_bot_for_test(self: &Arc<Self>, meeting_id: &str, force: bool) -> Result<usize> {
        self.transcribe_from_bot(meeting_id, force).await
    }

    /// 会議が終わっていて、ボットの録音が手元にあれば、録音から字幕を作る（一度だけ）
    pub(crate) fn spawn_backfill(self: &Arc<Self>, meeting_id: &str) {
        let (me, mid) = (self.clone(), meeting_id.to_string());
        crate::rt::spawn(async move {
            match me.transcribe_from_bot(&mid, false).await {
                Ok(0) => {}
                Ok(n) => crate::alog!("bot transcript {mid}: {n} segments from bot audio"),
                Err(e) => crate::alog!("bot transcript {mid}: {e:#}"),
            }
        });
    }

    /// 起動したとき：この 7 日の、ボットの録音があって、まだ録音から字幕を作っていない会議
    pub(crate) fn spawn_backfill_sweep(self: &Arc<Self>) {
        let me = self.clone();
        crate::rt::spawn(async move {
            tokio::time::sleep(Duration::from_secs(20)).await; // 補助プロセスが立ち上がるのを待つ
            let cutoff = (chrono::Utc::now() - chrono::Duration::days(7)).to_rfc3339();
            let mut ids = Vec::new();
            for st in [MeetingStatus::Ended, MeetingStatus::Interrupted] {
                for m in me.db.meetings_with_status(st).unwrap_or_default() {
                    if m.meeting.started_at.as_str() >= cutoff.as_str() {
                        ids.push(m.meeting.id.clone());
                    }
                }
            }
            for id in ids {
                if me.db.bot(&id).map(|b| b.audio_path.is_some()).unwrap_or(false) {
                    if let Err(e) = me.transcribe_from_bot(&id, false).await {
                        crate::alog!("bot transcript sweep {id}: {e:#}");
                    }
                }
            }
        });
    }

    /// 画面の「ボットの録音から字幕を作り直す」
    pub async fn retranscribe_from_bot(self: &Arc<Self>, meeting_id: &str) -> Result<usize> {
        self.transcribe_from_bot(meeting_id, true).await
    }

    /// ボットの録音を全部区切り、文字にする区間としてキューに入れる。入れた数を返す
    pub(crate) async fn transcribe_from_bot(self: &Arc<Self>, meeting_id: &str, force: bool) -> Result<usize> {
        let Some(m) = self.db.meeting(meeting_id)? else { return Ok(0) };
        if m.meeting.status == MeetingStatus::Active {
            if force {
                bail!("会議を終えてから、ボットの録音から字幕を作ります");
            }
            return Ok(0);
        }
        if !force && self.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).is_some_and(|e| e.get("botTranscript").is_some()) {
            return Ok(0); // もう作った
        }
        let b = self.db.bot(meeting_id)?;
        let Some(audio) = b.audio_path.clone().filter(|p| std::path::Path::new(p).exists()) else {
            if force {
                bail!("ボットの録音がまだ手元にありません");
            }
            return Ok(0);
        };
        // ライブの文字起こしの残り（文字にする前の区間）が片付いてから（二重にしない）
        for _ in 0..120 {
            if self.db.pending_count(meeting_id)? == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_secs(5)).await;
        }
        let helper = self.helper().ok_or_else(|| anyhow!("音声ヘルパーが起動していません"))?;
        let tmp = self.meeting_dir(meeting_id).join("tmp");
        std::fs::create_dir_all(&tmp)?;
        let raw = tmp.join("bot-16k.pcm");
        let v = helper
            .call("decode_audio", json!({"path": audio, "out": raw.to_string_lossy()}), Duration::from_secs(900))
            .await
            .map_err(|e| anyhow!("録音を読めませんでした: {}", e.message))?;
        let dur = v["duration_ms"].as_i64().unwrap_or(0);
        let offset = b.recording_offset_ms.unwrap_or(0).max(0);
        let bytes = std::fs::read(&raw)?;
        let _ = std::fs::remove_file(&raw);
        let samples: Vec<i16> = bytes.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect();
        drop(bytes);

        // 文字にする回：ライブの回があればその最後（同じ音声認識）、なければボットの録音用の回を作る
        let engine = self.settings.read().unwrap().default_engine;
        let run_id = match self.db.runs(meeting_id)?.last() {
            Some(r) => r.id.clone(),
            None => {
                let id = clock::new_id();
                self.db.insert_run(&id, meeting_id, engine, offset)?;
                self.db.set_run_state(&id, RunState::Stopped, Some(offset + dur))?;
                id
            }
        };
        let run_engine = self.db.runs(meeting_id)?.into_iter().find(|r| r.id == run_id).map(|r| r.engine).unwrap_or(engine);
        self.check_engine(run_engine)?;

        // 録音を区切る（ライブと同じ区切り器）
        let mut seg = Segmenter::new((self.detector)(), self.vad.clone());
        let mut evs = Vec::new();
        for ch in samples.chunks(1600) {
            evs.extend(seg.push(ch));
        }
        evs.extend(seg.flush());
        drop(samples);

        // 作り直し：前に録音から作った字幕を隠し、それに置き換えて隠していたライブの字幕を戻す。
        // ライブの字幕は、新しい録音の字幕が重なったところだけ、文字になったときに隠す（queue.rs の complete）
        if force {
            for id in self.db.hidden_ids(meeting_id, "bot")? {
                if let Some(u) = self.db.set_hidden(&id, None)? {
                    self.sink.emit("utterance", serde_json::to_value(&u)?);
                }
            }
            for u in self.db.utterances(meeting_id)? {
                if is_bot_segment(&u.id) && !u.hidden {
                    if let Some(h) = self.db.set_hidden(&u.id, Some("bot"))? {
                        self.sink.emit("utterance", serde_json::to_value(&h)?);
                    }
                }
            }
        }

        let asr_locale = self.settings.read().unwrap().language.clone();
        let mut n = 0usize;
        for e in evs {
            let VadEvent::Segment { start_ms, end_ms, samples } = e else { continue };
            let id = format!("{BOT_SEG_PREFIX}{}", clock::new_id());
            let path = tmp.join(format!("seg-{id}.wav"));
            write_wav(&path, &samples)?;
            self.db.insert_segment(&SegmentRow {
                id,
                meeting_id: meeting_id.to_string(),
                run_id: run_id.clone(),
                track: TrackKind::Browser,
                start_ms: offset + start_ms,
                end_ms: offset + end_ms,
                wav_path: path.to_string_lossy().into(),
                engine: run_engine,
                asr_locale: Some(asr_locale.clone()),
                state: "queued".into(),
                attempts: 0,
                last_error: None,
            })?;
            n += 1;
        }
        self.put_extra(meeting_id, "botTranscript", json!({"at": clock::utc_now(), "durationMs": dur, "segments": n}))?;
        self.queue.notify.notify_one();
        if let Ok(p) = self.db.pending_count(meeting_id) {
            self.sink.emit("queue", json!({"meetingId": meeting_id, "pending": p}));
        }
        self.sink.emit("meeting_changed", json!({"meetingId": meeting_id}));
        self.sync_kick.notify_one();
        if self.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).is_some_and(|e| e.get("imported").is_some()) {
            return Ok(n); // 17.90 取り込んだ録音：画面で知らせる
        }
        self.notices.raise(
            "bot_transcript",
            Some(meeting_id),
            "ボットの録音から字幕を作っています",
            &format!("録音ボットの録音（約 {} 分）を全部文字にして、この会議の字幕にします。録音から文字になったところは、会議中にこの Mac で作った字幕と置き換えます（録音が無音のところは、そのまま残します）。", (dur + 59_999) / 60_000),
            &[("dismiss", "閉じる")],
        );
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::is_bot_segment;

    #[test]
    fn bot_segment_ids_are_recognized() {
        assert!(is_bot_segment(&format!("{}{}", super::BOT_SEG_PREFIX, crate::clock::new_id())));
        assert!(!is_bot_segment(&crate::clock::new_id()));
    }
}
