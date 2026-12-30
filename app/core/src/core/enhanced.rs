//! 既定エンジンを変えずに、この Mac で進行中の記録だけを切り替える。
use super::*;
use crate::{session::Switch, speechmatics};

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

impl Core {
    pub fn set_speechmatics_key(&self, key: Option<&str>) -> Result<()> {
        let value = key.map(str::trim);
        if value.is_some_and(|s| {
            s.is_empty() || s.len() > 2048 || !s.bytes().all(|b| b.is_ascii_graphic())
        }) {
            bail!("Speechmatics のAPIキーを確認してください。");
        }
        self.secrets
            .set(KEY, value)
            .map_err(|_| anyhow!("キーチェーンを更新できませんでした。"))
    }

    pub async fn speechmatics_status(&self) -> Result<Value> {
        let secrets = self.secrets.clone();
        let (configured, existing) =
            tokio::task::spawn_blocking(move || (secrets.get(KEY).is_some(), has_existing_key()))
                .await?;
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
        Ok(json!({"configured":configured,"hasExisting":existing,"meetingId":meeting,"active":active}))
    }

    pub async fn switch_speechmatics(
        &self,
        meeting_id: &str,
        enabled: bool,
        use_existing: bool,
    ) -> Result<()> {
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
            let secrets = self.secrets.clone();
            let message = if use_existing {
                "このMacの既存キーを読み取れませんでした。キーチェーンのアクセス許可を確認するか、APIキーを登録してください。"
            } else {
                "Speechmatics のAPIキーを登録してください。"
            };
            let key = tokio::task::spawn_blocking(move || {
                if use_existing {
                    existing_key()
                } else {
                    secrets.get(KEY)
                }
            })
            .await?
            .context(message)?;
            // 準備が失敗しても元の認識を続ける。接続待ちで録音終了を妨げない。
            let pair = tokio::try_join!(speechmatics::connect(&key), speechmatics::connect(&key))
                .map_err(anyhow::Error::msg)?;
            Some((pair, self.queue.clone(), tokio::runtime::Handle::current()))
        } else {
            None
        };
        Switch::change(&tx, streams).await.context(STOPPED)
    }
}
