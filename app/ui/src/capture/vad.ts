// 発言の区切り（core/src/vad.rs と同じ決まり）。30ms ごとに判定し、無音 600ms で区間を閉じる。
// 15 秒を超えたら直近の短い無音で切る。300ms 未満は捨てる。前後に 150ms の余白。
// ブラウザでは WebRTC VAD が使えないので、雑音の大きさに合わせて閾値を動かす音量判定を使う。
export const SAMPLE_RATE = 16000;
export const FRAME = 480; // 30ms

export interface VadConfig {
  endSilenceMs: number;
  maxSegmentMs: number;
  minSegmentMs: number;
  startFrames: number;
  padMs: number;
}
export const DEFAULT_VAD: VadConfig = { endSilenceMs: 600, maxSegmentMs: 15000, minSegmentMs: 300, startFrames: 3, padMs: 150 };

export type VadEvent =
  | { type: "start" }
  | { type: "segment"; startMs: number; endMs: number; samples: Int16Array }
  | { type: "end" };

export function rms(frame: Int16Array): number {
  if (!frame.length) return 0;
  let s = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i] / 32768;
    s += v * v;
  }
  return Math.sqrt(s / frame.length);
}

/** 雑音の大きさを追いかけ、その数倍を超えたら声とみなす */
export class AdaptiveEnergyDetector {
  floor = 0.003;
  min: number;
  ratio: number;
  constructor(min = 0.006, ratio = 3) {
    this.min = min;
    this.ratio = ratio;
  }
  isVoice(frame: Int16Array): boolean {
    const r = rms(frame);
    const voiced = r > Math.max(this.min, this.floor * this.ratio);
    // 声でないときだけ雑音を学ぶ（下がるのは速く、上がるのはゆっくり）
    if (!voiced) this.floor = r < this.floor ? this.floor * 0.9 + r * 0.1 : this.floor * 0.995 + r * 0.005;
    return voiced;
  }
}

export interface VoiceDetector {
  isVoice(frame: Int16Array): boolean;
}

export class Segmenter {
  private det: VoiceDetector;
  private cfg: VadConfig;
  private pending: number[] = [];
  private framesDone = 0;
  private pre: number[] = [];
  private inSpeech = false;
  private voicedRun = 0;
  private silenceMs = 0;
  private seg: number[] = [];
  private segStartMs = 0;
  private lastGap: number | null = null;
  private gapRun = 0;

  constructor(det: VoiceDetector, cfg: VadConfig = DEFAULT_VAD) {
    this.det = det;
    this.cfg = cfg;
  }
  private get frameMs() {
    return (FRAME * 1000) / SAMPLE_RATE;
  }
  private get padSamples() {
    return (this.cfg.padMs * SAMPLE_RATE) / 1000;
  }
  positionMs() {
    return this.framesDone * this.frameMs;
  }

  push(pcm: Int16Array): VadEvent[] {
    for (let i = 0; i < pcm.length; i++) this.pending.push(pcm[i]);
    const out: VadEvent[] = [];
    const fm = this.frameMs;
    while (this.pending.length >= FRAME) {
      const frameArr = this.pending.splice(0, FRAME);
      const frame = Int16Array.from(frameArr);
      const voiced = this.det.isVoice(frame);
      const tMs = this.framesDone * fm;
      this.framesDone++;
      if (!this.inSpeech) {
        this.pre.push(...frameArr);
        const keep = this.padSamples + FRAME * this.cfg.startFrames;
        if (this.pre.length > keep) this.pre.splice(0, this.pre.length - keep);
        this.voicedRun = voiced ? this.voicedRun + 1 : 0;
        if (this.voicedRun >= this.cfg.startFrames) {
          this.inSpeech = true;
          this.silenceMs = 0;
          this.seg = this.pre;
          this.pre = [];
          const preMs = (this.seg.length * 1000) / SAMPLE_RATE;
          this.segStartMs = Math.max(0, tMs + fm - preMs);
          this.lastGap = null;
          this.gapRun = 0;
          out.push({ type: "start" });
        }
        continue;
      }
      this.seg.push(...frameArr);
      if (voiced) {
        this.silenceMs = 0;
        this.gapRun = 0;
      } else {
        this.silenceMs += fm;
        this.gapRun++;
        if (this.gapRun === 3) this.lastGap = this.seg.length - (FRAME * 3) / 2;
      }
      const segMs = (this.seg.length * 1000) / SAMPLE_RATE;
      if (this.silenceMs >= this.cfg.endSilenceMs) {
        const trailing = (this.silenceMs * SAMPLE_RATE) / 1000;
        const cut = Math.min(this.seg.length, Math.max(0, this.seg.length - trailing) + this.padSamples);
        this.emit(this.seg.slice(0, cut), out);
        this.inSpeech = false;
        this.voicedRun = 0;
        this.seg = [];
        this.pre = [];
        out.push({ type: "end" });
      } else if (segMs >= this.cfg.maxSegmentMs) {
        const minCut = (this.cfg.minSegmentMs * SAMPLE_RATE) / 1000;
        const cut = this.lastGap !== null && this.lastGap > minCut ? this.lastGap : this.seg.length;
        const rest = this.seg.slice(cut);
        const start = this.segStartMs;
        this.emit(this.seg.slice(0, cut), out);
        this.seg = rest;
        this.segStartMs = start + (cut * 1000) / SAMPLE_RATE;
        this.lastGap = null;
        this.gapRun = 0;
      }
    }
    return out;
  }

  private emit(samples: number[], out: VadEvent[]) {
    const dur = (samples.length * 1000) / SAMPLE_RATE;
    if (dur >= this.cfg.minSegmentMs) out.push({ type: "segment", startMs: Math.round(this.segStartMs), endMs: Math.round(this.segStartMs + dur), samples: Int16Array.from(samples) });
  }

  flush(): VadEvent[] {
    const out: VadEvent[] = [];
    if (this.inSpeech) {
      this.emit(this.seg, out);
      this.seg = [];
      this.inSpeech = false;
      out.push({ type: "end" });
    }
    this.pending = [];
    return out;
  }
}

/** 16kHz モノラル 16bit の WAV */
export function encodeWav(samples: Int16Array): Uint8Array {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const w = (o: number, s: string) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  w(8, "WAVE");
  w(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, SAMPLE_RATE, true);
  v.setUint32(28, SAMPLE_RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, samples[i], true);
  return new Uint8Array(buf);
}
