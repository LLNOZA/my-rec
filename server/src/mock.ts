// RECALL_MODE=mock：通信せず、時間経過でボットの状態を進める（試験と画面確認用）。
// 会議 URL に次の文字列を含めると、失敗の流れを再現できる。
//   "mock-denied"  … 入室待ちのあと入室拒否
//   "mock-invalid" … URL無効（fatal）
//   "mock-wait"    … 入室待ちのまま止まる（待ち時間切れの確認用）
import { randomUUID } from "node:crypto";
import type { CreateBotOptions, RecallAdapter, RecallStatusEvent } from "./types.ts";

interface MockBot {
  id: string;
  myrecBotId: string;
  meetingUrl: string;
  timers: ReturnType<typeof setTimeout>[];
  phase: "running" | "ended";
  recorded: boolean;
  deleted: boolean;
}

export class MockRecallAdapter implements RecallAdapter {
  private bots = new Map<string, MockBot>();
  private handler: ((ev: RecallStatusEvent) => void) | null = null;
  private stepMs: number;
  private autoEndMs: number;
  /** 試験で確かめるための呼び出し記録。 */
  calls: { method: string; recallBotId?: string }[] = [];

  constructor(opts: { stepMs: number; autoEndMs: number }) {
    this.stepMs = opts.stepMs;
    this.autoEndMs = opts.autoEndMs;
  }

  onStatus(handler: (ev: RecallStatusEvent) => void): void {
    this.handler = handler;
  }

  private emit(b: MockBot, code: string, subCode: string | null = null) {
    this.handler?.({ recallBotId: b.id, myrecBotId: b.myrecBotId, code, subCode, at: new Date().toISOString() });
  }

  private later(b: MockBot, ms: number, fn: () => void) {
    b.timers.push(setTimeout(fn, ms));
  }

  async createBot(opts: CreateBotOptions) {
    const b: MockBot = { id: "mock-" + randomUUID(), myrecBotId: opts.myrecBotId, meetingUrl: opts.meetingUrl,
      timers: [], phase: "running", recorded: false, deleted: false };
    this.bots.set(b.id, b);
    this.calls.push({ method: "createBot", recallBotId: b.id });
    const s = this.stepMs;
    const url = opts.meetingUrl;
    // 作成応答のあとに状態が届くよう、最初の通知も遅らせる。
    this.later(b, Math.max(1, Math.floor(s / 4)), () => this.emit(b, "joining_call"));
    if (url.includes("mock-invalid")) {
      this.later(b, s, () => { b.phase = "ended"; this.emit(b, "fatal", "meeting_link_invalid"); });
      return { recallBotId: b.id };
    }
    this.later(b, s, () => this.emit(b, "in_waiting_room"));
    if (url.includes("mock-wait")) return { recallBotId: b.id };
    if (url.includes("mock-denied")) {
      this.later(b, 2 * s, () => { this.end(b, "bot_kicked_from_waiting_room"); });
      return { recallBotId: b.id };
    }
    this.later(b, 2 * s, () => this.emit(b, "in_call_not_recording"));
    this.later(b, 3 * s, () => { b.recorded = true; this.emit(b, "in_call_recording"); });
    if (this.autoEndMs > 0) this.later(b, 3 * s + this.autoEndMs, () => this.end(b, "timeout_exceeded_everyone_left"));
    return { recallBotId: b.id };
  }

  private end(b: MockBot, subCode: string) {
    if (b.phase === "ended") return;
    b.phase = "ended";
    for (const t of b.timers) clearTimeout(t);
    b.timers = [];
    this.emit(b, "call_ended", subCode);
    this.later(b, this.stepMs, () => this.emit(b, "done"));
  }

  async leaveCall(recallBotId: string) {
    this.calls.push({ method: "leaveCall", recallBotId });
    const b = this.bots.get(recallBotId);
    if (b) setTimeout(() => this.end(b, "bot_received_leave_call"), 1);
  }

  async getAudioUrl(recallBotId: string) {
    const b = this.bots.get(recallBotId);
    return b && b.recorded && !b.deleted ? `mock://audio/${recallBotId}` : null;
  }

  async fetchAudio(recallBotId: string) {
    if (!(await this.getAudioUrl(recallBotId))) return null;
    const wav = makeWav(3);
    return { body: wav, contentType: "audio/wav", contentLength: wav.length };
  }

  async fetchVideo(recallBotId: string) {
    if (!(await this.getAudioUrl(recallBotId))) return null;
    // 中身は試験用の小さなバイト列（再生はできない）
    const mp4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 105, 115, 111, 109, 105, 115, 111, 50]);
    return { body: mp4, contentType: "video/mp4", contentLength: mp4.length };
  }

  async deleteMedia(recallBotId: string) {
    this.calls.push({ method: "deleteMedia", recallBotId });
    const b = this.bots.get(recallBotId);
    if (b) b.deleted = true;
  }

  close() {
    for (const b of this.bots.values()) for (const t of b.timers) clearTimeout(t);
  }
}

/** 16 kHz・モノラル・16 bit の短い WAV（440 Hz の音）を作る。 */
export function makeWav(seconds: number): Uint8Array {
  const rate = 16000;
  const n = Math.floor(rate * seconds);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 8000), 44 + i * 2);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.length);
}
