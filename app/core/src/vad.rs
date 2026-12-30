//! 発言の区切り（設計書 5.1）。30ms ごとに判定し、無音 600ms で区間を閉じる。
//! 15秒を超えたら、直近の短い無音で強制的に区切る（なければその場で切る）。300ms 未満は捨てる。
//! 判定器は差し替えられる（VoiceDetector）。既定は WebRTC VAD。

pub const SAMPLE_RATE: usize = 16_000;
pub const FRAME: usize = 480; // 30ms

pub trait VoiceDetector: Send {
    fn is_voice(&mut self, frame: &[i16]) -> bool;
}

pub struct WebRtcDetector {
    vad: webrtc_vad::Vad,
}
// webrtc_vad::Vad は生ポインタを持つが、1つのスレッドからしか使わない
unsafe impl Send for WebRtcDetector {}

impl WebRtcDetector {
    pub fn new() -> Self {
        WebRtcDetector { vad: webrtc_vad::Vad::new_with_rate_and_mode(webrtc_vad::SampleRate::Rate16kHz, webrtc_vad::VadMode::Aggressive) }
    }
}
impl Default for WebRtcDetector {
    fn default() -> Self {
        Self::new()
    }
}
impl VoiceDetector for WebRtcDetector {
    fn is_voice(&mut self, frame: &[i16]) -> bool {
        self.vad.is_voice_segment(frame).unwrap_or(false)
    }
}

/// 音量だけで判定する簡易版（試験用）
pub struct EnergyDetector {
    pub threshold: f32,
}
impl VoiceDetector for EnergyDetector {
    fn is_voice(&mut self, frame: &[i16]) -> bool {
        rms(frame) > self.threshold
    }
}

pub fn rms(frame: &[i16]) -> f32 {
    if frame.is_empty() {
        return 0.0;
    }
    let s: f64 = frame.iter().map(|&x| (x as f64 / 32768.0).powi(2)).sum();
    (s / frame.len() as f64).sqrt() as f32
}

#[derive(Debug, Clone)]
pub struct VadConfig {
    pub end_silence_ms: i64,
    pub max_segment_ms: i64,
    pub min_segment_ms: i64,
    /// 発言開始と判定するのに必要な連続した有声フレーム数
    pub start_frames: usize,
    /// 区間の前後に付ける余白
    pub pad_ms: i64,
}
impl Default for VadConfig {
    fn default() -> Self {
        VadConfig { end_silence_ms: 600, max_segment_ms: 15_000, min_segment_ms: 300, start_frames: 3, pad_ms: 150 }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum VadEvent {
    /// 発言を検知し始めた（画面の「話しています…」）
    SpeechStart,
    /// 区間が閉じた。start_ms/end_ms は「区切り器に入った最初のサンプル」からの ms
    Segment { start_ms: i64, end_ms: i64, samples: Vec<i16> },
    /// 発言が終わった（短すぎて捨てた場合も含む）
    SpeechEnd,
}

pub struct Segmenter {
    det: Box<dyn VoiceDetector>,
    cfg: VadConfig,
    pending: Vec<i16>,
    /// これまでに処理したフレーム数
    frames_done: i64,
    /// 直近の音声（区間開始前の余白用）
    pre: std::collections::VecDeque<i16>,
    in_speech: bool,
    voiced_run: usize,
    silence_ms: i64,
    seg: Vec<i16>,
    seg_start_ms: i64,
    /// 区間内で最後に無音が 90ms 以上続いた位置（強制分割用）、seg 内のサンプル位置
    last_gap: Option<usize>,
    gap_run: usize,
}

impl Segmenter {
    pub fn new(det: Box<dyn VoiceDetector>, cfg: VadConfig) -> Self {
        Segmenter {
            det,
            cfg,
            pending: Vec::new(),
            frames_done: 0,
            pre: Default::default(),
            in_speech: false,
            voiced_run: 0,
            silence_ms: 0,
            seg: Vec::new(),
            seg_start_ms: 0,
            last_gap: None,
            gap_run: 0,
        }
    }

    pub(crate) fn speech_pending(&self) -> bool {
        self.in_speech || self.voiced_run > 0
    }

    fn frame_ms(&self) -> i64 {
        (FRAME * 1000 / SAMPLE_RATE) as i64
    }
    fn pad_samples(&self) -> usize {
        (self.cfg.pad_ms as usize) * SAMPLE_RATE / 1000
    }

    /// 経過時間（ms）
    pub fn position_ms(&self) -> i64 {
        self.frames_done * self.frame_ms()
    }

    /// 欠けた区間を無音として埋める（ブラウザのタップ作り直し・スリープなど）
    pub fn push_silence_ms(&mut self, ms: i64) -> Vec<VadEvent> {
        let n = (ms.max(0) as usize) * SAMPLE_RATE / 1000;
        self.push(&vec![0i16; n])
    }

    pub fn push(&mut self, pcm: &[i16]) -> Vec<VadEvent> {
        self.pending.extend_from_slice(pcm);
        let mut out = Vec::new();
        let fm = self.frame_ms();
        while self.pending.len() >= FRAME {
            let frame: Vec<i16> = self.pending.drain(..FRAME).collect();
            let voiced = self.det.is_voice(&frame);
            let t_ms = self.frames_done * fm;
            self.frames_done += 1;

            if !self.in_speech {
                self.pre.extend(frame.iter().copied());
                let keep = self.pad_samples() + FRAME * self.cfg.start_frames;
                while self.pre.len() > keep {
                    self.pre.pop_front();
                }
                if voiced {
                    self.voiced_run += 1;
                } else {
                    self.voiced_run = 0;
                }
                if self.voiced_run >= self.cfg.start_frames {
                    self.in_speech = true;
                    self.silence_ms = 0;
                    self.seg = self.pre.drain(..).collect();
                    let pre_ms = (self.seg.len() * 1000 / SAMPLE_RATE) as i64;
                    self.seg_start_ms = (t_ms + fm - pre_ms).max(0);
                    self.last_gap = None;
                    self.gap_run = 0;
                    out.push(VadEvent::SpeechStart);
                }
                continue;
            }

            self.seg.extend_from_slice(&frame);
            if voiced {
                self.silence_ms = 0;
                self.gap_run = 0;
            } else {
                self.silence_ms += fm;
                self.gap_run += 1;
                if self.gap_run == 3 {
                    // 90ms の無音の真ん中を、強制分割の候補にする
                    self.last_gap = Some(self.seg.len() - FRAME * 3 / 2);
                }
            }

            let seg_ms = (self.seg.len() * 1000 / SAMPLE_RATE) as i64;
            if self.silence_ms >= self.cfg.end_silence_ms {
                // 発言の終わり：末尾の無音は余白分だけ残す
                let trailing = (self.silence_ms as usize) * SAMPLE_RATE / 1000;
                let cut = self.seg.len().saturating_sub(trailing) + self.pad_samples();
                let cut = cut.min(self.seg.len());
                let samples: Vec<i16> = self.seg[..cut].to_vec();
                self.emit(samples, &mut out);
                self.in_speech = false;
                self.voiced_run = 0;
                self.seg.clear();
                self.pre.clear();
                out.push(VadEvent::SpeechEnd);
            } else if seg_ms >= self.cfg.max_segment_ms {
                // 長すぎる：直近の短い無音で切る。なければその場で切る
                let min_cut = (self.cfg.min_segment_ms as usize) * SAMPLE_RATE / 1000;
                let cut = match self.last_gap {
                    Some(g) if g > min_cut => g,
                    _ => self.seg.len(),
                };
                let rest: Vec<i16> = self.seg.split_off(cut);
                let samples = std::mem::take(&mut self.seg);
                let start = self.seg_start_ms;
                self.emit(samples, &mut out);
                self.seg = rest;
                self.seg_start_ms = start + (cut * 1000 / SAMPLE_RATE) as i64;
                self.last_gap = None;
                self.gap_run = 0;
            }
        }
        out
    }

    fn emit(&mut self, samples: Vec<i16>, out: &mut Vec<VadEvent>) {
        let dur = (samples.len() * 1000 / SAMPLE_RATE) as i64;
        if dur >= self.cfg.min_segment_ms {
            out.push(VadEvent::Segment { start_ms: self.seg_start_ms, end_ms: self.seg_start_ms + dur, samples });
        }
    }

    /// 停止時：話し中の区間を閉じる
    pub fn flush(&mut self) -> Vec<VadEvent> {
        let mut out = Vec::new();
        if self.in_speech {
            let samples = std::mem::take(&mut self.seg);
            self.emit(samples, &mut out);
            self.in_speech = false;
            out.push(VadEvent::SpeechEnd);
        }
        self.pending.clear();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(ms: usize) -> Vec<i16> {
        (0..ms * 16).map(|i| ((i as f32 * 0.07).sin() * 8000.0) as i16).collect()
    }
    fn silence(ms: usize) -> Vec<i16> {
        vec![0; ms * 16]
    }
    fn seg(cfg: VadConfig) -> Segmenter {
        Segmenter::new(Box::new(EnergyDetector { threshold: 0.01 }), cfg)
    }
    fn segments(ev: &[VadEvent]) -> Vec<(i64, i64)> {
        ev.iter().filter_map(|e| if let VadEvent::Segment { start_ms, end_ms, .. } = e { Some((*start_ms, *end_ms)) } else { None }).collect()
    }

    #[test]
    fn splits_on_600ms_silence() {
        let mut s = seg(VadConfig::default());
        let mut ev = vec![];
        ev.extend(s.push(&silence(1000)));
        ev.extend(s.push(&tone(2000)));
        ev.extend(s.push(&silence(1000)));
        ev.extend(s.push(&tone(1000)));
        ev.extend(s.push(&silence(1000)));
        let sg = segments(&ev);
        assert_eq!(sg.len(), 2, "{sg:?}");
        // 1つ目はおよそ 1000〜3000ms（余白込み）
        assert!((800..=1000).contains(&sg[0].0), "{sg:?}");
        assert!((3000..=3300).contains(&sg[0].1), "{sg:?}");
        assert!(ev.contains(&VadEvent::SpeechStart));
    }

    #[test]
    fn short_pause_does_not_split() {
        let mut s = seg(VadConfig::default());
        let mut ev = vec![];
        ev.extend(s.push(&tone(1000)));
        ev.extend(s.push(&silence(300)));
        ev.extend(s.push(&tone(1000)));
        ev.extend(s.push(&silence(1000)));
        assert_eq!(segments(&ev).len(), 1);
    }

    #[test]
    fn drops_too_short() {
        let mut s = seg(VadConfig::default());
        let mut ev = s.push(&tone(120));
        ev.extend(s.push(&silence(1000)));
        assert_eq!(segments(&ev).len(), 0);
    }

    #[test]
    fn forces_split_at_15s_using_gap() {
        let mut s = seg(VadConfig::default());
        let mut ev = vec![];
        // 10秒話して 200ms の間、さらに 10秒
        ev.extend(s.push(&tone(10_000)));
        ev.extend(s.push(&silence(200)));
        ev.extend(s.push(&tone(10_000)));
        ev.extend(s.push(&silence(1000)));
        let sg = segments(&ev);
        assert_eq!(sg.len(), 2, "{sg:?}");
        assert!(sg[0].1 - sg[0].0 <= 15_000);
        assert!((10_000..=10_300).contains(&sg[0].1), "cut near the gap: {sg:?}");
        // 区間は連続している
        assert_eq!(sg[0].1, sg[1].0);
    }

    #[test]
    fn forces_split_without_gap() {
        let mut s = seg(VadConfig::default());
        let mut ev = s.push(&tone(31_000));
        ev.extend(s.push(&silence(1000)));
        let sg = segments(&ev);
        assert_eq!(sg.len(), 3, "{sg:?}");
        assert!(sg.iter().all(|(a, b)| b - a <= 15_000));
    }

    #[test]
    fn flush_closes_open_segment() {
        let mut s = seg(VadConfig::default());
        s.push(&tone(1500));
        let ev = s.flush();
        assert_eq!(segments(&ev).len(), 1);
    }
}
