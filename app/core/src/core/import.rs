//! 17.90 ほかの道具の文字起こし・録音の取り込み。
//! 録音は「ボットの録音」と同じ所に置き、同じ道（backfill.rs）で全部文字にする。再生・同期・作り直しもそのまま使える。
use super::*;

const MAX_BYTES: u64 = 500 * 1024 * 1024; // サーバーの MAX_FILE_BYTES と同じ
const MAX_LINES: usize = 20_000;

impl Core {
    /// 終わった会議を作る。始まりは利用者が選んだ日時
    fn create_past_meeting(&self, title: &str, started_at: &str, dur_ms: i64) -> Result<String> {
        let t0 = chrono::DateTime::parse_from_rfc3339(started_at).map_err(|_| anyhow!("会議の日時が正しくありません"))?.with_timezone(&chrono::Utc);
        let utc = |t: chrono::DateTime<chrono::Utc>| t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let id = clock::new_id();
        let title = Some(title.trim()).filter(|s| !s.is_empty()).unwrap_or("取り込んだ会議");
        let ago_ms = (chrono::Utc::now() - t0).num_milliseconds();
        self.db.create_meeting(&id, title, None, &utc(t0), clock::mono_ns().saturating_sub(ago_ms.saturating_mul(1_000_000)))?;
        self.db.set_meeting_status(&id, MeetingStatus::Ended, Some(&utc(t0 + chrono::Duration::milliseconds(dur_ms.max(0)))))?;
        std::fs::create_dir_all(self.meeting_dir(&id))?;
        Ok(id)
    }

    /// 文字起こしを、終わった会議として取り込む。会議の ID を返す
    pub fn import_transcript(&self, title: &str, started_at: &str, lines: &[Value]) -> Result<String> {
        let now = clock::utc_now();
        let mut us = Vec::new();
        for l in lines.iter().take(MAX_LINES + 1) {
            let text = l["text"].as_str().unwrap_or("").trim();
            let (Some(a), Some(b)) = (l["startMs"].as_i64(), l["endMs"].as_i64()) else { continue };
            if text.is_empty() || a < 0 {
                continue;
            }
            let speaker = if l["me"].as_bool() == Some(true) { Speaker::Me } else { Speaker::Browser };
            let name = l["speaker"].as_str().map(str::trim).filter(|s| !s.is_empty() && s.chars().count() <= 60 && speaker != Speaker::Me);
            us.push((a, b.max(a + 1), speaker, text.to_string(), name.map(str::to_string)));
        }
        if us.is_empty() {
            bail!("取り込める発言がありません");
        }
        if us.len() > MAX_LINES {
            bail!("発言が多すぎます（{MAX_LINES} 件まで）");
        }
        let id = self.create_past_meeting(title, started_at, us.iter().map(|u| u.1).max().unwrap_or(0))?;
        let save = || -> Result<()> {
            for (start_ms, end_ms, speaker, text, name) in &us {
                let u = Utterance {
                    id: clock::new_id(), meeting_id: id.clone(), speaker: *speaker, start_ms: *start_ms, end_ms: *end_ms,
                    text: text.clone(), engine: "import".into(), finalized_at: now.clone(), revision: 0, hidden: false,
                };
                self.db.upsert_utterance_with_speaker(&u, None, name.as_deref())?;
            }
            self.put_extra(&id, "imported", json!({"at": now, "kind": "text"}))
        };
        self.finish_import(id.clone(), save())
    }

    /// 途中で失敗したら、作りかけの会議を残さない
    fn finish_import(&self, id: String, r: Result<()>) -> Result<String> {
        if let Err(e) = r {
            let _ = self.db.delete_meeting(&id);
            let _ = std::fs::remove_dir_all(self.meeting_dir(&id));
            self.sink.emit("meeting_changed", json!({"meetingId": id}));
            return Err(e);
        }
        self.sink.emit("meeting_changed", json!({"meetingId": id}));
        self.sync_kick.notify_one();
        Ok(id)
    }

    fn import_part(&self, upload: &str) -> Result<PathBuf> {
        if upload.is_empty() || upload.len() > 40 || !upload.bytes().all(|b| b.is_ascii_alphanumeric()) {
            bail!("取り込みの番号が正しくありません");
        }
        Ok(self.data_dir.join("import").join(format!("{upload}.part")))
    }

    /// 録音のファイルを、画面から少しずつ受け取る（offset 0 で始め直す）
    pub fn import_audio_chunk(&self, upload: &str, offset: u64, data_b64: &str) -> Result<()> {
        use std::io::Write;
        let p = self.import_part(upload)?;
        let bytes = base64::engine::general_purpose::STANDARD.decode(data_b64)?;
        if offset + bytes.len() as u64 > MAX_BYTES {
            let _ = std::fs::remove_file(&p);
            bail!("ファイルが大きすぎます（500MB まで）");
        }
        if offset == 0 {
            // 前に途中でやめた分も片付ける
            let dir = p.parent().context("import dir")?;
            let _ = std::fs::remove_dir_all(dir);
            std::fs::create_dir_all(dir)?;
        }
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&p)?;
        if f.metadata()?.len() != offset {
            bail!("ファイルを最後まで受け取れませんでした。もう一度取り込んでください");
        }
        f.write_all(&bytes)?;
        Ok(())
    }

    /// 受け取った録音を、終わった会議として取り込み、文字にする区間を並べる。会議の ID を返す
    pub async fn import_audio(self: &Arc<Self>, upload: &str, ext: &str, title: &str, started_at: &str) -> Result<String> {
        let part = self.import_part(upload)?;
        let ext = ext.to_ascii_lowercase();
        if ext.is_empty() || ext.len() > 5 || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
            bail!("この形式の録音は取り込めません");
        }
        if !part.exists() {
            bail!("録音を受け取れていません");
        }
        self.check_engine(self.settings.read().unwrap().default_engine)?;
        let id = self.create_past_meeting(title, started_at, 0)?;
        let r = async {
            let audio = self.meeting_dir(&id).join(format!("import.{ext}"));
            std::fs::rename(&part, &audio)?;
            self.db.save_bot(&id, &BotSession {
                state: BotState::Done, recording_started_at: Some(started_at.to_string()), recording_offset_ms: Some(0),
                audio_path: Some(audio.to_string_lossy().into()), ..BotSession::none()
            })?;
            self.put_extra(&id, "imported", json!({"at": clock::utc_now(), "kind": "audio"}))?;
            self.transcribe_from_bot(&id, true).await?;
            let dur = self.db.meeting_extra(&id)?.0.and_then(|e| e["botTranscript"]["durationMs"].as_i64()).unwrap_or(0);
            if let Ok(t0) = chrono::DateTime::parse_from_rfc3339(started_at) {
                let end = (t0.with_timezone(&chrono::Utc) + chrono::Duration::milliseconds(dur)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
                self.db.set_meeting_status(&id, MeetingStatus::Ended, Some(&end))?;
            }
            Ok(())
        }
        .await;
        self.finish_import(id, r)
    }
}
