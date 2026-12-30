//! 翻訳のための端末認証。会議のメモ・名前・識別子や音声は送らない。
use super::*;

impl Core {
    pub async fn caption_available(&self) -> Result<()> {
        let c = self.bot_client().context("同時翻訳には設定画面でのログインが必要です")?;
        let response = c
            .http()
            .get(format!("{}/v1/translate/status", c.base))
            .bearer_auth(&c.token)
            .timeout(Duration::from_secs(5))
            .send()
            .await
            .map_err(|_| anyhow!("翻訳サーバーに接続できません。接続を確認してください。"))?;
        match response.status().as_u16() {
            401 | 403 => bail!("同時翻訳には、このMacでの再ログインが必要です。"),
            404 => bail!("サーバーを同時翻訳に対応する版に更新してください。"),
            200 => {}
            _ => bail!("翻訳サービスの状態を確認できません。"),
        }
        let status = response.json::<Value>().await.unwrap_or_default();
        if status["available"] != true {
            match status["reason"].as_str() {
                Some("anthropic_not_configured") => bail!("ブラウザ版の設定でClaudeのAPIキーを確認してください。"),
                Some("disabled") => bail!("サーバーで同時翻訳を停止しています。"),
                Some("rate_limited") => bail!("翻訳の利用上限に達しました。時間を置いて再開してください。"),
                Some("model_unavailable") => bail!("翻訳モデルを利用できません。Claudeの設定を確認してください。"),
                _ => bail!("翻訳サービスの状態を確認できません。"),
            }
        }
        Ok(())
    }

    /// 失敗時は状態コードと再開までの秒数だけを返す。エラー本文は表示・保存しない。
    pub async fn translate_caption(&self, body: &Value) -> std::result::Result<Value, (u16, u64)> {
        let c = self.bot_client().map_err(|_| (401, 0))?;
        let response = c
            .http()
            .post(format!("{}/v1/translate", c.base))
            .bearer_auth(&c.token)
            .timeout(Duration::from_secs(4))
            .json(body)
            .send()
            .await
            .map_err(|_| (0, 0))?;
        let status = response.status();
        if !status.is_success() {
            let wait = response
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok()?.parse().ok())
                .unwrap_or(0);
            return Err((status.as_u16(), wait));
        }
        let reply = response.json::<Value>().await.map_err(|_| (502, 0))?;
        if reply["requestId"] != body["requestId"] {
            return Err((502, 0));
        }
        Ok(reply)
    }
}
