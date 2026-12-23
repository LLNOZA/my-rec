//! myrec のコア（設計書 2章のコア部分）。Tauri に依存しない。
pub mod applog;
pub mod awake;
pub mod audio;
pub mod bot;
pub mod clock;
pub mod core;
pub mod db;
pub mod detect;
pub mod echo;
pub mod engine;
pub mod events;
pub mod export;
pub mod helper;
pub mod live;
pub mod model;
pub mod notices;
pub mod queue;
pub mod rt;
pub mod search;
pub mod secrets;
pub mod session;
pub mod silence;
mod speechmatics;
pub mod sync;
pub mod vad;

pub use crate::core::{Core, CoreConfig};

/// TLS の暗号の実装を、このプロセスで 1 つに決める（aws-lc-rs。reqwest と同じ）。何度呼んでもよい。
///
/// rustls は、`ring` と `aws-lc-rs` の両方が有効だと、どちらを使うか自分では決めず、TLS の設定を作るところで panic する。
/// アプリでは、自動更新の部品（tauri-plugin-updater）が `ring` を、reqwest が `aws-lc-rs` を有効にするので、
/// 0.1.1 では WebSocket（録音ボットの状態の受け取り）をつなぐところで panic した。
/// 依存の feature は、ほかのクレートの都合で変わりうるので、揃えるのではなく、ここで明示する
pub fn install_tls_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}
