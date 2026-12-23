//! 実際のセッションの入力列を通す。音は合成し、接続先はループバックだけ。
use super::*;
use crate::{events::RecordingSink, queue::Queue, speechmatics::Stream, vad::EnergyDetector};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    net::{TcpListener, TcpStream},
    runtime::Handle,
    time::{Duration, timeout},
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{Message, protocol::Role},
};

type Peer = WebSocketStream<TcpStream>;
type Tx = std::sync::mpsc::Sender<SessionMsg>;

async fn pair() -> (Stream, Peer) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap())
        .await
        .unwrap();
    let (server, _) = listener.accept().await.unwrap();
    (
        Stream::from_test_socket(client).await,
        WebSocketStream::from_raw_socket(server, Role::Server, None).await,
    )
}

fn setup() -> (tempfile::TempDir, Tx, Arc<Queue>, Arc<RecordingSink>) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::open_in_memory().unwrap();
    db.create_meeting("m", "切替試験", None, &clock::utc_now(), 0)
        .unwrap();
    let sink = Arc::new(RecordingSink::default());
    let q = Queue::new(
        db.clone(),
        sink.clone(),
        Notices::new(sink.clone()),
        Default::default(),
    );
    let cfg = SessionConfig {
        meeting_id: "m".into(),
        run_id: "run".into(),
        t0_mono_ns: 0,
        engine: Arc::new(std::sync::RwLock::new(EngineId::Mac)),
        meeting_dir: dir.path().to_owned(),
        vad: VadConfig::default(),
        detector: || Box::new(EnergyDetector { threshold: 0.01 }),
    };
    let tx = spawn(Session::new(cfg, db, sink.clone(), q.notify.clone()));
    (dir, tx, q, sink)
}

async fn enable(tx: &Tx, q: Arc<Queue>) -> (Peer, Peer) {
    let (mic, a) = pair().await;
    let (browser, b) = pair().await;
    assert_eq!(Switch::status(tx).await, Some(false));
    Switch::change(tx, Some(((mic, browser), q, Handle::current())))
        .await
        .unwrap();
    assert_eq!(Switch::status(tx).await, Some(true));
    (a, b)
}

fn send(tx: &Tx, track: TrackKind, ms: i64, sample: i16) {
    tx.send(SessionMsg::Chunk(AudioChunk {
        track,
        mono_ns: ms * 1_000_000,
        pcm: vec![sample; 9600],
    }))
    .unwrap();
}

async fn stop(tx: &Tx) {
    let (reply, rx) = tokio::sync::oneshot::channel();
    tx.send(SessionMsg::Stop(reply)).unwrap();
    assert!(!rx.await.unwrap().is_empty());
}

async fn audio(peer: &mut Peer, sample: i16) {
    let msg = peer.next().await.unwrap().unwrap();
    assert!(msg.is_binary());
    assert_eq!(msg.into_data().as_ref(), sample.to_le_bytes().repeat(9600));
}

async fn end(mut peer: Peer, caption: bool) {
    let msg = peer.next().await.unwrap().unwrap();
    let eos: serde_json::Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
    assert_eq!(eos, json!({"message":"EndOfStream","last_seq_no":1}));
    if caption {
        let event = json!({"message":"AddTranscript","metadata":{"start_time":0.0,"end_time":0.6,"transcript":"了解です。"}});
        peer.send(Message::text(event.to_string())).await.unwrap();
    }
    peer.send(Message::text(r#"{"message":"EndOfTranscript"}"#))
        .await
        .unwrap();
    assert!(matches!(peer.next().await, Some(Ok(Message::Close(_)))));
}

#[tokio::test]
async fn switching_mid_speech_isolates_audio_and_applies_mute() {
    let (_dir, tx, q, _) = setup();
    send(&tx, TrackKind::Mic, 0, 1000);
    let (mut mic, mut browser) = enable(&tx, q.clone()).await;
    tx.send(SessionMsg::MicMuted(true)).unwrap();
    send(&tx, TrackKind::Mic, 600, 2000);
    send(&tx, TrackKind::Browser, 600, 3000);
    audio(&mut mic, 0).await;
    audio(&mut browser, 3000).await;
    let (change, (), ()) = tokio::join!(
        Switch::change(&tx, None),
        end(mic, false),
        end(browser, true)
    );
    change.unwrap();
    assert_eq!(Switch::status(&tx).await, Some(false));
    tx.send(SessionMsg::MicMuted(false)).unwrap();
    send(&tx, TrackKind::Mic, 1200, 4000);
    stop(&tx).await;
    let mut spans = q.db.segment_spans("m").unwrap();
    spans.sort();
    assert_eq!(spans, [(0, 600), (1200, 1800)]);
    let rows = q.db.utterances("m").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].speaker, Speaker::Browser);
    assert_eq!((rows[0].start_ms, rows[0].end_ms), (600, 1200));
    assert_eq!(rows[0].text, "了解です。");
}

#[tokio::test]
async fn disconnect_restores_local_engine_and_recovers_unconfirmed_audio() {
    let (_dir, tx, q, sink) = setup();
    let (mut mic, _browser) = enable(&tx, q.clone()).await;
    send(&tx, TrackKind::Mic, 3000, 5000);
    audio(&mut mic, 5000).await;
    drop(mic);
    timeout(Duration::from_secs(3), async {
        while Switch::status(&tx).await == Some(true) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(Switch::status(&tx).await, Some(false));
    let states = sink.named("speechmatics_state");
    assert_eq!(states.len(), 2);
    assert_eq!(states[1]["active"], false);
    assert!(states[1]["error"].is_string());
    send(&tx, TrackKind::Mic, 3600, 6000);
    stop(&tx).await;
    let mut spans = q.db.segment_spans("m").unwrap();
    spans.sort();
    assert_eq!(spans, [(3000, 3600), (3600, 4200)]);
}
