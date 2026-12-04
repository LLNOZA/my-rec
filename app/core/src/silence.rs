//! 録音中に音が入っていないことに気づく（CONTRACTS.md 17.1）。
//! 録り終えてから「何も録れていなかった」と分かるのを防ぐため、録音中に知らせを出す。
//! - マイクの音がまったく届かない（値がすべて 0）：ミュート・別のマイク・機器の不調の疑い
//! - 自分の声も相手の声も、しばらく小さいまま：会議の音が取れていない疑い
use crate::model::TrackKind;
use crate::vad::rms;
use std::collections::HashMap;

/// マイクの値がすべて 0 のまま、これだけ続いたら知らせる
pub const MIC_ZERO_NS: i64 = 15_000_000_000;
/// どの系統も小さいまま、これだけ続いたら知らせる
pub const ALL_QUIET_NS: i64 = 90_000_000_000;
/// これより小さい音は「入っていない」とみなす（話し声は 0.02〜0.1 ほど）
pub const QUIET_RMS: f32 = 0.006;
/// 塊がこれ以上届かなかったら（スリープなど）、数え直す
const RESET_NS: i64 = 5_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SilenceAlert {
    MicZero,
    AllQuiet,
}

#[derive(Default)]
pub struct SilenceWatch {
    last_ns: Option<i64>,
    /// 系統ごとの、最後に音が入った時刻（数え始めた時刻を含む）
    last_loud: HashMap<TrackKind, i64>,
    mic_nonzero: Option<i64>,
    mic_zero_on: bool,
    all_quiet_on: bool,
}

impl SilenceWatch {
    pub fn new() -> Self {
        Self::default()
    }

    /// 塊を1つ見る。知らせの状態が変わったものを (種類, 出すなら true) で返す
    pub fn push(&mut self, track: TrackKind, now_ns: i64, pcm: &[i16]) -> Vec<(SilenceAlert, bool)> {
        if self.last_ns.map_or(true, |l| now_ns - l > RESET_NS) {
            for v in self.last_loud.values_mut() {
                *v = now_ns;
            }
            if self.mic_nonzero.is_some() {
                self.mic_nonzero = Some(now_ns);
            }
        }
        self.last_ns = Some(now_ns.max(self.last_ns.unwrap_or(now_ns)));
        let loud = self.last_loud.entry(track).or_insert(now_ns);
        if rms(pcm) >= QUIET_RMS {
            *loud = now_ns;
        }
        if track == TrackKind::Mic {
            let nz = self.mic_nonzero.get_or_insert(now_ns);
            if pcm.iter().any(|&x| x != 0) {
                *nz = now_ns;
            }
        }
        let mut out = vec![];
        let mic_zero = self.mic_nonzero.map_or(false, |t| now_ns - t >= MIC_ZERO_NS);
        if mic_zero != self.mic_zero_on {
            self.mic_zero_on = mic_zero;
            out.push((SilenceAlert::MicZero, mic_zero));
        }
        let newest = self.last_loud.values().copied().max().unwrap_or(now_ns);
        let all_quiet = now_ns - newest >= ALL_QUIET_NS;
        if all_quiet != self.all_quiet_on {
            self.all_quiet_on = all_quiet;
            out.push((SilenceAlert::AllQuiet, all_quiet));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const S: i64 = 1_000_000_000;

    fn feed(w: &mut SilenceWatch, from_s: i64, to_s: i64, mic: i16, browser: i16) -> Vec<(SilenceAlert, bool)> {
        let mut out = vec![];
        let mut t = from_s * S;
        while t < to_s * S {
            out.extend(w.push(TrackKind::Mic, t, &vec![mic; 1600]));
            out.extend(w.push(TrackKind::Browser, t, &vec![browser; 1600]));
            t += S / 10;
        }
        out
    }

    #[test]
    fn mic_all_zero_raises_then_clears() {
        let mut w = SilenceWatch::new();
        assert!(feed(&mut w, 0, 14, 0, 3000).is_empty());
        assert_eq!(feed(&mut w, 14, 16, 0, 3000), vec![(SilenceAlert::MicZero, true)]);
        assert_eq!(feed(&mut w, 16, 17, 5, 3000), vec![(SilenceAlert::MicZero, false)]);
    }

    #[test]
    fn quiet_everywhere_raises_after_90s() {
        let mut w = SilenceWatch::new();
        // 小さな雑音（0 ではない）だけ：マイクの 0 の知らせは出ない
        assert!(feed(&mut w, 0, 89, 20, 0).is_empty());
        assert_eq!(feed(&mut w, 89, 91, 20, 0), vec![(SilenceAlert::AllQuiet, true)]);
        assert_eq!(feed(&mut w, 91, 92, 20, 3000), vec![(SilenceAlert::AllQuiet, false)]);
    }

    #[test]
    fn one_side_talking_is_fine() {
        let mut w = SilenceWatch::new();
        assert!(feed(&mut w, 0, 300, 20, 3000).is_empty());
    }

    #[test]
    fn sleep_gap_restarts_counting() {
        let mut w = SilenceWatch::new();
        assert!(feed(&mut w, 0, 80, 20, 0).is_empty());
        // 10分のスリープのあと：すぐには知らせない
        assert!(feed(&mut w, 680, 700, 20, 0).is_empty());
    }
}
