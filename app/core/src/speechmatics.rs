//! Speechmatics Realtime v2。1系統につき1接続で、時刻は送った音声の先頭からの相対値。
//! https://docs.speechmatics.com/api-ref/realtime-transcription-websocket
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::sync::mpsc::Receiver;
use tokio::time::{Duration, Instant, sleep_until, timeout};
use tokio_tungstenite::tungstenite::{
    Error, Message, client::IntoClientRequest, http::HeaderValue,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

const URL: &str = "wss://global.rt.speechmatics.com/v2/";
const AUTH_ERROR: &str = "Speechmatics の認証に失敗しました。APIキーと利用権限を確認してください。";
const DISCONNECTED: &str = "Speechmatics との接続が途切れました。";
const BAD_RESPONSE: &str = "Speechmatics の応答を読み取れませんでした。";
const IDLE: Duration = Duration::from_secs(15);

pub struct Stream(WebSocketStream<MaybeTlsStream<TcpStream>>);

#[derive(Clone, Debug)]
pub struct Caption {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
    pub speaker: Option<String>,
    pub is_final: bool,
}

/// 未ログイン時の明示的な接続テスト。認識開始を確認した後、音声は送らず閉じる。
pub async fn test(key: &str) -> Result<(), String> {
    let Stream(mut ws) = connect(key).await?;
    let _ = timeout(Duration::from_secs(1), ws.close(None)).await;
    Ok(())
}

pub async fn connect(key: &str) -> Result<Stream, String> {
    crate::install_tls_provider();
    let key = key.trim();
    if key.is_empty() {
        return Err(AUTH_ERROR.into());
    }
    let mut req = URL
        .into_client_request()
        .map_err(|_| "Speechmatics の接続先が不正です。")?;
    let mut auth = HeaderValue::from_str(&format!("Bearer {key}")).map_err(|_| AUTH_ERROR)?;
    auth.set_sensitive(true);
    req.headers_mut().insert("Authorization", auth);
    timeout(Duration::from_secs(15), async {
        let (mut ws, _) = connect_async(req).await.map_err(|e| match e {
            Error::Http(reply) if matches!(reply.status().as_u16(), 401 | 403) => AUTH_ERROR,
            _ => "Speechmatics に接続できませんでした。",
        })?;
        let start = json!({
            "message": "StartRecognition",
            "audio_format": {"type": "raw", "encoding": "pcm_s16le", "sample_rate": 16000},
            "transcription_config": {
                "language": "ja", "model": "enhanced", "max_delay": 1.5,
                "enable_partials": true, "diarization": "speaker"
            }
        });
        ws.send(Message::text(start.to_string()))
            .await
            .map_err(|_| DISCONNECTED)?;
        loop {
            let event = receive(&mut ws).await?;
            match event["message"].as_str() {
                Some("RecognitionStarted") => return Ok(Stream(ws)),
                Some("EndOfTranscript") => return Err(DISCONNECTED.into()),
                _ => {}
            }
        }
    })
    .await
    .map_err(|_| "Speechmatics の認識開始がタイムアウトしました。")?
}

// サーバーの reason や接続エラー全文は認証情報・入力内容を含み得るため転記しない。
async fn receive<S: AsyncRead + AsyncWrite + Unpin>(
    ws: &mut WebSocketStream<S>,
) -> Result<Value, String> {
    loop {
        match ws.next().await {
            Some(Ok(Message::Text(raw))) => {
                let event: Value = serde_json::from_str(&raw).map_err(|_| BAD_RESPONSE)?;
                match event["message"].as_str().ok_or(BAD_RESPONSE)? {
                    "Error" => {
                        return Err(match event["type"].as_str() {
                            Some("not_authorised" | "not_allowed") => AUTH_ERROR,
                            Some("quota_exceeded") => {
                                "Speechmatics の同時接続数が上限に達しました。"
                            }
                            Some("timelimit_exceeded") => {
                                "Speechmatics の利用時間が上限に達しました。"
                            }
                            Some("invalid_config" | "invalid_model" | "invalid_language") => {
                                "Speechmatics で日本語の Enhanced モデルを開始できませんでした。"
                            }
                            _ => "Speechmatics で音声認識に失敗しました。",
                        }
                        .into());
                    }
                    _ => return Ok(event),
                }
            }
            Some(Ok(Message::Pong(_))) => return Ok(Value::Null),
            Some(Ok(Message::Ping(_))) => continue, // tungstenite が Pong を返す
            _ => return Err(DISCONNECTED.into()),
        }
    }
}

impl Stream {
    pub async fn run(
        self,
        audio: Receiver<Vec<i16>>,
        output: impl FnMut(Caption) + Send,
    ) -> Result<(), String> {
        transcribe(self.0, audio, output).await
    }
}

async fn transcribe<S: AsyncRead + AsyncWrite + Unpin>(
    mut ws: WebSocketStream<S>,
    mut audio: Receiver<Vec<i16>>,
    output: impl FnMut(Caption),
) -> Result<(), String> {
    let mut captions = Captions {
        pending: None,
        output,
    };
    let mut sent = 0_u64;
    let mut ack = 0;
    let mut deadline = Instant::now() + IDLE;
    let mut ping_sent = false;
    let mut finishing = false;
    let mut flush_at = Instant::now();

    let result = loop {
        let message = tokio::select! {
            pcm = audio.recv(), if !finishing => match pcm {
                Some(samples) if samples.is_empty() => continue,
                Some(samples) => {
                    if sent == ack {
                        deadline = Instant::now() + IDLE;
                    }
                    sent += 1;
                    Message::binary(samples.into_iter().flat_map(i16::to_le_bytes).collect::<Vec<_>>())
                }
                None if sent == 0 => break Ok(()), // 準備直後に切り替えを取り消した場合
                None => {
                    finishing = true;
                    deadline = Instant::now() + Duration::from_secs(8);
                    Message::text(json!({"message": "EndOfStream", "last_seq_no": sent}).to_string())
                }
            },
            response = receive(&mut ws) => {
                let event = match response {
                    Ok(event) => event,
                    Err(e) => break Err(e),
                };
                if !finishing {
                    ping_sent = false;
                    if event["message"] == "AudioAdded" {
                        let Some(seq) = event["seq_no"].as_u64() else { break Err(BAD_RESPONSE.into()) };
                        if seq > ack {
                            ack = seq;
                            deadline = Instant::now() + IDLE;
                        }
                    } else if sent == ack {
                        deadline = Instant::now() + IDLE;
                    }
                }
                match event["message"].as_str() {
                    Some("EndOfTranscript") if finishing => break Ok(()),
                    Some("EndOfTranscript") => break Err(DISCONNECTED.into()),
                    Some("AddPartialTranscript" | "AddTranscript") => {
                        if event["metadata"]["transcript"].as_str().is_none() {
                            break Err(BAD_RESPONSE.into());
                        }
                        captions.update(&event);
                        if !event["metadata"]["transcript"].as_str().unwrap_or_default().trim().is_empty() {
                            flush_at = Instant::now() + Duration::from_secs(2);
                        }
                    }
                    _ => {}
                }
                continue;
            },
            _ = sleep_until(flush_at), if captions.pending.is_some() => {
                captions.flush();
                continue;
            },
            _ = sleep_until(deadline) => {
                if finishing || ping_sent || sent != ack {
                    break Err("Speechmatics の応答がタイムアウトしました。".into());
                }
                // 音声の入力待ちの系統も、切断に気付けるようにする。
                deadline = Instant::now() + IDLE;
                ping_sent = true;
                Message::Ping(Default::default())
            },
        };
        match timeout(Duration::from_secs(5), ws.send(message)).await {
            Err(_) => break Err("Speechmatics への送信がタイムアウトしました。".into()),
            Ok(Err(_)) => break Err(DISCONNECTED.into()),
            Ok(Ok(())) => {}
        }
    };
    // 異常終了でも受信済みの確定部分だけは残す。仮説は保存しない。
    captions.flush();
    let _ = timeout(Duration::from_secs(1), ws.close(None)).await;
    result
}

// 日本語の AddTranscript は「ござい」「ます。」のような短い単位で届く。
// pending はサーバーで確定済みの断片だけ。途中表示は毎回コピーに最新の仮説を足す。
struct Captions<F> {
    pending: Option<Caption>,
    output: F,
}

fn millis(value: &Value) -> Option<i64> {
    value.as_f64().map(|s| (s.max(0.0) * 1000.0).round() as i64)
}

impl<F: FnMut(Caption)> Captions<F> {
    fn flush(&mut self) {
        if let Some(mut line) = self.pending.take() {
            line.is_final = true;
            (self.output)(line);
        }
    }

    fn update(&mut self, event: &Value) {
        let meta = &event["metadata"];
        let text = meta["transcript"].as_str().unwrap_or_default();
        let start_ms = millis(&meta["start_time"]).unwrap_or_default();
        let end_ms = millis(&meta["end_time"]).unwrap_or(start_ms).max(start_ms);
        let results = event["results"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let tokens = results.iter().filter_map(|item| {
            let alt = &item["alternatives"][0];
            let content = alt["content"].as_str()?.trim();
            let speaker = alt["speaker"]
                .as_str()
                .filter(|s| !s.is_empty() && *s != "UU");
            (!content.is_empty()).then_some((item, content, speaker))
        });
        if event["message"] == "AddPartialTranscript" {
            let mut preview = self.pending.clone().unwrap_or_else(|| Caption {
                start_ms,
                end_ms,
                text: String::new(),
                speaker: tokens
                    .filter_map(|(_, _, speaker)| speaker)
                    .next()
                    .map(str::to_owned),
                is_final: false,
            });
            preview.text.push_str(text.trim_end());
            preview.end_ms = preview.end_ms.max(end_ms);
            (self.output)(preview);
            return;
        }
        // metadata の空白・表記を保ち、話者交代と文末は単語ごとの時刻で区切る。
        let mut rest = text;
        for (item, content, speaker) in tokens {
            let Some(pos) = rest.find(content) else {
                continue;
            };
            let (part, tail) = rest.split_at(pos + content.len());
            rest = tail;
            let start = millis(&item["start_time"]).unwrap_or(start_ms);
            let end = millis(&item["end_time"]).unwrap_or(end_ms);
            self.append(part, speaker, start, end, item["is_eos"] == true);
        }
        if !rest.trim().is_empty() {
            self.append(rest, None, start_ms, end_ms, false);
        }
        if let Some(line) = self.pending.clone() {
            (self.output)(line);
        }
    }

    fn append(&mut self, part: &str, speaker: Option<&str>, start: i64, end: i64, eos: bool) {
        if let Some(line) = &self.pending {
            let changed = line
                .speaker
                .as_deref()
                .zip(speaker)
                .is_some_and(|(a, b)| a != b);
            let long = line.text.chars().count() >= 64 || start - line.start_ms >= 10_000;
            if changed
                || start - line.end_ms >= 1200
                || (long && !part.starts_with(['。', '、', '？', '！']))
            {
                self.flush();
            }
        }
        let line = self.pending.get_or_insert_with(|| Caption {
            start_ms: start,
            end_ms: start,
            text: String::new(),
            speaker: None,
            is_final: false,
        });
        if line.speaker.is_none() {
            line.speaker = speaker.map(str::to_owned);
        }
        line.end_ms = line.end_ms.max(end);
        line.text.push_str(if line.text.is_empty() {
            part.trim_start()
        } else {
            part
        });
        if eos || part.trim_end().ends_with(['。', '？', '！', '?', '!']) {
            self.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::DuplexStream;
    use tokio_tungstenite::tungstenite::protocol::Role;

    fn fragment(text: &str, start: f64, end: f64, speaker: &str) -> Value {
        json!({
            "message": "AddTranscript",
            "metadata": {"start_time":start, "end_time":end, "transcript":text},
            "results": [{"start_time":start, "end_time":end,
                "alternatives": [{"speaker":speaker, "content":text}]}]
        })
    }

    #[test]
    fn partials_replace_each_other_and_do_not_get_saved() {
        let mut lines = vec![];
        let mut captions = Captions {
            pending: None,
            output: |c| lines.push(c),
        };
        captions.update(&fragment("おはよう", 0.0, 0.52, "S1"));
        let mut partial = fragment("ござい", 0.48, 0.96, "S1");
        partial["message"] = json!("AddPartialTranscript");
        captions.update(&partial);
        partial["metadata"]["transcript"] = json!("ございます");
        captions.update(&partial);
        captions.update(&fragment("ござい", 0.48, 0.96, "S1"));
        captions.update(&fragment("ます。", 0.96, 1.56, "S1"));
        captions.flush();
        assert_eq!(lines[1].text, "おはようござい");
        assert_eq!(lines[2].text, "おはようございます");
        assert_eq!(lines.iter().filter(|l| l.is_final).count(), 1);
        let last = lines.last().unwrap();
        assert_eq!(last.text, "おはようございます。");
        assert_eq!((last.start_ms, last.end_ms), (0, 1560));
        assert_eq!(last.speaker.as_deref(), Some("S1"));
    }

    #[test]
    fn splits_at_word_boundaries_with_per_word_times() {
        let mut lines = vec![];
        let mut captions = Captions {
            pending: None,
            output: |c| lines.push(c),
        };
        let mut event = fragment("はい", 0.125, 0.6, "S1");
        event["metadata"] =
            json!({"transcript":"はい了解です。", "start_time":0.125, "end_time":1.6});
        event["results"]
            .as_array_mut()
            .unwrap()
            .push(fragment("了解です。", 0.7, 1.6, "S2")["results"][0].clone());
        captions.update(&event);
        assert_eq!(lines.len(), 2);
        assert!(lines.iter().all(|line| line.is_final));
        assert_eq!(lines[0].text, "はい");
        assert_eq!((lines[0].start_ms, lines[0].end_ms), (125, 600));
        assert_eq!(lines[1].speaker.as_deref(), Some("S2"));
        assert_eq!((lines[1].start_ms, lines[1].end_ms), (700, 1600));
    }

    // 外部接続なしで WebSocket の送受信と終了時の処理を検証する。
    async fn sockets() -> (WebSocketStream<DuplexStream>, WebSocketStream<DuplexStream>) {
        let (a, b) = tokio::io::duplex(4096);
        (
            WebSocketStream::from_raw_socket(a, Role::Client, None).await,
            WebSocketStream::from_raw_socket(b, Role::Server, None).await,
        )
    }

    #[tokio::test]
    async fn sends_little_endian_counts_audio_only_and_drains_until_end() {
        let (client, mut server) = sockets().await;
        let (tx, rx) = tokio::sync::mpsc::channel(3);
        tx.send(vec![0x1234, -2]).await.unwrap();
        tx.send(vec![]).await.unwrap();
        tx.send(vec![0]).await.unwrap();
        drop(tx);
        let mut lines = vec![];
        let run = transcribe(client, rx, |c| lines.push(c));
        let peer = async {
            assert_eq!(
                server.next().await.unwrap().unwrap(),
                Message::binary(vec![0x34, 0x12, 0xfe, 0xff])
            );
            assert_eq!(
                server.next().await.unwrap().unwrap(),
                Message::binary(vec![0, 0])
            );
            assert_eq!(
                receive(&mut server).await.unwrap(),
                json!({"message":"EndOfStream","last_seq_no":2})
            );
            for event in [
                fragment("末尾", 0.0, 0.5, "UU"),
                json!({"message":"EndOfTranscript"}),
            ] {
                server.send(Message::text(event.to_string())).await.unwrap();
            }
        };
        let (result, _) = tokio::join!(run, peer);
        result.unwrap();
        let last = lines.last().unwrap();
        assert!(last.is_final);
        assert_eq!(last.text, "末尾");
        assert!(last.speaker.is_none());
    }

    #[tokio::test]
    async fn no_audio_is_a_clean_stop() {
        let (client, _server) = sockets().await;
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        drop(tx);
        transcribe(client, rx, |_| panic!("unexpected caption"))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn error_discards_only_partial_and_does_not_expose_reason() {
        let (client, mut server) = sockets().await;
        let (_tx, rx) = tokio::sync::mpsc::channel(1);
        let mut partial = fragment("仮説", 0.5, 0.9, "S1");
        partial["message"] = json!("AddPartialTranscript");
        let error = json!({"message":"Error","type":"not_authorised","reason":"sensitive"});
        for event in [fragment("保存", 0.0, 0.5, "S1"), partial, error] {
            server.send(Message::text(event.to_string())).await.unwrap();
        }
        let mut lines = vec![];
        let err = transcribe(client, rx, |c| {
            if c.is_final {
                lines.push(c.text)
            }
        })
        .await
        .unwrap_err();
        assert_eq!(err, AUTH_ERROR);
        assert_eq!(lines, ["保存"]);
    }
}

#[cfg(test)]
impl Stream {
    pub(crate) async fn from_test_socket(socket: TcpStream) -> Self {
        use tokio_tungstenite::tungstenite::protocol::Role;
        Self(
            WebSocketStream::from_raw_socket(MaybeTlsStream::Plain(socket), Role::Client, None)
                .await,
        )
    }
}
