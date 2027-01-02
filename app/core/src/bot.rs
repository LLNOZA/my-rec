//! ボット用サーバーとの通信（CONTRACTS.md 4）
use anyhow::{bail, Context, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::Path;
use std::time::Duration;
use tokio::sync::mpsc;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerBot {
    pub id: String,
    pub meeting_id: String,
    pub status: String,
    pub recall_bot_id: Option<String>,
    pub recording_started_at: Option<String>,
    pub audio_ready: bool,
    pub error: Option<String>,
    #[serde(default)]
    pub events: Vec<serde_json::Value>,
}

#[derive(Clone)]
pub struct BotClient {
    pub base: String,
    pub token: String,
    http: reqwest::Client,
}

impl BotClient {
    pub fn new(base: &str, token: &str) -> Self {
        // WebSocket の TLS が、暗号の実装を決められずに panic しないように（lib.rs）
        crate::install_tls_provider();
        BotClient {
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
            http: reqwest::Client::builder().timeout(Duration::from_secs(30)).build().expect("http"),
        }
    }

    pub(crate) fn http(&self) -> &reqwest::Client {
        &self.http
    }

    pub(crate) async fn check(r: reqwest::Response) -> Result<reqwest::Response> {
        if r.status().is_success() {
            return Ok(r);
        }
        let st = r.status();
        let body = r.text().await.unwrap_or_default();
        let msg = serde_json::from_str::<serde_json::Value>(&body)
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str().map(str::to_string)).or_else(|| v.get("message").and_then(|e| e.as_str().map(str::to_string))))
            .unwrap_or(body);
        bail!("サーバー {st}: {msg}")
    }

    /// サーバーの置き場のファイルを、期限つき URL（2 時間）にする
    pub async fn sign_file(&self, key: &str) -> Result<String> {
        let r = self.http.post(format!("{}/v1/files-sign", self.base)).bearer_auth(&self.token).json(&json!({"key": key})).send().await?;
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        let u = v.get("url").and_then(|u| u.as_str()).context("url がない")?;
        Ok(format!("{}{}", self.base, u))
    }

    /// 17.37 サーバーの答えを確かめる（失敗なら、サーバーの日本語の message を出す）
    async fn check_msg(r: reqwest::Response) -> Result<serde_json::Value> {
        let st = r.status();
        let body = r.text().await.unwrap_or_default();
        let v: serde_json::Value = serde_json::from_str(&body).unwrap_or(serde_json::Value::Null);
        if st.is_success() {
            return Ok(v);
        }
        let msg = v.get("message").and_then(|m| m.as_str()).map(str::to_string).unwrap_or(body);
        bail!("{msg}")
    }

    fn prep_query(keys: &[String]) -> String {
        keys.iter().map(|k| format!("key={}", pct(k))).collect::<Vec<_>>().join("&")
    }

    /// 17.37 予定の議題・前提と資料（keys の順に探す）
    pub async fn event_prep(&self, keys: &[String]) -> Result<serde_json::Value> {
        let r = self.http.get(format!("{}/v1/event-prep?{}", self.base, Self::prep_query(keys))).bearer_auth(&self.token).send().await?;
        Self::check_msg(r).await
    }

    pub async fn put_event_prep(&self, key: &str, body: &serde_json::Value) -> Result<serde_json::Value> {
        let r = self.http.put(format!("{}/v1/event-prep?key={}", self.base, pct(key))).bearer_auth(&self.token).json(body).send().await?;
        Self::check_msg(r).await
    }

    pub async fn add_prep_file(&self, key: &str, name: &str, bytes: Vec<u8>) -> Result<serde_json::Value> {
        self.add_prep_file_with_ai(key, name, bytes, true).await
    }

    pub async fn add_prep_file_with_ai(&self, key: &str, name: &str, bytes: Vec<u8>, ai: bool) -> Result<serde_json::Value> {
        let flag = if ai { "" } else { "&ai=false" };
        let r = self
            .http
            .post(format!("{}/v1/event-prep/files?key={}&name={}{flag}", self.base, pct(key), pct(name)))
            .bearer_auth(&self.token)
            .header("Content-Type", "application/octet-stream")
            .body(bytes)
            .timeout(std::time::Duration::from_secs(180))
            .send()
            .await?;
        Self::check_msg(r).await
    }

    pub async fn prep_file_ai(&self, key: &str, file_id: &str, ai: bool) -> Result<serde_json::Value> {
        let r = self.http.patch(format!("{}/v1/event-prep/files/{}?key={}", self.base, pct(file_id), pct(key))).bearer_auth(&self.token).json(&json!({"ai": ai})).send().await?;
        Self::check_msg(r).await
    }

    pub async fn remove_prep_file(&self, key: &str, file_id: &str) -> Result<serde_json::Value> {
        let r = self.http.delete(format!("{}/v1/event-prep/files/{}?key={}", self.base, pct(file_id), pct(key))).bearer_auth(&self.token).send().await?;
        Self::check_msg(r).await
    }

    /// 資料を開く URL（期限つき）
    pub async fn prep_file_url(&self, file_id: &str) -> Result<String> {
        if !(8..=40).contains(&file_id.len()) || !file_id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-') {
            bail!("資料 ID が正しくありません");
        }
        let r = self.http.post(format!("{}/v1/prep-files/{}/url", self.base, pct(file_id))).bearer_auth(&self.token).send().await?;
        let v = Self::check_msg(r).await?;
        let u = v.get("url").and_then(|u| u.as_str()).context("url がない")?;
        let path = u.split_once('?').and_then(|(p, _)| p.strip_prefix("/v1/files/preps/"));
        if path.and_then(|p| p.split_once('/')).is_none_or(|(_, id)| id != file_id) || u.chars().any(char::is_control) {
            bail!("資料の URL が正しくありません");
        }
        Ok(format!("{}{}", self.base, u))
    }

    /// 17.35 サーバーに OpenAI のキーが入っているか（キーそのものは受け取らない。文字にするときは /v1/transcribe の中継）
    pub async fn openai_configured(&self) -> Result<bool> {
        let r = self.http.get(format!("{}/v1/config/openai", self.base)).bearer_auth(&self.token).send().await?;
        if r.status().as_u16() == 404 {
            return Ok(false); // 古いサーバー
        }
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        Ok(v.get("configured").and_then(|k| k.as_bool()).unwrap_or(false))
    }

    pub async fn create(&self, meeting_id: &str, meeting_url: &str, bot_name: &str, chat: Option<&str>) -> Result<ServerBot> {
        let r = self
            .http
            .post(format!("{}/v1/bots", self.base))
            .bearer_auth(&self.token)
            .json(&json!({"meetingId": meeting_id, "meetingUrl": meeting_url, "botName": bot_name, "chatMessage": chat}))
            .send()
            .await
            .context("サーバーに接続できません")?;
        Ok(Self::check(r).await?.json().await?)
    }

    pub async fn leave(&self, bot_id: &str) -> Result<ServerBot> {
        let r = self.http.post(format!("{}/v1/bots/{bot_id}/leave", self.base)).bearer_auth(&self.token).send().await?;
        Ok(Self::check(r).await?.json().await?)
    }

    pub async fn get(&self, bot_id: &str) -> Result<ServerBot> {
        let r = self.http.get(format!("{}/v1/bots/{bot_id}", self.base)).bearer_auth(&self.token).send().await?;
        Ok(Self::check(r).await?.json().await?)
    }

    /// 録音をダウンロードして保存する。拡張子は Content-Type から決める
    pub async fn download_audio(&self, bot_id: &str, dir: &Path) -> Result<std::path::PathBuf> {
        let r = self.http.get(format!("{}/v1/bots/{bot_id}/audio", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(600)).send().await?;
        let r = Self::check(r).await?;
        let ext = match r.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("") {
            t if t.contains("mpeg") => "mp3",
            t if t.contains("wav") => "wav",
            t if t.contains("ogg") => "ogg",
            t if t.contains("webm") => "webm",
            _ => "m4a",
        };
        let bytes = r.bytes().await?;
        anyhow::ensure!(!bytes.is_empty(), "録音が空です");
        tokio::fs::create_dir_all(dir).await?;
        let path = dir.join(format!("bot.{ext}"));
        let tmp = dir.join(format!("bot.{ext}.part"));
        tokio::fs::write(&tmp, &bytes).await?;
        tokio::fs::rename(&tmp, &path).await?;
        Ok(path)
    }

    /// 会議の要約を作ってもらう（サーバーが Claude に送る）。時間がかかるので長めに待つ
    pub async fn summarize(&self, body: &serde_json::Value) -> Result<serde_json::Value> {
        let r = self.http.post(format!("{}/v1/summarize", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(180)).json(body).send().await?;
        let st = r.status().as_u16();
        if st == 404 {
            bail!("サーバーが古いため、要約を作れません（サーバーを新しくしてください）");
        }
        if !r.status().is_success() {
            let v: serde_json::Value = r.json().await.unwrap_or_default();
            bail!("{}", v.get("message").and_then(|m| m.as_str()).unwrap_or("要約を作れませんでした"));
        }
        Ok(r.json().await?)
    }

    /// 会議名を付けてもらう（17.5。サーバーが Claude に送る）
    pub async fn title(&self, body: &serde_json::Value) -> Result<String> {
        let r = self.http.post(format!("{}/v1/title", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(90)).json(body).send().await?;
        if r.status().as_u16() == 404 {
            bail!("サーバーが古いため、会議名を付けられません（サーバーを新しくしてください）");
        }
        if !r.status().is_success() {
            let v: serde_json::Value = r.json().await.unwrap_or_default();
            bail!("{}", v.get("message").and_then(|m| m.as_str()).unwrap_or("会議名を付けられませんでした"));
        }
        let v: serde_json::Value = r.json().await?;
        v.get("title").and_then(|t| t.as_str()).map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).context("サーバーの応答に会議名がありません")
    }

    /// 会議について Claude に質問する（17.6）。答えと使ったモデルを返す
    /// すべての会議について質問する（17.12）。答えと根拠の会議（sources）を返す
    pub async fn ask_all(&self, body: &serde_json::Value) -> Result<serde_json::Value> {
        let r = self.http.post(format!("{}/v1/ask-all", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(400)).json(body).send().await?;
        if r.status().as_u16() == 404 {
            bail!("サーバーが古いため、質問できません（サーバーを新しくしてください）");
        }
        if !r.status().is_success() {
            let v: serde_json::Value = r.json().await.unwrap_or_default();
            bail!("{}", v.get("message").and_then(|m| m.as_str()).unwrap_or("Claude に質問できませんでした"));
        }
        Ok(r.json().await?)
    }

    pub async fn ask(&self, body: &serde_json::Value) -> Result<serde_json::Value> {
        let r = self.http.post(format!("{}/v1/ask", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(150)).json(body).send().await?;
        if r.status().as_u16() == 404 {
            bail!("サーバーが古いため、質問できません（サーバーを新しくしてください）");
        }
        if !r.status().is_success() {
            let v: serde_json::Value = r.json().await.unwrap_or_default();
            bail!("{}", v.get("message").and_then(|m| m.as_str()).unwrap_or("Claude に質問できませんでした"));
        }
        let v: serde_json::Value = r.json().await?;
        if v.get("answer").and_then(|t| t.as_str()).map(str::trim).unwrap_or("").is_empty() {
            bail!("サーバーの応答に答えがありません");
        }
        Ok(v)
    }

    /// 会議中の変化を、同じアカウントのほかの端末へ流す（17.11）
    pub async fn live_publish(&self, meeting_id: &str, kind: &str, data: &serde_json::Value, device: &str) -> Result<()> {
        let r = self
            .http
            .post(format!("{}/v1/live/{meeting_id}", self.base))
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(10))
            .json(&json!({"kind": kind, "data": data, "device": device}))
            .send()
            .await?;
        Self::check(r).await?;
        Ok(())
    }

    /// 会議中の字幕のうち、サーバーが短時間覚えている分（届かなかったものを取り直す）。古いサーバーなら空
    pub async fn live_recent(&self, meeting_id: &str) -> Result<Vec<serde_json::Value>> {
        let r = self.http.get(format!("{}/v1/live/{meeting_id}", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(10)).send().await?;
        if r.status().as_u16() == 404 {
            return Ok(vec![]);
        }
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        Ok(v["utterances"].as_array().cloned().unwrap_or_default())
    }

    /// 議事メモの共有リンク（17.10）：op は get / create / revoke
    pub async fn share_link(&self, meeting_id: &str, op: &str) -> Result<Option<String>> {
        let u = format!("{}/v1/shares/{meeting_id}", self.base);
        let rb = match op {
            "create" => self.http.post(&u).json(&json!({})),
            "revoke" => self.http.delete(&u),
            _ => self.http.get(&u),
        };
        let r = rb.bearer_auth(&self.token).send().await?;
        if r.status().as_u16() == 404 && op != "create" {
            return Ok(None);
        }
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        Ok(v.get("url").and_then(|x| x.as_str()).map(str::to_string))
    }

    /// 置き場にファイルを置く（キャプチャの画像など）
    pub async fn put_file(&self, key: &str, bytes: Vec<u8>) -> Result<()> {
        let r = self
            .http
            .put(format!("{}/v1/files/{key}", self.base))
            .bearer_auth(&self.token)
            .header("Content-Type", "application/octet-stream")
            .timeout(Duration::from_secs(120))
            .body(bytes)
            .send()
            .await?;
        Self::check(r).await?;
        Ok(())
    }

    /// 17.91 置き場の画像を消す
    pub async fn delete_file(&self, key: &str) -> Result<()> {
        let r = self.http.delete(format!("{}/v1/files/{key}", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(30)).send().await?;
        Self::check(r).await?;
        Ok(())
    }

    /// AI の窓口（/v1/issues・/v1/minutes など）に JSON を送り、答えを返す
    /// 17.17 Google カレンダーの窓口など：決まった形の JSON を読み書きする。失敗はサーバーの文をそのまま返す
    pub async fn call_json(&self, method: reqwest::Method, path: &str, body: Option<&serde_json::Value>, secs: u64) -> Result<serde_json::Value> {
        let mut rq = self.http.request(method, format!("{}{path}", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(secs));
        if let Some(b) = body {
            rq = rq.json(b);
        }
        let r = rq.send().await?;
        if r.status().as_u16() == 404 && path.starts_with("/v1/google/") && !path.contains("events") {
            bail!("サーバーが古いため、Google と直接つなげません（サーバーを新しくしてください）");
        }
        if !r.status().is_success() {
            let v: serde_json::Value = r.json().await.unwrap_or_default();
            bail!("{}", v.get("message").and_then(|m| m.as_str()).unwrap_or("サーバーにつながりませんでした"));
        }
        Ok(r.json().await?)
    }

    pub async fn post_ai(&self, path: &str, body: &serde_json::Value, secs: u64) -> Result<serde_json::Value> {
        let r = self.http.post(format!("{}{path}", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(secs)).json(body).send().await?;
        if r.status().as_u16() == 404 {
            bail!("サーバーが古いため、この機能を使えません（サーバーを新しくしてください）");
        }
        if !r.status().is_success() {
            let v: serde_json::Value = r.json().await.unwrap_or_default();
            bail!("{}", v.get("message").and_then(|m| m.as_str()).unwrap_or("Claude につながりませんでした"));
        }
        Ok(r.json().await?)
    }

    /// 単語登録の候補（同期した会議から Claude が挙げる）。apply なら、そのまま登録する（アカウントで1回の自動登録）
    pub async fn suggest_vocabulary(&self, apply: bool) -> Result<serde_json::Value> {
        let r = self.http.post(format!("{}/v1/vocabulary/suggest", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(180)).json(&json!({"apply": apply})).send().await?;
        if r.status().as_u16() == 404 {
            bail!("サーバーが古いため、候補を作れません");
        }
        if !r.status().is_success() {
            let v: serde_json::Value = r.json().await.unwrap_or_default();
            bail!("{}", v.get("message").and_then(|m| m.as_str()).unwrap_or("候補を作れませんでした"));
        }
        Ok(r.json().await?)
    }

    /// 単語登録（サーバーに置いたもの）。古いサーバーなら None
    /// 単語登録を、これまでの会議から自動で作ったか（古いサーバーなら true とみなす）
    pub async fn vocabulary_seeded(&self) -> Result<bool> {
        let r = self.http.get(format!("{}/v1/vocabulary", self.base)).bearer_auth(&self.token).send().await?;
        if r.status().as_u16() == 404 {
            return Ok(true);
        }
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        Ok(v.get("seededAt").map(|s| !s.is_null()).unwrap_or(true))
    }

    /// 17.41 ユーザーごとの設定のボットの名前（古いサーバーは None、まだ決めていなければ Some(None)）
    pub async fn pref_bot_name(&self) -> Result<Option<Option<String>>> {
        let r = self.http.get(format!("{}/v1/prefs", self.base)).bearer_auth(&self.token).send().await?;
        if r.status().as_u16() == 404 {
            return Ok(None);
        }
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        Ok(Some(v.get("botName").and_then(|b| b.as_str()).map(str::to_string)))
    }

    pub async fn put_bot_name(&self, name: &str) -> Result<()> {
        let r = self.http.put(format!("{}/v1/prefs", self.base)).bearer_auth(&self.token).json(&json!({"botName": name})).send().await?;
        if r.status().as_u16() == 404 {
            return Ok(());
        }
        Self::check(r).await?;
        Ok(())
    }

    pub async fn vocabulary(&self) -> Result<Option<(Vec<String>, Option<String>)>> {
        let r = self.http.get(format!("{}/v1/vocabulary", self.base)).bearer_auth(&self.token).send().await?;
        if r.status().as_u16() == 404 {
            return Ok(None);
        }
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        let terms = v.get("terms").and_then(|t| t.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
        Ok(Some((terms, v.get("updatedAt").and_then(|u| u.as_str()).map(str::to_string))))
    }

    pub async fn put_vocabulary(&self, terms: &[String]) -> Result<Option<String>> {
        let r = self.http.put(format!("{}/v1/vocabulary", self.base)).bearer_auth(&self.token).json(&json!({"terms": terms})).send().await?;
        if r.status().as_u16() == 404 {
            return Ok(None);
        }
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        Ok(v.get("updatedAt").and_then(|u| u.as_str()).map(str::to_string))
    }

    pub async fn usage(&self) -> Result<crate::model::Usage> {
        let r = self.http.get(format!("{}/v1/usage", self.base)).bearer_auth(&self.token).send().await?;
        Ok(Self::check(r).await?.json().await?)
    }

    /// 録画をサーバーの置き場に移してもらう（音声は自分で取る）。録画が大きいので長めに待つ。
    /// Ok(Some(ファイル名))：置いた。Ok(None)：録画がない（前のボット・前のサーバー）。Err(VideoNotReady)：作っている途中
    pub async fn archive_video(&self, bot_id: &str) -> Result<Option<String>> {
        let r = self.http.post(format!("{}/v1/bots/{bot_id}/archive-video", self.base)).bearer_auth(&self.token).timeout(Duration::from_secs(900)).send().await?;
        if r.status().as_u16() == 404 {
            return Ok(None);
        }
        if r.status().as_u16() == 409 {
            let body = r.text().await.unwrap_or_default();
            if body.contains("video_not_ready") {
                return Err(VideoNotReady.into());
            }
            bail!("サーバー 409: {body}");
        }
        let v: serde_json::Value = Self::check(r).await?.json().await?;
        Ok(v.get("video").and_then(|x| x.as_str()).map(str::to_string))
    }

    pub async fn ack_download(&self, bot_id: &str) -> Result<()> {
        let r = self.http.post(format!("{}/v1/bots/{bot_id}/ack-download", self.base)).bearer_auth(&self.token).send().await?;
        Self::check(r).await?;
        Ok(())
    }

    /// WebSocket（/v1/events）に 1 回つないでみる。つながれば Ok、だめなら理由。
    /// トークンが違えば「401」を含む理由が返る（TLS の握手までは通った、という意味になる）
    pub async fn probe_events(&self) -> std::result::Result<(), String> {
        let ws_url = self.base.replacen("http", "ws", 1) + "/v1/events";
        let mut req = tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(ws_url.as_str()).map_err(|e| e.to_string())?;
        req.headers_mut().insert("Authorization", format!("Bearer {}", self.token).parse().map_err(|_| "token".to_string())?);
        match tokio::time::timeout(Duration::from_secs(15), tokio_tungstenite::connect_async(req)).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(e)) => Err(e.to_string()),
            Err(_) => Err("timeout".into()),
        }
    }

    /// WebSocket で状態の変化を受け取り続ける。切れたら再接続する。
    /// 接続し直すたびに `reconnected` を送るので、受け手は状態を取り直す
    pub fn subscribe(&self, tx: mpsc::UnboundedSender<BotFeed>) -> tokio::task::JoinHandle<()> {
        let me = self.clone();
        crate::rt::spawn(async move {
            let mut delay = 1u64;
            let mut last_error: Option<String> = None;
            loop {
                let ws_url = me.base.replacen("http", "ws", 1) + "/v1/events";
                let mut req = match tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(ws_url.as_str()) {
                    Ok(r) => r,
                    Err(_) => return,
                };
                req.headers_mut().insert("Authorization", format!("Bearer {}", me.token).parse().unwrap());
                match tokio_tungstenite::connect_async(req).await {
                    Ok((mut ws, _)) => {
                        delay = 1;
                        last_error = None;
                        if tx.send(BotFeed::Connected).is_err() {
                            return;
                        }
                        while let Some(msg) = ws.next().await {
                            let Ok(msg) = msg else { break };
                            if let tokio_tungstenite::tungstenite::Message::Text(t) = msg {
                                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&t) {
                                    if v.get("type").and_then(|x| x.as_str()) == Some("live") {
                                        if tx.send(BotFeed::Live(v)).is_err() {
                                            return;
                                        }
                                    } else if v.get("type").and_then(|x| x.as_str()) == Some("bot") {
                                        if let Ok(b) = serde_json::from_value::<ServerBot>(v["bot"].clone()) {
                                            if tx.send(BotFeed::Bot(b)).is_err() {
                                                return;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        if tx.send(BotFeed::Disconnected).is_err() {
                            return;
                        }
                    }
                    Err(e) => {
                        if tx.is_closed() {
                            return;
                        }
                        // 同じ理由を何度も書かない
                        let why = e.to_string();
                        if last_error.as_deref() != Some(why.as_str()) {
                            crate::alog!("bot events: connect failed: {why}");
                            last_error = Some(why);
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(delay)).await;
                delay = (delay * 2).min(30);
            }
        })
    }
}

#[derive(Debug, Clone)]
pub enum BotFeed {
    Connected,
    Disconnected,
    Bot(ServerBot),
    /// 17.11：ほかの端末からの会議中の変化
    Live(serde_json::Value),
}

/// 録画を Recall がまだ作っている途中
#[derive(Debug)]
pub struct VideoNotReady;
impl std::fmt::Display for VideoNotReady {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("録画はまだ用意できていません")
    }
}
impl std::error::Error for VideoNotReady {}

/// URL の値として使えるように（RFC 3986 の予約されていない文字以外を %XX に）
pub fn pct(s: &str) -> String {
    let mut o = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            o.push(b as char);
        } else {
            o.push_str(&format!("%{b:02X}"));
        }
    }
    o
}
