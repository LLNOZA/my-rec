// ブラウザ版の音声の取得と文字起こし（CONTRACTS.md 8.3）。
// - 自分：マイク（getUserMedia、エコー除去あり）。ブラウザ音声：共有したタブの音（getDisplayMedia）。
// - 16kHz の AudioContext で 100ms ごとに受け取り、系統ごとに区切って、区間をサーバー経由で OpenAI に送る。
// - 送れなければ間隔をあけて送り直す。キーが違うなど直せない失敗は止めて知らせる。
import { AdaptiveEnergyDetector, encodeWav, Segmenter, type VadEvent } from "./vad";

export type TrackKind = "mic" | "browser";
export type TrackState = "running" | "failed" | "stopped";

export interface CaptureEvents {
  /** 区間が文字になった（空文字のときは呼ばない） */
  onText(e: { track: TrackKind; startMs: number; endMs: number; text: string; segId: string }): void;
  onSpeaking(track: TrackKind, active: boolean): void;
  onLevels(mic: number, browser: number): void;
  onTrack(track: TrackKind, state: TrackState, detail: string | null): void;
  onQueue(pending: number): void;
  /** 直せない失敗（キーが違う・上限など）。区間は持ったまま止める */
  onFatal(message: string): void;
}

const WORKLET = `
class MyrecTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(1600); this.n = 0; this.sum = 0; }
  process(inputs) {
    const chs = inputs[0];
    if (!chs || !chs.length) return true;
    const len = chs[0].length;
    for (let i = 0; i < len; i++) {
      let v = 0;
      for (let c = 0; c < chs.length; c++) v += chs[c][i];
      v = Math.max(-1, Math.min(1, v / chs.length));
      this.buf[this.n++] = v * 32767;
      this.sum += v * v;
      if (this.n === 1600) {
        this.port.postMessage({ pcm: this.buf.slice(0), rms: Math.sqrt(this.sum / 1600) });
        this.n = 0; this.sum = 0;
      }
    }
    return true;
  }
}
registerProcessor("myrec-tap", MyrecTap);
`;

interface Seg {
  id: string;
  track: TrackKind;
  startMs: number;
  endMs: number;
  wav: Uint8Array;
  attempts: number;
  nextAt: number;
}

const BACKOFF = [2000, 5000, 10000, 30000, 60000];
const MAX_INFLIGHT = 3;

export interface StartOptions {
  token: string;
  language: string;
  micDeviceId?: string | null;
  /** 開始時刻（会議の t0 からの ms）。区間の時刻はこれに足す */
  offsetMs: number;
  /** 試験用：マイク・タブの代わりに使う流れ */
  streams?: { mic?: MediaStream | null; browser?: MediaStream | null };
  /** false なら、タブの音は取らずマイクだけ（対面の会議・スマホ） */
  tabAudio?: boolean;
  /** 音声をファイルにも残す（止めたときに stop() が返す） */
  record?: boolean;
}

/** このブラウザでタブの音を取り込めるか（スマホではできない） */
export function canShareTab(): boolean {
  return typeof navigator !== "undefined" && !!navigator.mediaDevices?.getDisplayMedia && !/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

/** タブの共有を求める（ボタンを押した直後＝ユーザー操作の中で呼ぶ）。音のない共有・取り消しは error */
async function requestTab(): Promise<{ stream: MediaStream | null; error: string | null }> {
  try {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("このブラウザはタブの音を取り込めません（Chrome か Edge を使ってください）");
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      // Chrome：タブを選びやすく、音の共有を既定でオン
      ...({ preferCurrentTab: false, selfBrowserSurface: "exclude", systemAudio: "include", surfaceSwitching: "include" } as object),
    } as DisplayMediaStreamOptions);
    stream.getVideoTracks().forEach((t) => t.stop()); // 画面はいらない
    if (!stream.getAudioTracks().length) return { stream: null, error: "タブの音が共有されていません。共有するとき「タブの音声も共有する」をオンにしてください" };
    return { stream, error: null };
  } catch (e) {
    return { stream: null, error: (e as Error).name === "NotAllowedError" ? "タブの共有が取り消されました" : (e as Error).message };
  }
}

/** 録った音声 */
export interface Recording {
  blob: Blob;
  ext: "m4a" | "webm";
}

function recorderMime(): { mime: string; ext: Recording["ext"] } | null {
  if (typeof MediaRecorder === "undefined") return null;
  for (const [mime, ext] of [["audio/mp4", "m4a"], ["audio/webm;codecs=opus", "webm"], ["audio/webm", "webm"]] as const) {
    if (MediaRecorder.isTypeSupported(mime)) return { mime, ext };
  }
  return null;
}

export class WebCapture {
  private ev: CaptureEvents;
  private ctx: AudioContext | null = null;
  private streams: MediaStream[] = [];
  private nodes: AudioNode[] = [];
  private seg: Record<TrackKind, Segmenter> = { mic: new Segmenter(new AdaptiveEnergyDetector()), browser: new Segmenter(new AdaptiveEnergyDetector()) };
  private levels = { mic: 0, browser: 0 };
  private levelTimer: number | null = null;
  private queue: Seg[] = [];
  private inflight = 0;
  private paused: string | null = null;
  private opts: StartOptions | null = null;
  private pumpTimer: number | null = null;
  private recorder: MediaRecorder | null = null;
  private recChunks: Blob[] = [];
  private recExt: Recording["ext"] = "m4a";
  private wakeLock: { release(): Promise<void> } | null = null;
  private onVisible = () => {
    if (document.visibilityState === "visible" && this.ctx) void this.keepAwake();
  };
  private n = 0;
  private sink: GainNode | null = null;
  /** 録音用に混ぜる先（あとから共有したタブの音もここへつなぐ） */
  private recDest: MediaStreamAudioDestinationNode | null = null;
  private browserStream: MediaStream | null = null;
  states: Record<TrackKind, TrackState> = { mic: "stopped", browser: "stopped" };

  private attach(kind: TrackKind, stream: MediaStream) {
    if (!this.ctx || !this.sink) return;
    const src = this.ctx.createMediaStreamSource(stream);
    const tap = new AudioWorkletNode(this.ctx, "myrec-tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: "explicit" });
    tap.port.onmessage = (m: MessageEvent<{ pcm: Int16Array; rms: number }>) => this.onChunk(kind, m.data.pcm, m.data.rms);
    src.connect(tap);
    tap.connect(this.sink);
    this.nodes.push(src, tap);
    this.streams.push(stream);
    if (kind === "browser") this.browserStream = stream;
    stream.getAudioTracks()[0]?.addEventListener("ended", () => {
      if (this.states[kind] !== "running" || (kind === "browser" && this.browserStream !== stream)) return;
      this.flushTrack(kind);
      this.setState(kind, "failed", kind === "browser" ? "タブの共有が止まりました" : "マイクが切断されました");
    });
    this.setState(kind, "running", stream.getAudioTracks()[0]?.label ?? null);
  }

  /** 自分のマイクをミュートする・戻す（マイクの流れを止めるので、字幕にも録音にも入らない） */
  micMuted = false;
  setMicMuted(on: boolean) {
    this.micMuted = on;
    for (const st of this.streams) for (const t of st.getAudioTracks()) if (st !== this.browserStream) t.enabled = !on;
  }

  /** 録音中に、会議のタブを（選び直して）共有する。ボタンを押した直後に呼ぶ */
  async shareTab(): Promise<void> {
    if (!this.ctx) throw new Error("文字起こしをしていません");
    const r = await requestTab();
    if (!r.stream) throw new Error(r.error ?? "タブを共有できませんでした");
    // 前に共有していたタブがあれば止める（選び直し）
    const old = this.browserStream;
    if (old) {
      this.flushTrack("browser");
      this.browserStream = null;
      old.getTracks().forEach((t) => t.stop());
    }
    this.attach("browser", r.stream);
    // 録音にも混ぜる
    if (this.recDest) {
      const src = this.ctx.createMediaStreamSource(r.stream);
      src.connect(this.recDest);
      this.nodes.push(src);
    }
  }

  constructor(ev: CaptureEvents) {
    this.ev = ev;
  }

  get pending() {
    return this.queue.length + this.inflight;
  }

  /**
   * 開始する。タブの共有の選択は、ボタンを押した直後（ユーザー操作の中）で呼ぶ必要がある。
   * 片方だけ取れれば続ける。両方取れなければ例外。
   */
  async start(o: StartOptions): Promise<void> {
    this.opts = o;
    // 先にタブの共有（ユーザー操作の有効期限があるため）
    let browser: MediaStream | null = o.streams ? (o.streams.browser ?? null) : null;
    let browserErr: string | null = null;
    if (!o.streams && o.tabAudio !== false) {
      const r = await requestTab();
      browser = r.stream;
      browserErr = r.error;
    }
    let mic: MediaStream | null = o.streams ? (o.streams.mic ?? null) : null;
    let micErr: string | null = null;
    if (!o.streams) {
      try {
        mic = await navigator.mediaDevices.getUserMedia({
          audio: { deviceId: o.micDeviceId ? { exact: o.micDeviceId } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        });
      } catch (e) {
        micErr = (e as Error).name === "NotAllowedError" ? "マイクの使用が許可されていません" : (e as Error).message;
        mic = null;
      }
    }
    if (!mic && !browser) throw new Error([micErr, browserErr].filter(Boolean).join("。") || "音を取り込めませんでした");

    this.ctx = new AudioContext({ sampleRate: 16000 });
    const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
    await this.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    sink.connect(this.ctx.destination);
    this.sink = sink;
    const attach = (kind: TrackKind, stream: MediaStream) => this.attach(kind, stream);
    if (browser) attach("browser", browser);
    else if (o.tabAudio === false && !o.streams) this.setState("browser", "stopped", null);
    else this.setState("browser", "failed", browserErr);
    if (mic) attach("mic", mic);
    else this.setState("mic", "failed", micErr);
    await this.ctx.resume();
    if (o.record) this.startRecorder(mic, browser);
    void this.keepAwake();
    document.addEventListener("visibilitychange", this.onVisible);
    this.levelTimer = window.setInterval(() => this.ev.onLevels(this.levels.mic, this.levels.browser), 100);
    this.pumpTimer = window.setInterval(() => this.pump(), 1000);
  }

  /** 音声をファイルにも残す。マイクだけならその流れを、両方なら混ぜた流れを録る */
  private startRecorder(mic: MediaStream | null, browser: MediaStream | null) {
    const m = recorderMime();
    if (!m || !this.ctx) return;
    // いつも混ぜる先を通して録る（あとからタブを共有しても、その音が録音に入るように）
    const dest = this.ctx.createMediaStreamDestination();
    for (const st of [mic, browser]) {
      if (!st) continue;
      const src = this.ctx.createMediaStreamSource(st);
      src.connect(dest);
      this.nodes.push(src);
    }
    this.recDest = dest;
    const stream = dest.stream;
    try {
      const r = new MediaRecorder(stream, { mimeType: m.mime });
      this.recChunks = [];
      this.recExt = m.ext;
      r.ondataavailable = (e) => e.data.size && this.recChunks.push(e.data);
      r.start(10_000); // 10秒ごとに手元へ（落ちても途中までは残る）
      this.recorder = r;
    } catch {
      this.recorder = null;
    }
  }

  /** 録音中は画面を消さない（スマホは画面が消えると録音が止まる） */
  private async keepAwake() {
    const wl = (navigator as unknown as { wakeLock?: { request(t: "screen"): Promise<{ release(): Promise<void> }> } }).wakeLock;
    if (!wl || this.wakeLock) return;
    try {
      const lock = await wl.request("screen");
      this.wakeLock = lock;
      (lock as unknown as EventTarget).addEventListener?.("release", () => {
        if (this.wakeLock === lock) this.wakeLock = null;
      });
    } catch {
      /* 許されないときは何もしない */
    }
  }

  private async stopRecorder(): Promise<Recording | null> {
    const r = this.recorder;
    this.recorder = null;
    if (!r) return null;
    if (r.state !== "inactive") {
      await new Promise<void>((done) => {
        r.addEventListener("stop", () => done(), { once: true });
        r.stop();
      });
    }
    if (!this.recChunks.length) return null;
    const blob = new Blob(this.recChunks, { type: r.mimeType || (this.recExt === "m4a" ? "audio/mp4" : "audio/webm") });
    this.recChunks = [];
    return { blob, ext: this.recExt };
  }

  private setState(k: TrackKind, s: TrackState, detail: string | null) {
    this.states[k] = s;
    this.ev.onTrack(k, s, detail);
  }

  private onChunk(kind: TrackKind, pcm: Int16Array, level: number) {
    if (this.states[kind] !== "running") return;
    this.levels[kind] = Math.min(1, level * 4);
    this.handle(kind, this.seg[kind].push(pcm));
  }

  private handle(kind: TrackKind, evs: VadEvent[]) {
    for (const e of evs) {
      if (e.type === "start") this.ev.onSpeaking(kind, true);
      else if (e.type === "end") this.ev.onSpeaking(kind, false);
      else this.enqueue(kind, e.startMs, e.endMs, e.samples);
    }
  }

  /** 試験用：PCM を直接入れる */
  feed(kind: TrackKind, pcm: Int16Array) {
    this.handle(kind, this.seg[kind].push(pcm));
  }

  private enqueue(track: TrackKind, startMs: number, endMs: number, samples: Int16Array) {
    const off = this.opts?.offsetMs ?? 0;
    this.queue.push({ id: `${Date.now().toString(36)}-${(this.n++).toString(36)}`, track, startMs: off + startMs, endMs: off + endMs, wav: encodeWav(samples), attempts: 0, nextAt: 0 });
    this.ev.onQueue(this.pending);
    this.pump();
  }

  private pump() {
    if (this.paused || !this.opts) return;
    const now = Date.now();
    while (this.inflight < MAX_INFLIGHT) {
      const i = this.queue.findIndex((s) => s.nextAt <= now);
      if (i < 0) return;
      const s = this.queue.splice(i, 1)[0];
      this.inflight++;
      void this.send(s).finally(() => {
        this.inflight--;
        this.ev.onQueue(this.pending);
        this.pump();
      });
    }
  }

  private async send(s: Seg) {
    const o = this.opts!;
    let r: Response;
    try {
      r = await fetch(`/v1/transcribe?language=${encodeURIComponent(o.language)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${o.token}`, "Content-Type": "audio/wav" },
        body: s.wav as BodyInit,
      });
    } catch {
      return this.retry(s, null);
    }
    const data = (await r.json().catch(() => null)) as { text?: string; message?: string; retryAfter?: number | null } | null;
    if (r.ok) {
      const text = (data?.text ?? "").trim();
      // 句読点だけ（「。」など）は、雑音を認識しただけなので発言にしない
      if (/[\p{L}\p{N}]/u.test(text)) this.ev.onText({ track: s.track, startMs: s.startMs, endMs: s.endMs, text, segId: s.id });
      return;
    }
    if (r.status === 503 && data && "retryAfter" in data) return this.retry(s, data.retryAfter ? data.retryAfter * 1000 : null);
    if (r.status === 401) {
      this.hold(s, "ログインが切れました。もう一度ログインしてください");
      return;
    }
    // キーがない・違う・上限：直すまで止める
    this.hold(s, data?.message ?? `文字起こしに失敗しました（${r.status}）`);
  }

  private retry(s: Seg, after: number | null) {
    const d = after ?? BACKOFF[Math.min(s.attempts, BACKOFF.length - 1)];
    s.attempts++;
    s.nextAt = Date.now() + d;
    this.queue.push(s);
  }

  private hold(s: Seg, message: string) {
    this.queue.unshift(s);
    if (!this.paused) {
      this.paused = message;
      this.ev.onFatal(message);
    }
  }

  /** 止めていた送信を再開する（キーを直したあと） */
  resume() {
    this.paused = null;
    for (const s of this.queue) s.nextAt = 0;
    this.pump();
  }

  private flushTrack(k: TrackKind) {
    this.handle(k, this.seg[k].flush());
  }

  /** 取り込みを止め、残りの区間を送り切るまで待つ（最大 waitMs）。録っていれば音声を返す */
  async stop(waitMs = 30000): Promise<Recording | null> {
    const rec = await this.stopRecorder();
    document.removeEventListener("visibilitychange", this.onVisible);
    void this.wakeLock?.release().catch(() => {});
    this.wakeLock = null;
    for (const k of ["mic", "browser"] as TrackKind[]) {
      if (this.states[k] === "running") {
        this.flushTrack(k);
        this.setState(k, "stopped", null);
      }
    }
    for (const s of this.streams) s.getTracks().forEach((t) => t.stop());
    for (const n of this.nodes) n.disconnect();
    this.streams = [];
    this.nodes = [];
    if (this.levelTimer) clearInterval(this.levelTimer);
    this.ev.onLevels(0, 0);
    await this.ctx?.close().catch(() => {});
    this.ctx = null;
    this.sink = null;
    this.recDest = null;
    this.browserStream = null;
    const end = Date.now() + waitMs;
    while (this.pending > 0 && !this.paused && Date.now() < end) {
      for (const s of this.queue) s.nextAt = Math.min(s.nextAt, Date.now() + 1000);
      this.pump();
      await new Promise((r) => setTimeout(r, 200));
    }
    // 送り切れなかった区間は、このページが開いている間、送り続ける
    if (this.pending === 0 && this.pumpTimer) clearInterval(this.pumpTimer);
    return rec;
  }
}
