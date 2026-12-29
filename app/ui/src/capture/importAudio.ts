// 17.90 録音のファイルを、このブラウザで 16kHz のモノラルに直して区切り、OpenAI で文字にする（ブラウザ版）
import { AdaptiveEnergyDetector, encodeWav, SAMPLE_RATE, Segmenter, type VadEvent } from "./vad";

export interface AudioLine { startMs: number; endMs: number; text: string }
/** サーバーの MAX_FILE_BYTES（server/src/files.ts）と同じ */
const MAX_BYTES = 500 * 1024 * 1024;
const INFLIGHT = 3;
const RETRY = [1000, 3000, 8000, 20_000, 40_000];

/** 音声を発言ごとの区間に分ける */
export function cut(ch: Float32Array): Extract<VadEvent, { type: "segment" }>[] {
  const seg = new Segmenter(new AdaptiveEnergyDetector());
  const out: VadEvent[] = [];
  const N = 1600;
  for (let i = 0; i < ch.length; i += N) {
    const part = ch.subarray(i, i + N);
    const pcm = new Int16Array(part.length);
    for (let j = 0; j < part.length; j++) pcm[j] = Math.max(-1, Math.min(1, part[j])) * 32767;
    out.push(...seg.push(pcm));
  }
  out.push(...seg.flush());
  return out.filter((e) => e.type === "segment");
}

export async function transcribeFile(file: File, token: string, onProgress: (label: string, rate: number) => void, signal: AbortSignal): Promise<{ lines: AudioLine[]; durationMs: number }> {
  if (file.size > MAX_BYTES) throw new Error("ファイルが大きすぎます（500MB まで）");
  onProgress("音声を読んでいます", 0);
  let ch: Float32Array;
  let durationMs: number;
  try {
    const buf = await new OfflineAudioContext(1, 1, SAMPLE_RATE).decodeAudioData(await file.arrayBuffer());
    durationMs = Math.round(buf.duration * 1000);
    ch = buf.getChannelData(0);
    // 左右に人を分けて録ったものもあるので、全部のチャンネルを混ぜる
    for (let c = 1; c < buf.numberOfChannels; c++) {
      const o = buf.getChannelData(c);
      for (let i = 0; i < ch.length; i++) ch[i] += (o[i] - ch[i]) / (c + 1);
    }
  } catch {
    throw new Error("この音声は、このブラウザで読めませんでした（形式が違うか、長すぎます）。m4a・mp3・wav を試してください");
  }
  signal.throwIfAborted();
  const segs = cut(ch);
  if (!segs.length) throw new Error("この録音から声を見つけられませんでした");
  const lines: (AudioLine | null)[] = segs.map(() => null);
  let next = 0;
  let done = 0;
  const stop = new AbortController();
  const both = AbortSignal.any([signal, stop.signal]);
  const worker = async () => {
    while (next < segs.length) {
      both.throwIfAborted();
      const i = next++;
      const s = segs[i];
      const text = await send(encodeWav(s.samples), token, both);
      if (/[\p{L}\p{N}]/u.test(text)) lines[i] = { startMs: s.startMs, endMs: s.endMs, text };
      onProgress(`文字にしています（${++done} / ${segs.length}）`, done / segs.length);
    }
  };
  onProgress(`文字にしています（0 / ${segs.length}）`, 0);
  try {
    await Promise.all(Array.from({ length: INFLIGHT }, worker));
  } catch (e) {
    stop.abort(); // 残りの送信も止める
    throw e;
  }
  const out = lines.filter((l): l is AudioLine => !!l);
  if (!out.length) throw new Error("この録音から文字を起こせませんでした");
  return { lines: out, durationMs };
}

async function send(wav: Uint8Array, token: string, signal: AbortSignal): Promise<string> {
  let last = "サーバーにつながりません";
  for (let i = 0; i <= RETRY.length; i++) {
    let wait = RETRY[i];
    try {
      const r = await fetch("/v1/transcribe?language=ja", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "audio/wav" }, body: wav as BodyInit, signal });
      const d = (await r.json().catch(() => null)) as { text?: string; message?: string; retryAfter?: number | null } | null;
      if (r.ok) return (d?.text ?? "").trim();
      last = d?.message ?? `文字起こしに失敗しました（${r.status}）`;
      // 直しようのないもの（キーがない・ログイン切れなど）は、すぐ知らせる
      if (!(r.status === 429 || (r.status >= 500 && (d === null || "retryAfter" in d)))) throw Object.assign(new Error(last), { fatal: true });
      if (d?.retryAfter) wait = Math.min(60, d.retryAfter) * 1000;
    } catch (e) {
      if (signal.aborted || (e as { fatal?: boolean }).fatal) throw e;
    }
    if (i < RETRY.length) await new Promise((ok) => setTimeout(ok, wait));
    signal.throwIfAborted();
  }
  throw new Error(last);
}
