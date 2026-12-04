//! 時刻の基準（CONTRACTS.md 1）。単調時計は CLOCK_UPTIME_RAW の ns を全部品で共通に使う（macOS のみ対応）。

/// 単調時計（ns）
pub fn mono_ns() -> i64 {
    #[cfg(target_os = "macos")]
    unsafe {
        unsafe extern "C" {
            fn clock_gettime_nsec_np(clock_id: libc::clockid_t) -> u64;
        }
        clock_gettime_nsec_np(libc::CLOCK_UPTIME_RAW) as i64
    }
    // macOS 以外は対象外。試験やツールでコンパイルだけ通るよう、プロセス内の経過時間を使う
    #[cfg(not(target_os = "macos"))]
    {
        use std::sync::OnceLock;
        use std::time::Instant;
        static START: OnceLock<Instant> = OnceLock::new();
        START.get_or_init(Instant::now).elapsed().as_nanos() as i64
    }
}

/// 現在の UTC（RFC 3339、ミリ秒まで）
pub fn utc_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn wall_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// 単調時計の値を、会議内の時刻（t0 からの ms）に直す
pub fn meeting_ms(t0_mono_ns: i64, mono_ns: i64) -> i64 {
    (mono_ns - t0_mono_ns).div_euclid(1_000_000)
}

/// UTC の日時2つの差（ms）。b - a
pub fn utc_diff_ms(a: &str, b: &str) -> Option<i64> {
    let a = chrono::DateTime::parse_from_rfc3339(a).ok()?;
    let b = chrono::DateTime::parse_from_rfc3339(b).ok()?;
    Some((b - a).num_milliseconds())
}

pub fn new_id() -> String {
    ulid::Ulid::generate().to_string()
}
