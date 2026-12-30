//! 同時翻訳中は一つのアプリだけを録音し、2系統の言語をこの録音回でのみ切り替える。
use super::*;
use crate::session::Switch;

const STOPPED: &str = "このMacでの文字起こしが停止したか、録音が切り替わりました。";

impl Core {
    pub(super) fn caption_active(&self) -> bool {
        self.active
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|a| a.caption_restore.is_some())
    }

    pub(super) fn invalidate_captions(&self) {
        let current = self
            .active
            .lock()
            .unwrap()
            .as_ref()
            .filter(|a| a.caption_restore.is_some())
            .map(|a| (a.meeting_id.clone(), a.run_id.clone()));
        if let Some((mid, run)) = current {
            self.queue.clear_captions(None);
            self.sink.emit("caption_invalidated", json!({"meetingId":mid, "runId":run}));
        }
    }

    // ヘルパー再起動時にも元の広い範囲で再開しないよう、変更後の引数を保持する。
    fn remember_target(&self, name: &str, browser: &Value) {
        if let Some(args) = self.capture_args.lock().unwrap().as_mut() {
            args["audio_target"] = json!(name);
            args["browser"] = browser.clone();
        }
    }

    pub(super) async fn select_caption_target(&self, helper: &HelperClient, name: &str) -> Result<()> {
        let prefixes = browser_prefixes(name);
        if prefixes.is_empty() || name == "Safari" {
            bail!("このアプリの音声だけを取り込めません。Chrome、Edge、Zoom、Teams などを選んでください。");
        }
        let browser = json!({"enabled":true, "bundle_prefixes":prefixes, "call_prefixes":[], "watch_elsewhere":false});
        let mut request = browser.clone();
        request["reuse_active"] = json!(true);
        let reply = helper
            .call("switch_browser", request, Duration::from_secs(8))
            .await
            .map_err(|_| anyhow!("会議の音声を切り替えられませんでした。"))?;
        self.remember_target(name, &browser);
        if reply["browser_running"] != true || reply["mic_running"] != true {
            bail!("マイクと「{name}」の両方の音声を取得できません。会議アプリと録音の許可を確認してください。");
        }
        if let Some(mid) = self.active_meeting() {
            self.clear_browser_audio_notices(&mid);
        }
        self.sink.emit("audio_target_changed", json!({"target": name}));
        Ok(())
    }

    async fn restore_caption_target(&self, original: &Value) -> Result<()> {
        let name = original["audio_target"].as_str().context("元の音声対象が不明です。")?;
        let browser = &original["browser"];
        self.remember_target(name, browser);
        let helper = self.helper().context("音声ヘルパーの再接続を待っています。")?;
        helper
            .call("switch_browser", browser.clone(), Duration::from_secs(8))
            .await
            .map_err(|_| anyhow!("録音対象を「{name}」に戻せませんでした。音声をつなぎ直してください。"))?;
        self.sink.emit("audio_target_changed", json!({"target":name}));
        Ok(())
    }

    pub async fn set_caption_mode(self: &Arc<Self>, meeting_id: &str, mic_locale: Option<String>) -> Result<Value> {
        if !matches!(mic_locale.as_deref(), None | Some("ja-JP" | "en-US")) {
            bail!("マイクの言語は日本語か英語を指定してください。");
        }
        let snapshot = self
            .active
            .lock()
            .unwrap()
            .as_ref()
            .filter(|a| a.meeting_id == meeting_id && a.source == Source::Helper)
            .map(|a| (a.run_id.clone(), a.tx.clone(), *a.engine.read().unwrap()));
        let Some((run, tx, engine)) = snapshot else {
            if mic_locale.is_none() {
                return Ok(json!({"runId":null,"startMs":0,"target":null}));
            }
            bail!(STOPPED);
        };
        let target = self.current_audio_target().context(STOPPED)?;
        if mic_locale.is_some() {
            if Switch::status(&tx).await.context(STOPPED)? {
                bail!("Speechmatics を終了してから同時翻訳を開始してください。");
            }
            self.check_engine(engine)?;
            if engine == EngineId::Mac {
                // モデルの初回取得中も録音停止できるよう、録音ロックはまだ取らない。
                let helper = self.helper().context(STOPPED)?;
                let ok = helper
                    .call("prepare_caption_languages", json!({}), Duration::from_secs(90))
                    .await
                    .is_ok_and(|r| r["ready"] == true);
                if !ok {
                    bail!(
                        "Mac内蔵の日本語と英語の音声認識を準備できませんでした。言語モデルと音声認識の許可を確認してください。"
                    );
                }
            }
        }
        let _guard = self.recording_lock.lock().await;
        let _switch = self
            .speechmatics_lock
            .try_lock()
            .map_err(|_| anyhow!("文字起こしの切り替え中です。"))?;
        let restore = self
            .active
            .lock()
            .unwrap()
            .as_ref()
            .filter(|a| a.run_id == run && (mic_locale.is_none() || *a.engine.read().unwrap() == engine))
            .context(STOPPED)?
            .caption_restore
            .clone();
        if mic_locale.is_none() && restore.is_none() {
            return Ok(json!({"runId":run,"startMs":0,"target":target}));
        }
        if mic_locale.is_some() {
            if self.current_audio_target().as_deref() != Some(&target) {
                bail!("録音対象が変わりました。対象を確認して字幕を再開してください。");
            }
            if Switch::status(&tx).await.context(STOPPED)? {
                bail!("Speechmatics を終了してから同時翻訳を開始してください。");
            }
            let helper = self.helper().context(STOPPED)?;
            let previous = self.capture_args.lock().unwrap().clone().context(STOPPED)?;
            if let Err(error) = self.select_caption_target(&helper, &target).await {
                self.restore_caption_target(&previous).await?;
                return Err(error);
            }
            self.active
                .lock()
                .unwrap()
                .as_mut()
                .context(STOPPED)?
                .caption_restore
                .get_or_insert(previous);
        }
        let enabled = mic_locale.is_some();
        let (reply, ack) = tokio::sync::oneshot::channel();
        tx.send(SessionMsg::CaptionMode { mic_locale, reply })
            .map_err(|_| anyhow!(STOPPED))?;
        let start_ms = ack.await.context(STOPPED)?;
        if !enabled {
            let original = restore.context(STOPPED)?;
            self.active.lock().unwrap().as_mut().context(STOPPED)?.caption_restore = None;
            self.restore_caption_target(&original).await?;
        }
        Ok(json!({"runId":run,"startMs":start_ms,"target":self.current_audio_target()}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::meeting_start_tests::{helper, isolated_core};
    use crate::events::RecordingSink;

    #[tokio::test]
    async fn caption_target_is_isolated_and_restored_across_resume() {
        let dir = tempfile::tempdir().unwrap();
        let sink = Arc::new(RecordingSink::default());
        let core = isolated_core(dir.path(), sink.clone());
        *core.helper.write().unwrap() = Some(helper(dir.path()).await);
        std::fs::write(dir.path().join("release"), "").unwrap();
        let mid = core.create_meeting(None, None).unwrap().id;
        let run = core.start_transcription(&mid, None).await.unwrap();
        let original = core.capture_args.lock().unwrap().clone().unwrap();
        assert!(core.set_caption_mode(&mid, Some("fr".into())).await.is_err());
        assert!(core.set_caption_mode("other", Some("ja-JP".into())).await.is_err());

        std::fs::write(dir.path().join("no_tap"), "").unwrap();
        assert!(core.set_caption_mode(&mid, Some("ja-JP".into())).await.is_err());
        assert!(!core.caption_active());
        assert_eq!(core.capture_args.lock().unwrap().as_ref(), Some(&original));
        std::fs::remove_file(dir.path().join("no_tap")).unwrap();

        let info = core.set_caption_mode(&mid, Some("ja-JP".into())).await.unwrap();
        assert_eq!(info["runId"], run.id);
        assert_eq!(info["target"], "Google Chrome");
        assert!(info["startMs"].as_i64().unwrap() >= 0);
        assert!(core.caption_active());
        let current = core.capture_args.lock().unwrap().clone().unwrap();
        assert_eq!(current["browser"]["watch_elsewhere"], false);
        assert_eq!(current["browser"]["bundle_prefixes"], json!(["com.google.Chrome"]));
        assert_eq!(current["browser"]["call_prefixes"], json!([]));
        assert!(
            core.switch_speechmatics(&mid, true, false)
                .await
                .unwrap_err()
                .to_string()
                .contains("同時翻訳")
        );
        core.on_helper_event(json!({"t":"browser_elsewhere","ok":false,"name":"Microsoft Edge"}));
        assert_eq!(core.current_audio_target().as_deref(), Some("Google Chrome"));
        core.on_helper_event(json!({"t":"browser_audio","ok":false}));
        assert_eq!(sink.named("caption_invalidated").last().unwrap()["runId"], run.id);

        core.choose_capture_browser("Microsoft Edge").await.unwrap();
        let info = core.set_caption_mode(&mid, Some("en-US".into())).await.unwrap();
        assert_eq!(info["target"], "Microsoft Edge");
        assert_eq!(
            core.capture_args.lock().unwrap().as_ref().unwrap()["browser"]["bundle_prefixes"],
            json!(["com.microsoft.edgemac"])
        );
        core.set_caption_mode(&mid, None).await.unwrap();
        assert!(!core.caption_active());
        assert_eq!(core.capture_args.lock().unwrap().as_ref(), Some(&original));
        assert_eq!(core.get_settings().language, "ja-JP");
        core.stop_transcription(&mid).await.unwrap();
        assert!(core.set_caption_mode(&mid, Some("ja-JP".into())).await.is_err());
    }
}
