//! 記録中は Mac を自動でスリープさせない（画面は消えてよい）。
//! `caffeinate -i -w <自分の pid>` を子として持つ。手放す（drop）と解除。アプリが落ちても caffeinate は自分で終わる。
//! 蓋を閉じたときのスリープは止められない（その間は「中断」として残る）。
use std::process::{Child, Command, Stdio};

pub struct Awake(Option<Child>);

impl Awake {
    pub fn hold() -> Awake {
        if !cfg!(target_os = "macos") || std::env::var_os("MYREC_NO_CAFFEINATE").is_some() {
            return Awake(None);
        }
        let child = Command::new("/usr/bin/caffeinate")
            .args(["-i", "-w", &std::process::id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match child {
            Ok(c) => Awake(Some(c)),
            Err(e) => {
                crate::alog!("caffeinate: {e}");
                Awake(None)
            }
        }
    }
    pub fn is_held(&self) -> bool {
        self.0.is_some()
    }
}

impl Drop for Awake {
    fn drop(&mut self) {
        if let Some(mut c) = self.0.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;
    #[test]
    fn hold_starts_and_drop_stops_caffeinate() {
        let a = Awake::hold();
        assert!(a.is_held());
        let pid = a.0.as_ref().unwrap().id() as i32;
        assert_eq!(unsafe { libc::kill(pid, 0) }, 0);
        drop(a);
        assert_ne!(unsafe { libc::kill(pid, 0) }, 0);
    }
}
