//! 秘密の保管：macOS はキーチェーン、それ以外は権限 0600 のファイル
use anyhow::Result;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[cfg(target_os = "macos")]
const SERVICE: &str = "jp.myrec";

#[derive(Clone)]
pub struct Secrets {
    /// None ならキーチェーン。Some ならそのフォルダのファイル（試験・非 macOS 用）
    file_dir: Option<PathBuf>,
    /// キーチェーンから読んだ値の控え。署名が変わった版ではキーチェーンが確認ダイアログを出すので、
    /// 読むのは1項目につき1回だけにする（読むたびに確認を出したり、待たせたりしない）
    cache: Arc<Mutex<HashMap<String, Option<String>>>>,
}

impl Secrets {
    pub fn keychain() -> Self {
        let file_dir = if cfg!(target_os = "macos") { None } else { Some(std::env::temp_dir().join("myrec-secrets")) };
        Secrets { file_dir, cache: Default::default() }
    }
    pub fn files(dir: PathBuf) -> Self {
        Secrets { file_dir: Some(dir), cache: Default::default() }
    }

    /// キーチェーンを使うか（確認ダイアログで待たされる可能性があるか）
    pub fn is_keychain(&self) -> bool {
        self.file_dir.is_none()
    }

    /// 保存状態だけを表示するため、値もキャッシュも読まない。
    pub(crate) fn contains(&self, account: &str) -> bool {
        if let Some(dir) = &self.file_dir {
            return dir.join(account).metadata().is_ok_and(|m| m.len() > 0);
        }
        #[cfg(target_os = "macos")]
        {
            use security_framework::item::{ItemClass, ItemSearchOptions};
            ItemSearchOptions::new()
                .class(ItemClass::generic_password())
                .service(SERVICE)
                .account(account)
                .load_attributes(true)
                .search()
                .is_ok_and(|items| !items.is_empty())
        }
        #[cfg(not(target_os = "macos"))]
        false
    }

    pub fn get(&self, account: &str) -> Option<String> {
        if self.file_dir.is_none() {
            if let Some(v) = self.cache.lock().unwrap().get(account) {
                return v.clone();
            }
            let v = self.get_uncached(account);
            self.cache.lock().unwrap().insert(account.to_string(), v.clone());
            return v;
        }
        self.get_uncached(account)
    }

    pub(crate) fn get_uncached(&self, account: &str) -> Option<String> {
        match &self.file_dir {
            Some(d) => std::fs::read_to_string(d.join(account)).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            None => {
                #[cfg(target_os = "macos")]
                {
                    security_framework::passwords::get_generic_password(SERVICE, account).ok().and_then(|b| String::from_utf8(b).ok())
                }
                #[cfg(not(target_os = "macos"))]
                {
                    None
                }
            }
        }
    }

    pub fn set(&self, account: &str, value: Option<&str>) -> Result<()> {
        self.cache.lock().unwrap().remove(account);
        let r = self.set_uncached(account, value);
        if r.is_ok() && self.file_dir.is_none() {
            self.cache.lock().unwrap().insert(account.to_string(), value.map(str::to_string));
        }
        r
    }

    fn set_uncached(&self, account: &str, value: Option<&str>) -> Result<()> {
        match &self.file_dir {
            Some(d) => {
                std::fs::create_dir_all(d)?;
                let p = d.join(account);
                match value {
                    Some(v) => {
                        std::fs::write(&p, v)?;
                        #[cfg(unix)]
                        {
                            use std::os::unix::fs::PermissionsExt;
                            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600))?;
                        }
                    }
                    None => {
                        let _ = std::fs::remove_file(p);
                    }
                }
                Ok(())
            }
            None => {
                #[cfg(target_os = "macos")]
                {
                    match value {
                        Some(v) => security_framework::passwords::set_generic_password(SERVICE, account, v.as_bytes())?,
                        None => {
                            let _ = security_framework::passwords::delete_generic_password(SERVICE, account);
                        }
                    }
                }
                Ok(())
            }
        }
    }
}

pub const OPENAI_KEY: &str = "openai_api_key";
pub const SERVER_TOKEN: &str = "server_token";
