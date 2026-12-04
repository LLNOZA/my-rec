//! 文字起こしエンジン（設計書 5.2〜5.4）。同じ区間を受けて、同じ形の結果を返す。
use crate::helper::HelperClient;
use serde_json::json;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone, PartialEq)]
pub enum EngineError {
    /// 一時的な失敗。待てば送り直せる（通信エラー・429・5xx）
    Retryable { message: String, retry_after: Option<Duration> },
    /// 致命的。設定や許可を直すまで送れない（キー無効・許可がない・モデルがない）
    Fatal { message: String },
}
impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            EngineError::Retryable { message, .. } => write!(f, "retryable: {message}"),
            EngineError::Fatal { message } => write!(f, "fatal: {message}"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Transcript {
    pub text: String,
    /// 実際に使った仕組み（mac_analyzer / mac_legacy / openai）
    pub engine: String,
}

pub trait Engine: Send + Sync {
    fn transcribe<'a>(&'a self, wav: &'a Path, language: &'a str) -> BoxFut<'a, Result<Transcript, EngineError>>;
}

// ---- Mac 内蔵（ヘルパー経由）----
pub struct MacEngine {
    pub helper: Arc<HelperClient>,
    /// 単語登録（認識のヒント）
    pub hints: Hints,
}

/// 単語登録。設定を変えるとすぐ効くよう、コアと同じものを指す
pub type Hints = Arc<std::sync::RwLock<Vec<String>>>;

/// OpenAI に渡す prompt（長くなりすぎないように切る）
pub fn hints_prompt(terms: &[String]) -> Option<String> {
    let mut s = String::new();
    for t in terms {
        if s.chars().count() + t.chars().count() + 1 > 600 {
            break;
        }
        if !s.is_empty() {
            s.push('、');
        }
        s.push_str(t);
    }
    (!s.is_empty()).then_some(s)
}
impl Engine for MacEngine {
    fn transcribe<'a>(&'a self, wav: &'a Path, language: &'a str) -> BoxFut<'a, Result<Transcript, EngineError>> {
        Box::pin(async move {
            let r = self
                .helper
                .call("transcribe", json!({"path": wav.to_string_lossy(), "locale": language, "engine": "auto", "hints": self.hints.read().unwrap().clone()}), Duration::from_secs(120))
                .await;
            match r {
                Ok(v) => {
                    let used = v.get("engine").and_then(|x| x.as_str()).unwrap_or("auto");
                    Ok(Transcript { text: v.get("text").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(), engine: format!("mac_{used}") })
                }
                Err(e) if e.kind == "fatal" => Err(EngineError::Fatal { message: e.message }),
                Err(e) => Err(EngineError::Retryable { message: e.message, retry_after: None }),
            }
        })
    }
}

// ---- OpenAI ----
pub struct OpenAiEngine {
    pub client: reqwest::Client,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub hints: Hints,
}
impl OpenAiEngine {
    pub fn new(api_key: String) -> Self {
        OpenAiEngine {
            client: reqwest::Client::builder().timeout(Duration::from_secs(60)).build().expect("reqwest client"),
            base_url: std::env::var("MYREC_OPENAI_BASE_URL").unwrap_or_else(|_| "https://api.openai.com/v1".into()),
            api_key,
            model: std::env::var("MYREC_OPENAI_MODEL").unwrap_or_else(|_| "gpt-transcribe".into()),
            hints: Hints::default(),
        }
    }

    pub fn with_hints(mut self, hints: Hints) -> Self {
        self.hints = hints;
        self
    }

    /// キーが有効かを確かめる（モデル一覧を取る）
    pub async fn test(&self) -> Result<(), EngineError> {
        let r = self.client.get(format!("{}/models", self.base_url)).bearer_auth(&self.api_key).send().await;
        match r {
            Ok(r) if r.status().is_success() => Ok(()),
            Ok(r) => Err(classify(r.status().as_u16(), None, r.text().await.unwrap_or_default())),
            Err(e) => Err(EngineError::Retryable { message: e.to_string(), retry_after: None }),
        }
    }
}

pub fn classify(status: u16, retry_after: Option<Duration>, body: String) -> EngineError {
    let message = format!("HTTP {status}: {}", body.chars().take(300).collect::<String>());
    match status {
        429 | 500..=599 | 408 => EngineError::Retryable { message, retry_after },
        _ => EngineError::Fatal { message },
    }
}

fn lang_code(language: &str) -> &str {
    language.split(['-', '_']).next().unwrap_or("ja")
}

impl Engine for OpenAiEngine {
    fn transcribe<'a>(&'a self, wav: &'a Path, language: &'a str) -> BoxFut<'a, Result<Transcript, EngineError>> {
        Box::pin(async move {
            let bytes = tokio::fs::read(wav).await.map_err(|e| EngineError::Fatal { message: format!("read {}: {e}", wav.display()) })?;
            let part = reqwest::multipart::Part::bytes(bytes).file_name("segment.wav").mime_str("audio/wav").unwrap();
            let mut form = reqwest::multipart::Form::new()
                .part("file", part)
                .text("model", self.model.clone())
                .text("language", lang_code(language).to_string())
                .text("response_format", "json");
            if let Some(p) = hints_prompt(&self.hints.read().unwrap()) {
                form = form.text("prompt", p);
            }
            let r = self.client.post(format!("{}/audio/transcriptions", self.base_url)).bearer_auth(&self.api_key).multipart(form).send().await;
            match r {
                Ok(r) if r.status().is_success() => {
                    let v: serde_json::Value = r.json().await.map_err(|e| EngineError::Retryable { message: e.to_string(), retry_after: None })?;
                    Ok(Transcript { text: v.get("text").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(), engine: "openai".into() })
                }
                Ok(r) => {
                    let ra = r.headers().get("retry-after").and_then(|h| h.to_str().ok()).and_then(|s| s.parse::<u64>().ok()).map(Duration::from_secs);
                    let st = r.status().as_u16();
                    Err(classify(st, ra, r.text().await.unwrap_or_default()))
                }
                Err(e) => Err(EngineError::Retryable { message: e.to_string(), retry_after: None }),
            }
        })
    }
}

/// 17.35 サーバーの中継（`POST /v1/transcribe`）で OpenAI に文字にさせる。キーはサーバーにだけ置き、端末には渡さない。
/// 単語登録のヒントはサーバーが付ける
pub struct RelayEngine {
    pub client: reqwest::Client,
    pub base: String,
    pub token: String,
}
impl RelayEngine {
    pub fn new(base: &str, token: &str) -> Self {
        RelayEngine {
            client: reqwest::Client::builder().timeout(Duration::from_secs(90)).build().expect("reqwest client"),
            base: base.trim_end_matches('/').to_string(),
            token: token.to_string(),
        }
    }
}

/// 中継の答えを分ける：200 は文字、503（retryable）は送り直し、502（OpenAI が断った）と 401/403 は止める
pub fn classify_relay(status: u16, body: &serde_json::Value, retry_after: Option<Duration>) -> EngineError {
    let msg = body.get("message").and_then(|m| m.as_str()).unwrap_or("").to_string();
    let message = format!("サーバー {status}: {msg}");
    let retry_after = retry_after.or_else(|| body.get("retryAfter").and_then(|r| r.as_u64()).map(Duration::from_secs));
    match status {
        429 | 408 | 500 | 503 | 504 => EngineError::Retryable { message, retry_after },
        502 if body.get("error").and_then(|e| e.as_str()) == Some("retryable") => EngineError::Retryable { message, retry_after },
        _ => EngineError::Fatal { message },
    }
}

impl Engine for RelayEngine {
    fn transcribe<'a>(&'a self, wav: &'a Path, language: &'a str) -> BoxFut<'a, Result<Transcript, EngineError>> {
        Box::pin(async move {
            let bytes = tokio::fs::read(wav).await.map_err(|e| EngineError::Fatal { message: format!("read {}: {e}", wav.display()) })?;
            let r = self
                .client
                .post(format!("{}/v1/transcribe?language={}", self.base, lang_code(language)))
                .bearer_auth(&self.token)
                .header("Content-Type", "audio/wav")
                .body(bytes)
                .send()
                .await;
            match r {
                Ok(r) if r.status().is_success() => {
                    let v: serde_json::Value = r.json().await.map_err(|e| EngineError::Retryable { message: e.to_string(), retry_after: None })?;
                    Ok(Transcript { text: v.get("text").and_then(|x| x.as_str()).unwrap_or("").trim().to_string(), engine: "openai".into() })
                }
                Ok(r) => {
                    let st = r.status().as_u16();
                    let ra = r.headers().get("retry-after").and_then(|h| h.to_str().ok()).and_then(|s| s.parse::<u64>().ok()).map(Duration::from_secs);
                    let body: serde_json::Value = r.json().await.unwrap_or(serde_json::Value::Null);
                    Err(classify_relay(st, &body, ra))
                }
                Err(e) => Err(EngineError::Retryable { message: e.to_string(), retry_after: None }),
            }
        })
    }
}

/// 試験用：決まった文字列を返す、または失敗する
pub struct FakeEngine {
    pub f: Box<dyn Fn(&Path) -> Result<Transcript, EngineError> + Send + Sync>,
}
impl Engine for FakeEngine {
    fn transcribe<'a>(&'a self, wav: &'a Path, _language: &'a str) -> BoxFut<'a, Result<Transcript, EngineError>> {
        Box::pin(async move { (self.f)(wav) })
    }
}

#[cfg(test)]
mod relay_tests {
    use super::*;

    #[test]
    fn relay_errors_are_classified() {
        let retry = serde_json::json!({"error": "retryable", "message": "混んでいます", "retryAfter": 7});
        match classify_relay(503, &retry, None) {
            EngineError::Retryable { retry_after, .. } => assert_eq!(retry_after, Some(Duration::from_secs(7))),
            e => panic!("{e:?}"),
        }
        let fatal = serde_json::json!({"error": "fatal", "message": "キーが違います"});
        assert!(matches!(classify_relay(502, &fatal, None), EngineError::Fatal { .. }));
        assert!(matches!(classify_relay(403, &serde_json::Value::Null, None), EngineError::Fatal { .. }));
        assert!(matches!(classify_relay(429, &serde_json::Value::Null, None), EngineError::Retryable { .. }));
    }
}
