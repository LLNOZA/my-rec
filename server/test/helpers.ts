import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createApp, type App } from "../src/app.ts";
import { loadConfig, type Config } from "../src/config.ts";
import { issueToken, openDb } from "../src/db.ts";
import { RecallError, type CreateBotOptions, type RecallAdapter } from "../src/types.ts";
import { signWebhook } from "../src/webhook.ts";
import { createUser } from "../src/users.ts";

export const SECRET = "whsec_" + randomBytes(24).toString("base64");

/** 本物の Recall の代わりに呼び出しを記録するだけのアダプター（Webhook で状態を進める試験用）。 */
export class FakeAdapter implements RecallAdapter {
  calls: { method: string; recallBotId?: string; opts?: CreateBotOptions }[] = [];
  audioUrl: string | null = null;
  failCreate: Error | null = null;
  async createBot(opts: CreateBotOptions) {
    if (this.failCreate) throw this.failCreate;
    const recallBotId = "rb-" + randomUUID();
    this.calls.push({ method: "createBot", recallBotId, opts });
    return { recallBotId };
  }
  async leaveCall(recallBotId: string) { this.calls.push({ method: "leaveCall", recallBotId }); }
  async getAudioUrl(recallBotId: string) { this.calls.push({ method: "getAudioUrl", recallBotId }); return this.audioUrl; }
  async fetchAudio() { return this.audioUrl ? { body: new Uint8Array([1, 2, 3]), contentType: "audio/mpeg", contentLength: 3 } : null; }
  async deleteMedia(recallBotId: string) { this.calls.push({ method: "deleteMedia", recallBotId }); }
  /** 17.35 Recall が持っている状態の履歴（試験で入れる）。null ならボットがない（404） */
  statusChanges = new Map<string, { code: string; subCode: string | null; at: string }[] | null>();
  async getStatusChanges(recallBotId: string) {
    this.calls.push({ method: "getStatusChanges", recallBotId });
    const v = this.statusChanges.get(recallBotId);
    if (v === null) throw new RecallError("not found", 404, "");
    return v ?? [];
  }
  count(method: string) { return this.calls.filter((c) => c.method === method).length; }
}

export interface TestCtx {
  app: App;
  base: string;
  token: string;
  config: Config;
  clock: { t: number };
  req(method: string, path: string, body?: unknown, token?: string | null): Promise<{ status: number; json: any; res: Response }>;
  webhook(payload: unknown, opts?: { id?: string; secret?: string }): Promise<{ status: number; json: any }>;
  /** 同じユーザー（管理者）の別の端末 */
  botNameOf(meetingId: string): string | undefined;
  newToken(name?: string): string;
  /** 別のユーザー（一般）の端末 */
  otherUserToken(email?: string): string;
  close(): Promise<void>;
}

// 試験では、X-Forwarded-For で相手の IP を変える（17.65）
process.env.TRUST_PROXY ??= "1";

export async function setup(o: {
  env?: Record<string, string>;
  adapter?: RecallAdapter;
  fakeClock?: boolean;
  audioRetryDelaysMs?: number[];
  summarize?: Parameters<typeof createApp>[0]["summarize"];
  title?: Parameters<typeof createApp>[0]["title"];
  ask?: Parameters<typeof createApp>[0]["ask"];
  askAll?: Parameters<typeof createApp>[0]["askAll"];
  termFix?: Parameters<typeof createApp>[0]["termFix"];
  googleFetch?: Parameters<typeof createApp>[0]["googleFetch"];
  suggestVocabulary?: Parameters<typeof createApp>[0]["suggestVocabulary"];
  issues?: Parameters<typeof createApp>[0]["issues"];
  assist?: Parameters<typeof createApp>[0]["assist"];
  translation?: Parameters<typeof createApp>[0]["translation"];
  speechmaticsFetch?: typeof fetch;
  minutes?: Parameters<typeof createApp>[0]["minutes"];
  transcribe?: Parameters<typeof createApp>[0]["transcribe"];
} = {}): Promise<TestCtx> {
  const config = loadConfig({
    RECALL_MODE: "live", RECALL_API_KEY: "test", RECALL_WEBHOOK_SECRET: SECRET, DATABASE_PATH: ":memory:",
    FILES_DIR: mkdtempSync(join(tmpdir(), "myrec-files-")),
    ...o.env,
  });
  const db = openDb(":memory:");
  const clock = { t: Date.parse("2026-11-10T00:00:00Z") };
  const app = createApp({
    config, db, adapter: o.adapter, sweep: false,
    now: o.fakeClock ? () => clock.t : undefined,
    audioRetryDelaysMs: o.audioRetryDelaysMs ?? [5, 5, 5],
    translation: o.translation,
    speechmaticsFetch: o.speechmaticsFetch,
    summarize: o.summarize, title: o.title, ask: o.ask, askAll: o.askAll, termFix: o.termFix, googleFetch: o.googleFetch, suggestVocabulary: o.suggestVocabulary, issues: o.issues, assist: o.assist, minutes: o.minutes, transcribe: o.transcribe,
  });
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const token = issueToken(db, "test").token;
  return {
    app, base, token, config, clock,
    async req(method, path, body, tok = token) {
      const res = await fetch(base + path, {
        method,
        headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const ct = res.headers.get("content-type") ?? "";
      const json = ct.includes("json") ? await res.json() : null;
      return { status: res.status, json, res };
    },
    async webhook(payload, w = {}) {
      const raw = JSON.stringify(payload);
      const id = w.id ?? "msg_" + randomUUID();
      const ts = String(Math.floor((o.fakeClock ? clock.t : Date.now()) / 1000));
      const res = await fetch(base + "/webhooks/recall", {
        method: "POST",
        headers: { "Content-Type": "application/json", "webhook-id": id, "webhook-timestamp": ts,
          "webhook-signature": signWebhook(w.secret ?? SECRET, id, ts, raw) },
        body: raw,
      });
      return { status: res.status, json: await res.json() };
    },
    /** 17.41 表を直接見る試験用 */
    botNameOf(meetingId: string) { return (db.prepare("SELECT bot_name FROM bots WHERE meeting_id = ?").get(meetingId) as { bot_name: string } | undefined)?.bot_name; },
    newToken(name = "other") { return issueToken(db, name).token; },
    otherUserToken(email = `u${randomUUID().slice(0, 8)}@example.com`) {
      const u = createUser(db, { email, password: "password-1", role: "member" }, new Date().toISOString());
      return issueToken(db, email, "device", u.id).token;
    },
    async close() { await app.close(); db.close(); },
  };
}

export function statusPayload(recallBotId: string, code: string, at: string, subCode: string | null = null) {
  return { event: `bot.${code}`, data: { data: { code, sub_code: subCode, updated_at: at }, bot: { id: recallBotId, metadata: {} } } };
}

/** WebSocket で受け取った {type:"bot"} を貯める。 */
export async function connectEvents(base: string, token: string) {
  const ws = new WebSocket(base.replace("http", "ws") + "/v1/events", { headers: { Authorization: `Bearer ${token}` } });
  const messages: any[] = [];
  ws.on("message", (d) => messages.push(JSON.parse(String(d))));
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  return { ws, messages };
}

export async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 5000, label = "条件"): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`${label} を待っていて時間切れ`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
