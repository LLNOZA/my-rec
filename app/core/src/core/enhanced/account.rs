//! 端末トークンに紐づく設定。キー本体を取得する API は持たない。
use super::*;
use reqwest::{Method, StatusCode};

const CHANGED: &str = "アカウントが変わりました。設定を開き直してください。";
const INVALID: &str = "Speechmatics 設定の応答を確認できませんでした。";
const UNCONFIRMED: &str = "Speechmatics の保存結果を確認できませんでした。登録状態を再確認してください。";
const NO_CONNECTION: &str = "Speechmatics 設定を取得できません。サーバーとの接続を確認してください。";

#[derive(Default)]
pub(super) struct Status {
    pub configured: bool,
    pub updated_at: Option<String>,
    pub verified: Option<bool>,
}

impl Status {
    fn parse(data: &Value) -> Result<Self> {
        // サーバーから来た文字列をそのまま画面へ出さない。時刻以外は真偽値だけ。
        let configured = data["configured"].as_bool().context(INVALID)?;
        let updated_at = match data.get("updatedAt") {
            Some(Value::Null) => None,
            Some(Value::String(s)) if chrono::DateTime::parse_from_rfc3339(s).is_ok() => Some(s.clone()),
            _ => bail!(INVALID),
        };
        let verified = match data.get("verified") {
            Some(Value::Null) => None,
            Some(Value::Bool(v)) => Some(*v),
            _ => bail!(INVALID),
        };
        Ok(Self {
            configured,
            updated_at,
            verified,
        })
    }
}

/// 操作の開始時に決めたユーザーと端末認証を、処理途中で別のものに差し替えない。
#[derive(PartialEq)]
pub(super) struct Account {
    base: String,
    token: String,
    user: String,
}

impl Core {
    pub(super) fn speechmatics_account(&self) -> Result<Option<Account>> {
        let st = self.settings.read().unwrap();
        let bot = self.bot.read().unwrap();
        match bot.as_ref() {
            Some(c)
                if st.server_token_set
                    && !c.token.is_empty()
                    && c.base == st.server_url.trim().trim_end_matches('/') =>
            {
                Ok(Some(Account {
                    base: c.base.clone(),
                    token: c.token.clone(),
                    user: st.account_user_id.clone(),
                }))
            }
            None if !st.server_token_set && st.account_email.is_empty() => Ok(None),
            // キーチェーン確認中やログイン手続きの途中を「未ログイン」として扱わない。
            _ => bail!("ログイン状態を確認できません。しばらくしてから再確認してください。"),
        }
    }

    pub(super) fn check_speechmatics_owner(&self, owner: Option<&Account>) -> Result<()> {
        if self.speechmatics_account()?.as_ref() != owner {
            bail!(CHANGED);
        }
        Ok(())
    }
}

impl Account {
    async fn request(&self, core: &Core, method: Method, suffix: &str, body: Option<Value>) -> Result<Value> {
        core.check_speechmatics_owner(Some(self))?;
        let url = reqwest::Url::parse(&format!("{}/v1/speechmatics{suffix}", self.base))
            .map_err(|_| anyhow!(NO_CONNECTION))?;
        if url.scheme() != "https" && !matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost")) {
            bail!("Speechmatics のキーの同期には HTTPS 接続が必要です。");
        }
        // 307/308 のときも、APIキーの入った本文を転送先に渡さない。
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|_| anyhow!(NO_CONNECTION))?;
        let write = method == Method::PUT;
        let mut request = http.request(method, url).bearer_auth(&self.token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request
            .send()
            .await
            .map_err(|_| anyhow!(if write { UNCONFIRMED } else { NO_CONNECTION }))?;
        core.check_speechmatics_owner(Some(self))?;
        // 本文、URL、トークン、サーバーやライブラリの生のエラーは転記しない。
        match response.status() {
            StatusCode::OK => {}
            StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
                bail!("Speechmatics 設定には再ログインが必要です。")
            }
            StatusCode::NOT_FOUND => bail!("サーバーが Speechmatics の設定に対応していません。"),
            StatusCode::CONFLICT => bail!("登録状態が変わりました。Speechmatics の設定を再確認してください。"),
            StatusCode::TOO_MANY_REQUESTS => bail!("しばらく待ってから Speechmatics を再度お試しください。"),
            StatusCode::SERVICE_UNAVAILABLE if suffix == "/token" => {
                bail!("アカウントの Speechmatics API キーと利用権限を確認してください。")
            }
            _ if write => bail!(UNCONFIRMED),
            _ => bail!(NO_CONNECTION),
        }
        let data = response.json::<Value>().await.map_err(|_| anyhow!(INVALID))?;
        core.check_speechmatics_owner(Some(self))?;
        Ok(data)
    }

    pub(super) async fn status(&self, core: &Core) -> Result<Status> {
        Status::parse(&self.request(core, Method::GET, "", None).await?)
    }

    pub(super) async fn save(&self, core: &Core, key: Option<&str>, only_if_empty: bool) -> Result<()> {
        let mut body = json!({"key":key});
        if only_if_empty {
            body["onlyIfEmpty"] = json!(true);
        }
        let result = self.request(core, Method::PUT, "", Some(body)).await;
        let saved = match result {
            Ok(value) => Status::parse(&value)?,
            Err(e) => {
                // 書き込みの結果が不明な場合も送信し直さない。状態だけ再取得する。
                if e.to_string() == UNCONFIRMED {
                    let _ = self.status(core).await;
                }
                return Err(e);
            }
        };
        let current = self.status(core).await.map_err(|_| anyhow!(UNCONFIRMED))?;
        if saved.configured != key.is_some()
            || saved.configured != current.configured
            || saved.updated_at != current.updated_at
        {
            bail!(UNCONFIRMED);
        }
        Ok(())
    }

    pub(super) async fn test(&self, core: &Core) -> Result<bool> {
        let response = self.request(core, Method::POST, "/test", Some(json!({}))).await?;
        response["ok"].as_bool().context(INVALID)
    }

    pub(super) async fn temporary_token(&self, core: &Core) -> Result<String> {
        let mut response = self
            .request(core, Method::POST, "/token", Some(json!({})))
            .await?;
        let Value::String(token) = response["token"].take() else {
            bail!(INVALID)
        };
        if token.is_empty() || !token.bytes().all(|b| b.is_ascii_graphic()) {
            bail!(INVALID);
        }
        Ok(token)
    }
}
