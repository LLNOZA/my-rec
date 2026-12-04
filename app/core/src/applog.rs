//! 記録をファイルに残す（~/Library/Logs/myrec/myrec-YYYY-MM-DD.log）。
//! init を呼ぶまではファイルには書かない（テストでは標準エラーだけ）。古いファイルは KEEP_DAYS 日で消す。
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const KEEP_DAYS: i64 = 14;

struct State {
    dir: PathBuf,
    day: String,
    file: Option<File>,
}

static STATE: Mutex<Option<State>> = Mutex::new(None);

/// 既定の置き場所（~/Library/Logs/myrec）
pub fn default_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Logs/myrec"))
}

/// ファイルへの記録を始める。古いファイルを消す
pub fn init(dir: &Path) {
    let _ = fs::create_dir_all(dir);
    prune(dir, chrono::Local::now().date_naive());
    *STATE.lock().unwrap() = Some(State { dir: dir.to_path_buf(), day: String::new(), file: None });
    line(&format!("--- myrec {} start (pid {})", env!("CARGO_PKG_VERSION"), std::process::id()));
    // 落ちたときに、場所と理由を残す（いつもの表示も続けて出す）
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current().name().unwrap_or("?").to_string();
        let bt = std::backtrace::Backtrace::force_capture();
        write_line(&format!("PANIC on thread {thread}: {info}\n{bt}"), true);
        prev(info);
    }));
}

pub fn dir() -> Option<PathBuf> {
    STATE.lock().unwrap().as_ref().map(|s| s.dir.clone())
}

fn prune(dir: &Path, today: chrono::NaiveDate) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Some(d) = name.strip_prefix("myrec-").and_then(|s| s.strip_suffix(".log")) else { continue };
        if let Ok(date) = chrono::NaiveDate::parse_from_str(d, "%Y-%m-%d") {
            if (today - date).num_days() >= KEEP_DAYS {
                let _ = fs::remove_file(e.path());
            }
        }
    }
}

/// 標準エラーと（init 後は）ファイルに1行書く
pub fn line(msg: &str) {
    write_line(msg, false);
}

/// from_panic のときは、ロックを待たない（記録の途中で落ちたときに止まらないように）
fn write_line(msg: &str, from_panic: bool) {
    if !from_panic {
        eprintln!("{msg}");
    }
    let mut g = if from_panic {
        // ほかのスレッドが書いている途中なら少し待つ。同じスレッドが持っているなら（記録の途中で落ちた）あきらめる
        let mut tries = 0;
        loop {
            match STATE.try_lock() {
                Ok(g) => break g,
                Err(std::sync::TryLockError::Poisoned(p)) => break p.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) if tries < 50 => {
                    tries += 1;
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                Err(std::sync::TryLockError::WouldBlock) => return,
            }
        }
    } else {
        STATE.lock().unwrap_or_else(|p| p.into_inner())
    };
    let Some(s) = g.as_mut() else { return };
    let now = chrono::Local::now();
    let day = now.format("%Y-%m-%d").to_string();
    if s.day != day || s.file.is_none() {
        if !s.day.is_empty() && s.day != day {
            prune(&s.dir, now.date_naive());
        }
        s.day = day.clone();
        s.file = OpenOptions::new().create(true).append(true).open(s.dir.join(format!("myrec-{day}.log"))).ok();
    }
    if let Some(f) = s.file.as_mut() {
        let _ = writeln!(f, "{} {msg}", now.format("%H:%M:%S%.3f"));
    }
}

/// eprintln! の代わり。標準エラーとログファイルの両方に書く
#[macro_export]
macro_rules! alog {
    ($($arg:tt)*) => { $crate::applog::line(&format!($($arg)*)) };
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn prune_removes_old_files_only() {
        let d = tempfile::tempdir().unwrap();
        for n in ["myrec-2026-11-01.log", "myrec-2026-11-20.log", "other.log"] {
            fs::write(d.path().join(n), "x").unwrap();
        }
        prune(d.path(), chrono::NaiveDate::from_ymd_opt(2026, 11, 29).unwrap());
        assert!(!d.path().join("myrec-2026-11-01.log").exists());
        assert!(d.path().join("myrec-2026-11-20.log").exists());
        assert!(d.path().join("other.log").exists());
    }
}
