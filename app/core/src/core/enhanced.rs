//! 既定エンジンを変えずに、この Mac で進行中の記録だけを切り替える。
use super::*;
use crate::{session::Switch, speechmatics};
mod account;
use account::{Account, Status};

const KEY: &str = "speechmatics_api_key";
const STOPPED: &str = "このMacではこの会議の文字起こしをしていません。";

/// 候補の表示には属性だけを使う。キーチェーンから値は取り出さない。
fn has_existing_key() -> bool {
    #[cfg(target_os = "macos")]
    {
        use security_framework::item::{ItemClass, ItemSearchOptions};
        ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service("Speechmatics - Codex API")
            .load_attributes(true)
            .search()
            .is_ok_and(|items| !items.is_empty())
    }
    #[cfg(not(target_os = "macos"))]
    false
}

/// 明示的に「既存キー」を選んだ時だけ、専用のサービス名に限って取り出す。
#[cfg(target_os = "macos")]
fn existing_key() -> Option<String> {
    use security_framework::item::{ItemClass, ItemSearchOptions, SearchResult};
    let mut found = ItemSearchOptions::new()
        .class(ItemClass::generic_password())
        .service("Speechmatics - Codex API")
        .load_data(true)
        .search()
        .ok()?;
    match found.pop()? {
        SearchResult::Data(bytes) => String::from_utf8(bytes).ok(),
        _ => None,
    }
}

#[cfg(not(target_os = "macos"))]
fn existing_key() -> Option<String> {
    None
}

const KEYCHAIN: &str = "このMacのキーチェーンを確認できませんでした。";
const MISSING: &str = "このMacに myrec 専用の Speechmatics API キーが登録されていません。";

fn validate_key(value: &str) -> Result<()> {
    if value.is_empty() || value.len() > 2048 || !value.bytes().all(|b| b.is_ascii_graphic()) {
        bail!("Speechmatics のAPIキーを確認してください。");
    }
    Ok(())
}

impl Core {
    async fn local_speechmatics_key(&self) -> Result<String> {
        let secrets = self.secrets.clone();
        let key = tokio::task::spawn_blocking(move || secrets.get_uncached(KEY))
            .await
            .map_err(|_| anyhow!(KEYCHAIN))?
            .context(MISSING)?;
        validate_key(&key)?;
        Ok(key)
    }

    pub async fn set_speechmatics_key(&self, key: Option<&str>) -> Result<()> {
        let value = key.map(str::trim);
        if let Some(v) = value {
            validate_key(v)?;
        }
        if let Some(account) = self.speechmatics_account()? {
            return account.save(self, value, false).await;
        }
        let secrets = self.secrets.clone();
        let value = value.map(str::to_owned);
        let saved = tokio::task::spawn_blocking(move || {
            secrets.set(KEY, value.as_deref()).is_ok() && secrets.get_uncached(KEY) == value
        })
        .await
        .map_err(|_| anyhow!(KEYCHAIN))?;
        if !saved {
            bail!("このMacのキーチェーンを更新できませんでした。");
        }
        self.check_speechmatics_owner(None)
    }

    /// 明示操作だけで、myrec 用のキーを本人の未登録アカウントにコピーする。
    pub async fn import_speechmatics_key(&self) -> Result<()> {
        let account = self
            .speechmatics_account()?
            .context("ログイン後にキーをコピーしてください。")?;
        if account.status(self).await?.configured {
            bail!("アカウントには既に Speechmatics API キーが登録されています。");
        }
        let key = self.local_speechmatics_key().await?;
        account.save(self, Some(&key), true).await
    }

    pub async fn test_speechmatics_key(&self) -> Result<Value> {
        let result: Result<bool> = async {
            if let Some(account) = self.speechmatics_account()? {
                return account.test(self).await;
            }
            let key = self.local_speechmatics_key().await?;
            self.check_speechmatics_owner(None)?;
            speechmatics::test(&key).await.map_err(anyhow::Error::msg)?;
            self.check_speechmatics_owner(None)?;
            Ok(true)
        }
        .await;
        let msg = match &result {
            Ok(true) => "Speechmatics に接続できました。".to_owned(),
            Ok(false) => {
                "接続を確認できません。Speechmatics のAPIキー、利用権限、通信状態を確認してください。".to_owned()
            }
            Err(error) => error.to_string(),
        };
        Ok(json!({"ok":matches!(result,Ok(true)),"message":msg}))
    }

    pub async fn speechmatics_status(&self) -> Result<Value> {
        let secrets = self.secrets.clone();
        let (local, existing) = tokio::task::spawn_blocking(move || {
            (secrets.contains(KEY), secrets.is_keychain() && has_existing_key())
        })
        .await
        .map_err(|_| anyhow!(KEYCHAIN))?;
        let owner = self.speechmatics_account();
        let scope = if matches!(owner, Ok(None)) {
            "local"
        } else {
            "account"
        };
        let state = match owner {
            Ok(Some(account)) => account.status(self).await,
            Ok(None) => Ok(Status {
                configured: local,
                ..Default::default()
            }),
            Err(e) => Err(e),
        };
        let (status, error) = match state {
            Ok(s) => (s, None),
            Err(e) => (Status::default(), Some(e.to_string())),
        };
        let current = self
            .active
            .lock()
            .unwrap()
            .as_ref()
            .map(|a| (a.meeting_id.clone(), a.tx.clone()));
        let (meeting, active) = match current {
            Some((id, tx)) => (Some(id), Switch::status(&tx).await.unwrap_or(false)),
            None => (None, false),
        };
        Ok(json!({
            "scope":scope,"configured":status.configured,"hasLocal":local,"hasExisting":existing,
            "updatedAt":status.updated_at,"verified":status.verified,"syncError":error,
            "meetingId":meeting,"active":active
        }))
    }

    /// 接続の度に本人用の一時キーを1回だけ発行する。都度利用のキーはこのMacの中で直接使う。
    async fn recognition_key(&self, use_existing: bool) -> Result<(String, Option<Account>)> {
        let owner = self.speechmatics_account()?;
        let key = if use_existing {
            let keychain = self.secrets.is_keychain();
            tokio::task::spawn_blocking(move || if keychain { existing_key() } else { None })
                .await
                .map_err(|_| anyhow!(KEYCHAIN))?
                .context(
                    "このMacの既存キーを読み取れませんでした。キーチェーンのアクセス許可を確認してください。",
                )?
        } else if let Some(account) = &owner {
            account.temporary_token(self).await?
        } else {
            self.local_speechmatics_key().await?
        };
        self.check_speechmatics_owner(owner.as_ref())?;
        Ok((key, owner))
    }

    pub async fn switch_speechmatics(&self, meeting_id: &str, enabled: bool, use_existing: bool) -> Result<()> {
        let _guard = self
            .speechmatics_lock
            .try_lock()
            .map_err(|_| anyhow!("文字起こしの切り替え中です。"))?;
        if enabled && self.caption_active() {
            bail!("同時翻訳を終了してから Speechmatics に切り替えてください。");
        }
        // この送信先は1回の記録専用。接続中に会議を終了・再開しても次の記録には届かない。
        let tx = self
            .active
            .lock()
            .unwrap()
            .as_ref()
            .filter(|a| a.meeting_id == meeting_id)
            .map(|a| a.tx.clone())
            .context(STOPPED)?;
        if Switch::status(&tx).await.context(STOPPED)? == enabled {
            return Ok(());
        }
        let streams = if enabled {
            let (key, owner) = self.recognition_key(use_existing).await?;
            // 準備が失敗しても元の認識を続ける。接続待ちで録音終了を妨げない。
            let pair = tokio::try_join!(speechmatics::connect(&key), speechmatics::connect(&key))
                .map_err(anyhow::Error::msg)?;
            drop(key);
            self.check_speechmatics_owner(owner.as_ref())?;
            Some((pair, self.queue.clone(), tokio::runtime::Handle::current()))
        } else {
            None
        };
        Switch::change(&tx, streams).await.context(STOPPED)
    }
}

#[cfg(test)]
mod tests;
