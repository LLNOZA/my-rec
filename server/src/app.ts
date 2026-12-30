import { askAllMock } from "./askall.ts";
import { termFixMock } from "./termfix.ts";
import { askMock, suggestVocabularyMock, summarizeMock, titleMock } from "./summary.ts";
import { issuesMock, minutesMock } from "./issues.ts";
import { Speechmatics } from "./speechmatics.ts";
import { Translator, type TranslationOptions } from "./translate.ts";
import { assistMock } from "./assist.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import type { DatabaseSync } from "node:sqlite";
import { WebSocketServer, type WebSocket } from "ws";
import type { Config } from "./config.ts";
import { findTokenId, issueToken, openDb } from "./db.ts";
import type { FileStore } from "./files.ts";
import { FsFileStore } from "./files-node.ts";
import { bearer as webBearer, driveMoveStep, route, wsToken, type RouterDeps } from "./router.ts";
import { SyncStore } from "./sync.ts";
import { userOfToken } from "./users.ts";
import { attachRecallConfig } from "./recallhost.ts";
import { pipeline } from "node:stream/promises";
import { MockRecallAdapter } from "./mock.ts";
import { LiveRecallAdapter } from "./recall.ts";
import { BotService } from "./service.ts";
import type { Bot, RecallAdapter } from "./types.ts";

export interface App {
  server: Server;
  service: BotService;
  sync: SyncStore;
  db: DatabaseSync;
  adapter: RecallAdapter;
  /** 17.70 録画を Drive に移す作業を 1 つ進める（試験用。ふだんは定期処理が呼ぶ） */
  moveStep(): Promise<boolean>;
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
}

export interface AppOptions {
  config: Config;
  adapter?: RecallAdapter;
  db?: DatabaseSync;
  now?: () => number;
  audioRetryDelaysMs?: number[];
  /** false にすると定期処理（待ち時間切れの確認）を動かさない。試験で sweep() を直接呼ぶとき用。 */
  sweep?: boolean;
  /** 音声の置き場（試験用）。null で無効。省略すると設定の FILES_DIR。 */
  files?: FileStore | null;
  /** 要約・文字起こしの差し替え（試験用） */
  summarize?: RouterDeps["summarize"];
  title?: RouterDeps["title"];
  ask?: RouterDeps["ask"];
  askAll?: RouterDeps["askAll"];
  termFix?: RouterDeps["termFix"];
  googleFetch?: RouterDeps["googleFetch"];
  suggestVocabulary?: RouterDeps["suggestVocabulary"];
  issues?: RouterDeps["issues"];
  assist?: RouterDeps["assist"];
  translation?: TranslationOptions;
  speechmaticsFetch?: typeof fetch;
  minutes?: RouterDeps["minutes"];
  transcribe?: RouterDeps["transcribe"];
}

export function createApp(opts: AppOptions): App {
  const { config } = opts;
  const db = opts.db ?? openDb(config.databasePath);
  const adapter: RecallAdapter = opts.adapter ?? (config.recallMode === "mock"
    ? new MockRecallAdapter({ stepMs: config.mockStepMs, autoEndMs: config.mockAutoEndMs })
    : new LiveRecallAdapter({ region: config.recallRegion, apiKey: requireKey(config) }));
  const service = new BotService({
    db, adapter, monthlyLimitMinutes: config.monthlyLimitMinutes, waitingTimeoutMs: config.waitingTimeoutMs,
    now: opts.now, audioRetryDelaysMs: opts.audioRetryDelaysMs,
  });

  // ---------------------------------------------------------- WebSocket
  // ブラウザはサブプロトコル "myrec" で認証するので、それを選んで返す
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (ps) => (ps.has("myrec") ? "myrec" : false) });
  const clients = new Map<string, Set<WebSocket>>();
  service.onChange((userId: string, bot: Bot) => {
    const msg = JSON.stringify({ type: "bot", bot });
    for (const ws of clients.get(userId) ?? []) if (ws.readyState === ws.OPEN) ws.send(msg);
  });
  const alive = new WeakMap<WebSocket, boolean>();
  const ping = setInterval(() => {
    for (const set of clients.values()) for (const ws of set) {
      if (alive.get(ws) === false) { ws.terminate(); continue; }
      alive.set(ws, false);
      ws.ping();
    }
  }, 30000);

  // ---------------------------------------------------------- HTTP
  const files = opts.files !== undefined ? opts.files : config.filesDir ? new FsFileStore(config.filesDir) : null;
  const sync = new SyncStore(db, service.now);
  const deps: RouterDeps = {
    publish: (userId: string, msg: unknown) => {
      const m = JSON.stringify(msg);
      for (const ws of clients.get(userId) ?? []) if (ws.readyState === ws.OPEN) ws.send(m);
    },
    db, service, sync, files, webhookSecret: config.recallWebhookSecret,
    loginPassword: config.loginPassword, adminEmail: config.adminEmail, issueToken: (name, kind, userId) => issueToken(db, name, kind, userId ?? null),
    summarize: opts.summarize,
    title: opts.title,
    ask: opts.ask,
    askAll: opts.askAll,
    googleFetch: opts.googleFetch,
    termFix: opts.termFix,
    suggestVocabulary: opts.suggestVocabulary,
    issues: opts.issues,
    assist: opts.assist,
    speechmatics: new Speechmatics(db, service.now, opts.speechmaticsFetch),
    translator: new Translator(db, service.now, opts.translation ?? {
      model: process.env.TRANSLATE_MODEL,
      perMinute: Number(process.env.TRANSLATE_PER_MINUTE),
      perDay: Number(process.env.TRANSLATE_PER_DAY),
    }),
    minutes: opts.minutes,
    transcribe: opts.transcribe,
  };
  // 手元の確認用（OPENAI_MOCK=1）：OpenAI を呼ばず、決まった形の字幕と要約を返す
  if (process.env.OPENAI_MOCK && !opts.summarize && !opts.transcribe) {
    deps.summarize = summarizeMock;
    deps.title = titleMock;
    deps.ask = askMock;
    deps.askAll = askAllMock;
    deps.termFix = termFixMock;
    deps.suggestVocabulary = suggestVocabularyMock;
    deps.issues = issuesMock;
    deps.assist = assistMock;
    deps.minutes = minutesMock;
    deps.transcribe = async (_k, wav) => ({ ok: true as const, text: `模擬の発言（${((wav.length - 44) / 32000).toFixed(1)}秒）` });
  }
  // 渡されたアダプター（試験）や mock のときは差し替えない
  attachRecallConfig({
    db, service, deps, now: service.now,
    env: {
      mode: opts.adapter || config.recallMode === "mock" ? "mock" : "live",
      apiKey: config.recallApiKey, webhookSecret: config.recallWebhookSecret, region: config.recallRegionFixed ? config.recallRegion : null,
    },
  });
  const server = createServer((req, res) => {
    toResponse(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) { res.writeHead(500); res.end(); } else res.destroy();
    });
  });

  async function toResponse(req: IncomingMessage, res: ServerResponse) {
    const method = req.method ?? "GET";
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) for (const x of v) headers.append(k, x);
      else if (v !== undefined) headers.set(k, v);
    }
    // 17.65 相手の IP（回数の制限に使う）：前に置いたプロキシ（TRUST_PROXY=1）のときだけ、送られてきた見出しを信じる
    if (process.env.TRUST_PROXY !== "1") {
      headers.delete("cf-connecting-ip");
      headers.set("x-forwarded-for", req.socket.remoteAddress ?? "local");
    }
    const hasBody = method !== "GET" && method !== "HEAD";
    const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
      method, headers,
      body: hasBody ? (Readable.toWeb(req) as unknown as ReadableStream) : undefined,
      // @ts-expect-error Node の fetch は本文を流すとき duplex が要る
      duplex: hasBody ? "half" : undefined,
    });
    const response = await route(request, deps);
    const out: Record<string, string> = {};
    response.headers.forEach((v, k) => { out[k] = v; });
    res.writeHead(response.status, out);
    if (!response.body || method === "HEAD") { res.end(); return; }
    await pipeline(Readable.fromWeb(response.body as any), res);
  }

  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname.replace(/\/+$/, "");
    const h = req.headers.authorization;
    const sp = req.headers["sec-websocket-protocol"];
    const hdrs: Record<string, string> = {};
    if (h) hdrs.authorization = h;
    if (typeof sp === "string") hdrs["sec-websocket-protocol"] = sp;
    const token = wsToken(new Request("http://x/", { headers: hdrs }));
    const tokenId0 = token ? findTokenId(db, token) : null;
    const user = tokenId0 ? userOfToken(db, tokenId0, config.loginPassword, new Date(service.now()).toISOString()) : null;
    // ボットの知らせは、同じユーザーのすべての端末に送る
    const tokenId = user?.id ?? null;
    if (path !== "/v1/events" || !tokenId) {
      socket.write(`HTTP/1.1 ${path !== "/v1/events" ? "404 Not Found" : "401 Unauthorized"}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      let set = clients.get(tokenId);
      if (!set) clients.set(tokenId, (set = new Set()));
      set.add(ws);
      alive.set(ws, true);
      ws.on("pong", () => alive.set(ws, true));
      ws.on("close", () => { set!.delete(ws); if (set!.size === 0) clients.delete(tokenId); });
      ws.on("error", () => ws.terminate());
    });
  });

  const sweepTimer = opts.sweep === false ? null
    : setInterval(() => { service.sweep().catch((e) => console.error("sweep", e)); }, config.sweepIntervalMs);
  // 17.70 録画を Google ドライブに移す作業（1 つずつ、続きがある間は続けて）
  let moving = false;
  const moveTimer = opts.sweep === false ? null
    : setInterval(() => {
        if (moving) return;
        moving = true;
        void (async () => {
          try {
            while (await driveMoveStep(deps));
          } catch (e) {
            console.error("drive move", e);
          } finally {
            moving = false;
          }
        })();
      }, 3000);

  return {
    server, service, sync, db, adapter,
    moveStep: () => driveMoveStep(deps),
    listen(port = config.port) {
      return new Promise((resolve) => {
        server.listen(port, () => {
          const a = server.address();
          resolve(typeof a === "object" && a ? a.port : port);
        });
      });
    },
    async close() {
      clearInterval(ping);
      if (sweepTimer) clearInterval(sweepTimer);
      if (moveTimer) clearInterval(moveTimer);
      service.close();
      adapter.close?.();
      for (const set of clients.values()) for (const ws of set) ws.terminate();
      wss.close();
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      if (!opts.db) db.close();
    },
  };
}

function requireKey(config: Config): string {
  if (!config.recallApiKey) throw new Error("RECALL_MODE=live には RECALL_API_KEY が必要です");
  return config.recallApiKey;
}
