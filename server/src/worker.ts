// Cloudflare Workers で動かす入口（CONTRACTS.md 7.4）。
// すべての要求を1つの Durable Object（Hub）に集め、その中の SQLite に保存する。
// Node 版（app.ts）と同じ BotService・SyncStore・route() を使う。
import { askAllMock } from "./askall.ts";
import { termFixMock } from "./termfix.ts";
import { askMock, suggestVocabularyMock, summarizeMock, titleMock } from "./summary.ts";
import { issuesMock, minutesMock } from "./issues.ts";
import { Speechmatics } from "./speechmatics.ts";
import { Translator } from "./translate.ts";
import { assistMock } from "./assist.ts";
import { DurableObject } from "cloudflare:workers";
import type { ByteRange, FileStore, StoredFile } from "./files.ts";
import { MockRecallAdapter } from "./mock.ts";
import { attachRecallConfig } from "./recallhost.ts";
import { bearer, driveMovePending, driveMoveStep, json, route, wsToken, type RouterDeps } from "./router.ts";
import { DRIVE_SCHEMA } from "./drive.ts";
import { BotService } from "./service.ts";
import { DoSqlDb, type DoSqlStorage } from "./sql.ts";
import { SCHEMA, findTokenId, issueToken, migrateStore } from "./store.ts";
import { SyncStore } from "./sync.ts";
import { ensureAdmin, userOfToken } from "./users.ts";
import type { Bot, RecallAdapter } from "./types.ts";
import { GOOGLE_SCHEMA } from "./google.ts";
import { PREP_SCHEMA } from "./prep.ts";
import { BOOKING_SCHEMA } from "./booking.ts";
import { MCP_WRITE_SCHEMA } from "./mcpwrite.ts";
import { DIRECTORY_SCHEMA } from "./directory.ts";
import { PREFS_SCHEMA } from "./prefs.ts";

// ---- 使う分だけの型（@cloudflare/workers-types は Node の型とぶつかるので入れない）----
interface R2Object { body: ReadableStream<Uint8Array>; size: number; httpMetadata?: { contentType?: string } }
interface R2Bucket {
  put(key: string, value: ReadableStream | ArrayBuffer | Uint8Array, opts?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  get(key: string, opts?: { range?: { offset: number; length: number } }): Promise<R2Object | null>;
  head(key: string): Promise<{ size: number } | null>;
  list(opts: { prefix: string; cursor?: string }): Promise<{ objects: { key: string; size: number }[]; truncated: boolean; cursor?: string }>;
  delete(keys: string | string[]): Promise<void>;
}
interface DurableObjectStub { fetch(req: Request): Promise<Response> }
interface DurableObjectNamespace { idFromName(name: string): unknown; get(id: unknown): DurableObjectStub }
interface HubState {
  storage: { sql: DoSqlStorage; getAlarm(): Promise<number | null>; setAlarm(t: number): Promise<void> };
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  getTags(ws: WebSocket): string[];
}
declare const FixedLengthStream: { new (n: number): { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> } };
declare const WebSocketPair: { new (): { 0: WebSocket; 1: WebSocket } };

export interface Env {
  HUB: DurableObjectNamespace;
  FILES?: R2Bucket;
  RECALL_MODE?: string;
  RECALL_API_KEY?: string;
  RECALL_REGION?: string;
  /** これを入れると、画面からリージョンを変えられなくなる */
  RECALL_REGION_FIXED?: string;
  RECALL_WEBHOOK_SECRET?: string;
  ADMIN_SECRET?: string;
  LOGIN_PASSWORD?: string;
  /** 以前の管理者を、このメールのアカウントにする */
  ADMIN_EMAIL?: string;
  OPENAI_KEY_TO_MEMBERS?: string;
  MONTHLY_LIMIT_MINUTES?: string;
  WAITING_TIMEOUT_SEC?: string;
  MOCK_STEP_MS?: string;
  /** 手元の試験用：OpenAI を呼ばず、区間の長さを文字にして返す */
  TRANSCRIBE_MOCK?: string;
  TRANSLATE_MODEL?: string;
  TRANSLATE_PER_MINUTE?: string;
  TRANSLATE_PER_DAY?: string;
  MOCK_AUTO_END_SEC?: string;
}

class R2FileStore implements FileStore {
  private b: R2Bucket;
  constructor(b: R2Bucket) {
    this.b = b;
  }
  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, size: number, contentType: string) {
    if (body instanceof Uint8Array) {
      await this.b.put(key, body, { httpMetadata: { contentType } });
      return;
    }
    // R2 は長さの分かる流れしか受けないので、長さを決めた流れに通す
    const { readable, writable } = new FixedLengthStream(size);
    const piping = body.pipeTo(writable);
    await this.b.put(key, readable, { httpMetadata: { contentType } });
    await piping;
  }
  async get(key: string, range?: ByteRange): Promise<StoredFile | null> {
    const o = await this.b.get(key, range ? { range } : undefined);
    // R2 の size はファイル全体の大きさ。範囲を取ったときは、返す長さにする
    return o ? { body: o.body, size: range ? range.length : o.size, contentType: o.httpMetadata?.contentType ?? "application/octet-stream" } : null;
  }
  async head(key: string) {
    return (await this.b.head(key))?.size ?? null;
  }
  async deletePrefix(prefix: string) {
    let n = 0;
    let cursor: string | undefined;
    do {
      const r = await this.b.list({ prefix, cursor });
      if (r.objects.length) await this.b.delete(r.objects.map((o) => o.key));
      n += r.objects.length;
      cursor = r.truncated ? r.cursor : undefined;
    } while (cursor);
    return n;
  }
  async delete(key: string) {
    await this.b.delete(key);
  }
  async list(prefix: string) {
    const out: { key: string; size: number }[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.b.list({ prefix, cursor });
      for (const o of r.objects) out.push({ key: o.key, size: o.size });
      cursor = r.truncated ? r.cursor : undefined;
    } while (cursor);
    return out;
  }
}

const num = (v: string | undefined, def: number | null) => (v === undefined || v === "" ? def : Number(v));
/** 進行中のボットがある間、待ち時間切れと録音の取り直しを確かめる間隔。 */
const ALARM_MS = 15_000;

export class Hub extends DurableObject<Env> {
  private state: HubState;
  private db: DoSqlDb;
  private service: BotService;
  private deps: RouterDeps;

  constructor(ctx: unknown, env: Env) {
    super(ctx as never, env);
    this.state = ctx as HubState;
    this.db = new DoSqlDb(this.state.storage.sql);
    this.db.exec(SCHEMA);
    this.db.exec(GOOGLE_SCHEMA);
    this.db.exec(PREP_SCHEMA);
    this.db.exec(BOOKING_SCHEMA);
    this.db.exec(MCP_WRITE_SCHEMA);
    this.db.exec(DIRECTORY_SCHEMA);
    this.db.exec(PREFS_SCHEMA);
    this.db.exec(DRIVE_SCHEMA);
    migrateStore(this.db);
    const mode = (env.RECALL_MODE ?? "live").toLowerCase();
    const adapter: RecallAdapter =
      mode === "mock" ? new MockRecallAdapter({ stepMs: num(env.MOCK_STEP_MS, 2000)!, autoEndMs: num(env.MOCK_AUTO_END_SEC, 60)! * 1000 }) : { createBot: async () => { throw new Error("準備中"); }, leaveCall: async () => {}, getAudioUrl: async () => null, fetchAudio: async () => null, deleteMedia: async () => {} };
    this.service = new BotService({
      db: this.db, adapter,
      monthlyLimitMinutes: num(env.MONTHLY_LIMIT_MINUTES, null),
      waitingTimeoutMs: num(env.WAITING_TIMEOUT_SEC, 900)! * 1000,
    });
    this.service.onChange((userId: string, bot: Bot) => {
      const msg = JSON.stringify({ type: "bot", bot });
      for (const ws of this.state.getWebSockets(userId)) {
        try { ws.send(msg); } catch { /* 閉じかけ */ }
      }
      void this.ensureAlarm();
    });
    this.deps = {
      publish: (userId: string, msg: unknown) => {
        const m = JSON.stringify(msg);
        for (const ws of this.state.getWebSockets(userId)) {
          try { ws.send(m); } catch { /* 閉じかけ */ }
        }
      },
      db: this.db, service: this.service, sync: new SyncStore(this.db), files: env.FILES ? new R2FileStore(env.FILES) : null,
      webhookSecret: env.RECALL_WEBHOOK_SECRET ?? null,
      adminSecret: env.ADMIN_SECRET ?? null,
      loginPassword: env.LOGIN_PASSWORD || null,
      adminEmail: env.ADMIN_EMAIL || null,
      openaiKeyToMembers: env.OPENAI_KEY_TO_MEMBERS === "1",
      issueToken: (name, kind, userId) => issueToken(this.db, name, kind, userId ?? null),
      afterChange: () => void this.ensureAlarm(),
      speechmatics: new Speechmatics(this.db, this.service.now),
      translator: new Translator(this.db, this.service.now, {
        model: env.TRANSLATE_MODEL,
        perMinute: Number(env.TRANSLATE_PER_MINUTE),
        perDay: Number(env.TRANSLATE_PER_DAY),
      }),
      transcribe: env.TRANSCRIBE_MOCK
        ? async (_k, wav) => {
            await new Promise((r) => setTimeout(r, 300));
            return { ok: true as const, text: `模擬の発言（${((wav.length - 44) / 32000).toFixed(1)}秒）` };
          }
        : undefined,
      summarize: env.TRANSCRIBE_MOCK ? summarizeMock : undefined,
      title: env.TRANSCRIBE_MOCK ? titleMock : undefined,
      ask: env.TRANSCRIBE_MOCK ? askMock : undefined,
      askAll: env.TRANSCRIBE_MOCK ? askAllMock : undefined,
      termFix: env.TRANSCRIBE_MOCK ? termFixMock : undefined,
      suggestVocabulary: env.TRANSCRIBE_MOCK ? suggestVocabularyMock : undefined,
      issues: env.TRANSCRIBE_MOCK ? issuesMock : undefined,
      assist: env.TRANSCRIBE_MOCK ? assistMock : undefined,
      minutes: env.TRANSCRIBE_MOCK ? minutesMock : undefined,
    };
    // 管理者を用意し、ADMIN_EMAIL があれば以前の管理者をそのメールのアカウントにする
    if (env.ADMIN_EMAIL) ensureAdmin(this.db, env.LOGIN_PASSWORD || null, new Date().toISOString(), env.ADMIN_EMAIL);
    // Recall のキーなどは、wrangler secret か、ブラウザ版の設定画面から入れる
    attachRecallConfig({
      db: this.db,
      env: { mode: mode === "mock" ? "mock" : "live", apiKey: env.RECALL_API_KEY, webhookSecret: env.RECALL_WEBHOOK_SECRET, region: env.RECALL_REGION_FIXED },
      service: this.service,
      deps: this.deps,
      now: Date.now,
    });
    // 起動したときに移す作業が残っていれば、続ける
    void this.ensureAlarm();
  }

  private liveBots(): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM bots WHERE status IN ('preparing','waiting','joined','recording','ingesting')").get() as { n: number };
    return Number(r.n);
  }

  private async ensureAlarm() {
    if (this.liveBots() === 0 && !driveMovePending(this.db)) return;
    const cur = await this.state.storage.getAlarm();
    if (cur === null) await this.state.storage.setAlarm(Date.now() + ALARM_MS);
  }

  async alarm() {
    await this.service.sweep();
    // 取り込み中で音声の URL がまだのボットを取り直す（Durable Object が眠るとタイマーは消えるため）
    const rows = this.db.prepare("SELECT id FROM bots WHERE status = 'ingesting' AND recall_done_at IS NOT NULL").all() as { id: string }[];
    for (const r of rows) await this.service.resolveAudio(r.id, Infinity);
    // 17.70 録画を Drive に移す作業を 1 つ進める。続きがあれば、すぐまた起こす
    let more = false;
    try {
      more = await driveMoveStep(this.deps);
    } catch (e) {
      console.error("drive move", e);
    }
    if (more) await this.state.storage.setAlarm(Date.now() + 1000);
    else if (this.liveBots() > 0) await this.state.storage.setAlarm(Date.now() + ALARM_MS);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.replace(/\/+$/, "") === "/v1/events") {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json(426, { error: "upgrade_required", message: "WebSocket で接続してください" });
      const token = wsToken(req);
      const tokenId = token ? findTokenId(this.db, token) : null;
      const user = tokenId ? userOfToken(this.db, tokenId, this.env.LOGIN_PASSWORD || null, new Date().toISOString()) : null;
      if (!user) return json(401, { error: "unauthorized", message: "端末トークンが必要です" });
      const pair = new WebSocketPair();
      // ボットの知らせと会議中の同期は、同じユーザーのすべての端末に送る
      this.state.acceptWebSocket(pair[1], [user.id]);
      const viaProtocol = !bearer(req);
      return new Response(null, { status: 101, webSocket: pair[0], headers: viaProtocol ? { "Sec-WebSocket-Protocol": "myrec" } : {} } as ResponseInit);
    }
    return route(req, this.deps);
  }

  // 眠っている間もつながったままにする（Hibernation API）。アプリからのメッセージは使わない。
  async webSocketMessage(_ws: WebSocket, _msg: string | ArrayBuffer) {}
  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code === 1005 ? 1000 : code); } catch { /* すでに閉じた */ }
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const stub = env.HUB.get(env.HUB.idFromName("main"));
    return stub.fetch(req);
  },
};
