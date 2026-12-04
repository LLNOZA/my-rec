//! 裏の仕事を走らせる。Tauri の同期コマンド（メインスレッド、tokio のランタイムの外）から呼ばれても落ちないよう、
//! Core::start で覚えたランタイムに渡す（tokio::spawn はランタイムの外だと panic する）。
use std::future::Future;
use std::sync::OnceLock;
use tokio::runtime::Handle;
use tokio::task::JoinHandle;

static HANDLE: OnceLock<Handle> = OnceLock::new();

/// ランタイムを覚える（最初の1回だけ）
pub fn remember_current() {
    if let Ok(h) = Handle::try_current() {
        let _ = HANDLE.set(h);
    }
}

pub fn spawn<F>(fut: F) -> JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    match Handle::try_current() {
        Ok(h) => h.spawn(fut),
        Err(_) => HANDLE.get().expect("myrec runtime not started").spawn(fut),
    }
}
