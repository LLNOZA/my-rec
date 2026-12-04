//! Tauri の同期コマンドは、tokio のランタイムの外（メインスレッド）から Core を呼ぶ。そこから呼んでも落ちないこと。
//! （e8830fb：音声の同期がオンだと、会議を開く get_meeting → fetch_cloud_audio の tokio::spawn で落ちた）
use myrec_core::events::RecordingSink;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use std::sync::Arc;

#[test]
fn sync_commands_called_off_runtime_do_not_panic() {
    let d = tempfile::tempdir().unwrap();
    let app = d.path().join("app");
    std::fs::create_dir_all(&app).unwrap();
    std::fs::write(app.join("settings.json"), r#"{"serverUrl":"http://127.0.0.1:9","cloudSync":true,"cloudSyncDecided":true,"cloudSyncAudio":true,"cloudSyncAudioDecided":true}"#).unwrap();
    Secrets::files(d.path().join("sec")).set(myrec_core::secrets::SERVER_TOKEN, Some("tok")).unwrap();
    // Tauri と同じく、ランタイムを別に持ち、Core::start だけその中で動かす
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
    let c = rt
        .block_on(Core::start(
            CoreConfig { data_dir: app, helper_exe: None, secrets: Secrets::files(d.path().join("sec")), detector: default_detector, vad: VadConfig::default() },
            Arc::new(RecordingSink::default()),
        ))
        .unwrap();
    let m = c.create_meeting(Some("t"), None).unwrap();
    // ここはランタイムの外（ふつうのスレッド）
    std::thread::spawn(move || {
        assert!(tokio::runtime::Handle::try_current().is_err());
        c.get_meeting(&m.id).unwrap();
        c.set_openai_key(None).unwrap();
        let s = c.get_settings();
        c.save_settings(s).unwrap();
    })
    .join()
    .expect("sync commands must not panic off the runtime");
    drop(rt);
}
