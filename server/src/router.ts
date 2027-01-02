// HTTP の入口（WebSocket 以外）。fetch の Request / Response だけで書き、Node と Cloudflare の両方から呼ぶ。
import type { FileStore } from "./files.ts";
import { Directory, handleDirHttp } from "./directory.ts";
import { getPrefs, putPrefs } from "./prefs.ts";
import { issuesWithClaude, minutesTextUnder, minutesWithClaude, parseIssuesInput } from "./issues.ts";
import type { Speechmatics } from "./speechmatics.ts";
import { readTranslation, TranslationLimit, type Translator } from "./translate.ts";
import { assistWithClaude, parseAssistInput } from "./assist.ts";
import { createShare, revokeShare, shareOf, sharePage } from "./share.ts";
import { HEADERS as BOOKING_HEADERS, bookingExists, bookingOf, bookingPage, bookingProblem, bookingSubmit, parseSettings, revokeBooking, saveBooking } from "./booking.ts";
import { MAX_FILE_BYTES, contentTypeOf, meetingPrefix, parseRange, validFileKey, fileAccess } from "./files.ts";
import type { SqlDb } from "./sql.ts";
import { BotService, HttpError } from "./service.ts";
import { findTokenId, revokeToken, tokenKind, type TokenKind } from "./store.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import { SyncStore } from "./sync.ts";
import { changeOwnPassword, checkLogin, checkLoginById, createUser, ensureAdmin, getUser, listUsers, updateUser, userOfToken, type User } from "./users.ts";
import { getAnthropicKey, getGoogleCreds, getOpenaiKey, testOpenaiKey, transcribeWithOpenai, type ConfigInput, type ConfigView } from "./appconfig.ts";
import { verifyWebhook, webhookHeadersFromWeb } from "./webhook.ts";
import { cacheLive, liveRows } from "./liveCache.ts";
import { handleMcp, mcpPreflight } from "./mcp.ts";
import { listWrites, type WriteCtx } from "./mcpwrite.ts";
import { askAllWithClaude, loadDetails, loadIndex, parseAskAllInput, type AskAllFn } from "./askall.ts";
import { callbackPage, confirmPage, Google, type Fetch } from "./google.ts";
import { Drive, RoutedFileStore } from "./drive.ts";
import { aboutPage, privacyPage } from "./legal.ts";
import { addPrepFile, attachmentBlocks, findPrep, putPrepText, removePrepFile, setPrepFileAi, validPrepKey, PREP_MAX_FILE_BYTES } from "./prep.ts";
import { parseTermFixInput, termFixWithClaude, termWord, type TermFixFn } from "./termfix.ts";
import { parseKeptTodos, withKeptTodos } from "./keptTodos.ts";
import { cleanTerms, getVocabulary, parseSummaryInput, parseTitleInput, pastTitlesFor, type PastMeetingRow, parseAskInput, askWithClaude, suggestVocabularyWithClaude, vocabMaterial, setVocabularySeeded, VOCAB_MAX_TERMS, putVocabulary, summarizeWithClaude, summaryText, testAnthropicKey, titleWithClaude, vocabularyPrompt } from "./summary.ts";

const MAX_BODY = 1024 * 1024;
/** 文字起こしの 1 区間（15 秒 + 余白の 16kHz モノラル WAV は約 0.5MB） */
const TRANSCRIBE_MAX = 2 * 1024 * 1024;
const isWavHeader = (b: Uint8Array) => {
  if (
    b.length < 44 ||
    b[0] !== 0x52 || b[1] !== 0x49 || b[2] !== 0x46 || b[3] !== 0x46 ||
    b[8] !== 0x57 || b[9] !== 0x41 || b[10] !== 0x56 || b[11] !== 0x45
  ) return false;
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const end = 8 + view.getUint32(4, true);
  if (end < 44 || end > b.length) return false;
  let sawFmt = false;
  let sawData = false;
  let off = 12;
  for (; off + 8 <= end;) {
    const size = view.getUint32(off + 4, true);
    if (size + (size & 1) > end - off - 8) return false;
    const isFmt = b[off] === 0x66 && b[off + 1] === 0x6d && b[off + 2] === 0x74 && b[off + 3] === 0x20;
    const isData = b[off] === 0x64 && b[off + 1] === 0x61 && b[off + 2] === 0x74 && b[off + 3] === 0x61;
    if (isFmt) {
      if (size < 16) return false;
      const fmt = view.getUint16(off + 8, true);
      const ch = view.getUint16(off + 10, true);
      const sr = view.getUint32(off + 12, true);
      if (fmt === 0 || ch === 0 || sr === 0) return false;
      sawFmt = true;
    } else if (isData) {
      if (size === 0) return false;
      sawData = true;
    }
    off += 8 + size + (size & 1);
  }
  return off === end && sawFmt && sawData;
};
/** パスワードの試行の制限：15 分に、1 つの IP から 5 回、全体で 30 回まで失敗できる */
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_PER_IP = 5;
// 17.42 アカウントごと。全体の上限だけだと、誰かがわざと失敗を重ねて全員を締め出せたため
const LOGIN_MAX_PER_ACCOUNT = 10;
// 大量の IP からの総当たりへの最後の歯止め（ふだんは届かない数）
const LOGIN_MAX_TOTAL = 1000;
/** 同期の書き込みは会議の文書をまとめて送るので大きめ。 */
const MAX_SYNC_BODY = 8 * 1024 * 1024;

export interface RouterDeps {
  db: SqlDb;
  /** 17.11：同じユーザーのつながっている端末すべてに知らせる（WebSocket） */
  publish?: (userId: string, msg: unknown) => void;
  service: BotService;
  sync: SyncStore;
  /** 音声の置き場。なければ音声の同期は使えない（503）。 */
  files: FileStore | null;
  webhookSecret: string | null;
  /** Webhook のシークレットを毎回読み直す（画面から変えられるため） */
  webhookSecretNow?: () => string | null;
  /** 管理用の秘密（Cloudflare でトークンを発行するときに使う）。 */
  adminSecret?: string | null;
  issueToken?: (name: string, kind?: TokenKind, userId?: string | null) => { id: string; token: string };
  /** 以前の管理者（メール欄 admin）に付けるメールアドレス（ADMIN_EMAIL） */
  adminEmail?: string | null;
  /** 17.35 移行のあいだだけ：古い Mac（0.1.41 まで）のメンバーにも OpenAI のキーを渡す（env OPENAI_KEY_TO_MEMBERS=1） */
  openaiKeyToMembers?: boolean;
  /** ブラウザ版のログイン用パスワード。なければパスワードでは入れない */
  loginPassword?: string | null;
  /** サーバーの設定（Recall のキーなど）を画面から読む・書く。書いたあと、つなぎ先を替えるのは host の仕事 */
  config?: {
    view(baseUrl: string): ConfigView;
    save(input: ConfigInput): Promise<string | null>;
    /** Recall につながるか確かめる */
    test(): Promise<{ ok: boolean; message: string }>;
  };
  /** 文字起こしの差し替え（試験用） */
  transcribe?: typeof transcribeWithOpenai;
  /** 要約の差し替え（試験用） */
  summarize?: typeof summarizeWithClaude;
  title?: typeof titleWithClaude;
  ask?: typeof askWithClaude;
  askAll?: AskAllFn;
  /** 17.17 Google への通信（試験で差し替える） */
  googleFetch?: Fetch;
  /** 17.14 字幕の聞き間違いを単語登録の言葉に直す */
  termFix?: TermFixFn;
  suggestVocabulary?: typeof suggestVocabularyWithClaude;
  issues?: typeof issuesWithClaude;
  assist?: typeof assistWithClaude;
  translator: Translator;
  speechmatics: Speechmatics;
  minutes?: typeof minutesWithClaude;
  /** ボットを呼べない理由（Recall のキーが未設定など）。あれば POST /v1/bots は 503。 */
  botsDisabledReason?: string | null;
  /** 書き込みのあと（Cloudflare ではアラームの予約に使う）。 */
  afterChange?: () => void;
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}

export function bearer(req: Request): string | null {
  const h = req.headers.get("authorization");
  const m = h ? /^Bearer\s+(\S+)\s*$/i.exec(h) : null;
  return m ? m[1] : null;
}

async function readText(req: Request, limit: number): Promise<string> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > limit) throw new HttpError(413, "too_large", "本文が大きすぎます");
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > limit) throw new HttpError(413, "too_large", "本文が大きすぎます");
  return new TextDecoder().decode(buf);
}

async function readBytes(req: Request, limit: number): Promise<Uint8Array> {
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > limit) throw new HttpError(413, "too_large", "大きすぎます");
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > limit) throw new HttpError(413, "too_large", "大きすぎます");
  return buf;
}

async function readJson(req: Request, limit = MAX_BODY): Promise<unknown> {
  const raw = await readText(req, limit);
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new HttpError(400, "bad_json", "JSON ではありません");
  }
}

/** 回数の制限に使う相手の IP。IPv6 は /64 でまとめる（1 人が持つ範囲） */
export function ipKey(raw: string): string {
  const ip = raw.trim().slice(0, 64).toLowerCase();
  if (!ip.includes(":") || /^::ffff:\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip.replace(/^::ffff:/, "");
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return `${full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

/** 署名つき URL の有効期間（ブラウザの <audio> は Authorization を送れないため） */
const SIGNED_URL_SEC = 2 * 60 * 60;

function tokenHashById(db: SqlDb, id: string): string | null {
  const r = db.prepare("SELECT token_hash FROM tokens WHERE id = ? AND revoked_at IS NULL").get(id) as { token_hash: string } | undefined;
  return r?.token_hash ?? null;
}

function fileSig(tokenHash: string, key: string, exp: number): string {
  return createHmac("sha256", tokenHash).update(`${key}\n${exp}`).digest("hex");
}

/** 署名つき URL の確認。正しければ true */
function verifySigned(db: SqlDb, key: string, url: URL, nowMs: number): boolean {
  const tid = url.searchParams.get("tid"), exp = Number(url.searchParams.get("exp")), sig = url.searchParams.get("sig");
  if (!tid || !sig || !Number.isFinite(exp) || exp * 1000 < nowMs) return false;
  const h = tokenHashById(db, tid);
  if (!h) return false;
  const want = Buffer.from(fileSig(h, key, exp), "hex");
  const got = Buffer.from(sig, "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

function tokenIdHash(db: SqlDb, tokenId: string) {
  return tokenHashById(db, tokenId);
}

type Media = { body: ReadableStream<Uint8Array> | Uint8Array; contentType: string; contentLength: number | null };

/** 取ってきた音声・録画を置き場に入れ、大きさを返す。大きさが分からなければ読み切ってから入れる */
async function putMedia(files: FileStore, key: string, m: Media): Promise<number> {
  let body: ReadableStream<Uint8Array> | Uint8Array, size: number;
  if (m.body instanceof Uint8Array) {
    body = m.body;
    size = m.body.length;
  } else if (m.contentLength !== null) {
    body = m.body;
    size = m.contentLength;
  } else {
    body = new Uint8Array(await new Response(m.body).arrayBuffer());
    size = body.length;
  }
  await files.put(key, body, size, contentTypeOf(key));
  return size;
}

/** ボットの録画を置き場（bot-<ID>.mp4）に入れ、ファイル名を返す。録画がなければ null。置いてあれば取り直さない */
async function archiveVideo(d: RouterDeps, uid: string, id: string, prefix: string): Promise<string | null> {
  const files = d.files!;
  const name = `bot-${id}.mp4`;
  if ((await files.head(prefix + name)) !== null) return name;
  const v = await d.service.fetchVideo(uid, id);
  if (!v) return null;
  await putMedia(files, prefix + name, v);
  return name;
}

/** 会議中の同期で流せる変化の種類（17.11） */
export const LIVE_KINDS = ["utterance", "extra", "title", "status", "run", "speaking", "gap"];
const LIVE_MAX = 256 * 1024;

/** ブラウザの WebSocket はヘッダーを付けられないので、サブプロトコル（"myrec", <トークン>）でも受ける */
export function wsToken(req: Request): string | null {
  const b = bearer(req);
  if (b) return b;
  const p = (req.headers.get("sec-websocket-protocol") ?? "").split(",").map((x) => x.trim());
  return p[0] === "myrec" && p[1] ? p[1] : null;
}

/** 17.70 置き場を「Drive を選んだ人は Drive、ほかは元の置き場」に振り分ける。deps ごとに 1 つ */
const routed = new WeakMap<RouterDeps, RouterDeps>();
export function withDrive(d: RouterDeps): RouterDeps {
  if (!d.files || d.files instanceof RoutedFileStore) return d;
  let r = routed.get(d);
  if (!r) {
    const g = new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch);
    const drive = new Drive(d.db, g, () => d.service.now(), d.googleFetch ?? fetch);
    r = { ...d, files: new RoutedFileStore(d.files, drive, d.db) };
    routed.set(d, r);
  }
  return r;
}

/** 17.70 録画を Drive に移す作業を 1 つ進める。続きがあれば true（host が alarm・定期処理から呼ぶ） */
export async function driveMoveStep(d: RouterDeps): Promise<boolean> {
  const files = withDrive(d).files;
  return files instanceof RoutedFileStore ? files.moveStep() : false;
}

/** 17.70 移す作業が残っているか（Cloudflare の alarm を起こすか決める） */
export function driveMovePending(db: SqlDb): boolean {
  try {
    return !!db.prepare("SELECT 1 FROM drive_storage WHERE moving = 1 LIMIT 1").get();
  } catch {
    return false;
  }
}

export async function route(req: Request, d0: RouterDeps): Promise<Response> {
  const d = withDrive(d0);
  try {
    return await handle(req, d);
  } catch (e) {
    const sensitive = /^\/v1\/(?:translate|speechmatics)(?:\/|$)/.test(new URL(req.url).pathname);
    const headers: Record<string, string> = sensitive ? { "Cache-Control": "no-store" } : {};
    if (e instanceof HttpError) {
      if (e.status === 401) headers["WWW-Authenticate"] = "Bearer";
      if (e instanceof TranslationLimit) headers["Retry-After"] = String(e.retryAfter);
      return json(e.status, { error: e.code, message: e.message }, headers);
    }
    if (!sensitive) console.error(e);
    return json(500, { error: "internal", message: "サーバー内部のエラー" }, headers);
  }
}

async function handle(req: Request, d: RouterDeps): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = req.method;

  if (path === "/healthz" && method === "GET") return json(200, { ok: true });
  if (path === "/" && method === "GET") {
    return json(200, { ok: true, name: "myrec", message: "myrec のサーバーです。アプリの設定画面に、この URL と端末トークンを入れて使います。" });
  }

  if (path === "/webhooks/recall" && method === "POST") {
    const raw = await readText(req, MAX_BODY);
    if (d.webhookSecretNow) d.webhookSecret = d.webhookSecretNow();
    if (!d.webhookSecret) throw new HttpError(503, "not_configured", "RECALL_WEBHOOK_SECRET が未設定です");
    const hdr = webhookHeadersFromWeb(req.headers);
    const v = verifyWebhook(d.webhookSecret, hdr, raw, d.service.now());
    if (!v.ok) throw new HttpError(401, "bad_signature", v.reason);
    const r = d.service.handleWebhook(hdr.id!, raw);
    d.afterChange?.();
    return json(200, { ok: true, duplicate: r.duplicate });
  }

  // 管理用：端末トークンの発行（Cloudflare ではサーバーの DB に直接触れないため）
  if (path === "/admin/tokens" && method === "POST") {
    const t = bearer(req);
    if (!d.adminSecret || !d.issueToken) throw new HttpError(404, "not_found", "見つかりません");
    if (!t || !constantTimeEqual(t, d.adminSecret)) throw new HttpError(401, "unauthorized", "管理用の秘密が違います");
    const body = (await readJson(req)) as { name?: unknown };
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 100) : "端末";
    // 管理用の秘密で発行したトークンは管理者のもの
    const adminId = ensureAdmin(d.db, d.loginPassword ?? null, new Date(d.service.now()).toISOString());
    const { token } = d.issueToken(name, "device", adminId);
    return json(201, { token, name });
  }

  // ログイン：メールとパスワード（CONTRACTS.md 13章）。メールなしでパスワードだけなら、以前どおり管理者として入る
  if (path === "/v1/login" && method === "POST") {
    if (!d.issueToken) throw new HttpError(404, "not_configured", "ログインは設定されていません");
    const ip = req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for") ?? "local";
    const now = d.service.now();
    const since = new Date(now - LOGIN_WINDOW_MS).toISOString();
    d.db.prepare("DELETE FROM login_failures WHERE at < ?").run(since);
    const body = (await readJson(req)) as { password?: unknown; name?: unknown; email?: unknown };
    const pw = typeof body.password === "string" ? body.password : "";
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const account = email ? email.toLowerCase().slice(0, 200) : "#admin";
    const count = (where: string, ...args: string[]) => Number((d.db.prepare(`SELECT COUNT(*) AS n FROM login_failures WHERE ${where} at >= ?`).get(...args, since) as { n: number }).n);
    if (count("ip = ? AND", ip) >= LOGIN_MAX_PER_IP || count("account = ? AND", account) >= LOGIN_MAX_PER_ACCOUNT || count("") >= LOGIN_MAX_TOTAL) {
      throw new HttpError(429, "too_many_attempts", "失敗が続いたため、しばらくログインできません。15 分ほど待ってからもう一度試してください");
    }
    const nowIso = new Date(now).toISOString();
    // 管理者がまだいなければ作る（以前のデータを渡す）
    const adminId = ensureAdmin(d.db, d.loginPassword ?? null, nowIso, d.adminEmail ?? null);
    const user = email ? checkLogin(d.db, email, pw) : checkLoginById(d.db, adminId, pw);
    if (!user) {
      d.db.prepare("INSERT INTO login_failures (at, ip, account) VALUES (?, ?, ?)").run(nowIso, ip, account);
      throw new HttpError(401, "bad_password", email ? "メールアドレスかパスワードが違います" : "パスワードが違います");
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 100) : "ブラウザ";
    // Mac アプリのログインは端末トークン（OpenAI のキーを受け取れる）、ブラウザは web（受け取れない）
    const client = (body as { client?: unknown }).client === "mac" ? "mac" : "web";
    const { token } = d.issueToken(`${name}（${client === "mac" ? "Mac" : "ブラウザ"}）`, client === "mac" ? "device" : "web", user.id);
    return json(200, { token, user });
  }

  // ---- MCP（14章）：ほかの AI から会議を読む。/mcp（Authorization: Bearer）か /mcp/<MCP 用のトークン> ----
  const mm = /^\/mcp(?:\/([A-Za-z0-9_-]{20,200}))?$/.exec(path);
  if (mm) {
    if (method === "OPTIONS") return mcpPreflight();
    const t = mm[1] ?? bearer(req);
    const tid = t ? findTokenId(d.db, t) : null;
    // URL に入れられるのは MCP 用のトークンだけ（ほかのトークンは URL に出さない）
    if (!tid || (mm[1] && tokenKind(d.db, tid) !== "mcp")) {
      return json(401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "MCP 用の URL かトークンが正しくありません。myrec の設定「AI 連携（MCP）」で発行してください" } }, { "WWW-Authenticate": "Bearer", "Access-Control-Allow-Origin": "*" });
    }
    const nowIso = new Date(d.service.now()).toISOString();
    const u = userOfToken(d.db, tid, d.loginPassword ?? null, nowIso);
    if (!u) return json(401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "このユーザーは使えなくなっています" } }, { "Access-Control-Allow-Origin": "*" });
    d.db.prepare("UPDATE tokens SET last_used_at = ? WHERE id = ?").run(nowIso, tid);
    // 17.38 「書き込みも許す」で発行したトークンなら、書く道具も使える
    const canWrite = Number((d.db.prepare("SELECT can_write FROM tokens WHERE id = ?").get(tid) as { can_write?: number } | undefined)?.can_write ?? 0) === 1;
    const w: WriteCtx | null = canWrite
      ? { db: d.db, userId: u.id, tokenId: tid, nowIso, editDoc: (id, fn) => d.sync.serverEdit(u.id, id, tid, fn), publish: (msg) => d.publish?.(u.id, msg) }
      : null;
    return handleMcp(req, d.db, u.id, getGoogleCreds(d.db) ? new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch) : null, w, new Directory(d.db, u.id, { kind: "ai", tokenId: tid }, nowIso), d.service.now(), d.files);
  }

  // 17.17 Google から戻ってくるところ（ブラウザで開く。トークンなし。state で誰の手続きかを確かめる）
  if (path === "/v1/google/callback" && method === "GET") {
    const g = new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch);
    const err = url.searchParams.get("error");
    if (err) return callbackPage(false, err === "access_denied" ? "許可されませんでした" : `Google が断りました（${err}）`);
    // 17.35 すぐにはつながず、どの myrec のアカウントにつなぐかを見せて確かめる（連携の CSRF を防ぐ）
    const state = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    const owner = g.pendingUser(state);
    if (!owner || !code) return callbackPage(false, "つなぐ手続きの期限が切れました。myrec からもう一度「Google とつなぐ」を押してください");
    const u = getUser(d.db, owner);
    const label = u ? (u.name && u.name !== u.email ? `${u.name}（${u.email}）` : u.email) : "（不明なユーザー）";
    return confirmPage(state, code, label);
  }
  if (path === "/v1/google/confirm" && method === "POST") {
    const g = new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch);
    const form = new URLSearchParams(new TextDecoder().decode((await req.arrayBuffer()).slice(0, 8192)));
    const state = form.get("state") ?? "";
    if (form.get("action") !== "connect") {
      g.cancel(state);
      return callbackPage(false, "つなぎませんでした。");
    }
    try {
      const email = await g.callback(form.get("code") ?? "", state, `${url.origin}/v1/google/callback`);
      d.afterChange?.();
      return callbackPage(true, `${email} をつなぎました。`);
    } catch (e) {
      return callbackPage(false, e instanceof Error ? e.message : String(e));
    }
  }

  // 17.17 公開ページ（Google の OAuth の公開に要る）
  if (path === "/about" && method === "GET") return aboutPage(new URL(req.url).host);
  if (path === "/privacy" && method === "GET") return privacyPage();

  // 議事メモの共有ページ（17.10）：ログインなしで読める
  const sp = /^\/s\/([A-Za-z0-9_-]{1,80})$/.exec(path);
  if (sp && method === "GET") return sharePage(d.db, sp[1]);

  // 17.65 日程調整リンク：ログインなしで空き枠を見て、予約する
  const bp = /^\/b\/([A-Za-z0-9_-]{1,80})$/.exec(path);
  if (bp && method === "HEAD") return new Response(null, { status: bookingExists(d.db, bp[1]) ? 200 : 404, headers: BOOKING_HEADERS });
  if (bp && (method === "GET" || method === "POST")) {
    const g = new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch);
    const ip = ipKey(req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0] ?? "local");
    if (method === "GET") return bookingPage(d.db, g, bp[1], url, ip, d.service.now());
    if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers.get("content-type") ?? "")) throw new HttpError(415, "bad_type", "フォームの送り方が正しくありません");
    // 同じサイトのページから送られたものだけ（Origin か Sec-Fetch-Site で見る。どちらもない古い道具は通す）。
    // 「Origin: null」は、リファラーを送らない設定のページ（前の版のページ）からの送信でも付く。そのときは Sec-Fetch-Site で決める
    const origin = req.headers.get("origin");
    const site = req.headers.get("sec-fetch-site");
    const fromHere = origin === url.origin || origin === `https://${url.host}`;
    const sameOrigin = (origin === null || fromHere || (origin === "null" && site === "same-origin")) && (site === null || site === "same-origin");
    return bookingSubmit(d.db, g, bp[1], new URLSearchParams(await readText(req, 8 * 1024)), ip, d.service.now(), sameOrigin);
  }

  if (!path.startsWith("/v1/")) throw new HttpError(404, "not_found", "見つかりません");

  // 署名つき URL での音声の取り出し（トークンなし）
  if (method === "GET" && path.startsWith("/v1/files/") && url.searchParams.has("sig")) {
    const key = decodeURIComponent(path.slice("/v1/files/".length));
    if (!validFileKey(key) || !verifySigned(d.db, key, url, d.service.now())) throw new HttpError(403, "bad_signature", "URL の期限が切れたか、正しくありません");
    if (!d.files) throw new HttpError(503, "files_not_configured", "サーバーに音声の保存先が設定されていません（Cloudflare では R2）");
    const signer = userOfToken(d.db, url.searchParams.get("tid")!, d.loginPassword ?? null, new Date(d.service.now()).toISOString());
    if (!signer || fileAccess(d.db, signer.id, key) !== "owner") throw new HttpError(404, "not_found", "ファイルがありません");
    return serveFile(req, d.files, key, "private, max-age=3600");
  }

  const token = bearer(req);
  const tokenId = token ? findTokenId(d.db, token) : null;
  if (!tokenId) throw new HttpError(401, "unauthorized", "端末トークンが必要です");
  const user = userOfToken(d.db, tokenId, d.loginPassword ?? null, new Date(d.service.now()).toISOString());
  if (!user) throw new HttpError(401, "unauthorized", "このユーザーは使えなくなっています。管理者に確かめてください");
  const uid = user.id;
  // MCP 用のトークンは /mcp でしか使えない
  if (tokenKind(d.db, tokenId) === "mcp") throw new HttpError(403, "mcp_only", "この URL（トークン）は MCP 専用です");

  if (path === "/v1/speechmatics" || path === "/v1/speechmatics/test" || path === "/v1/speechmatics/token") {
    const headers = { "Cache-Control": "no-store" };
    const forDevice = path === "/v1/speechmatics/token";
    const session = () => d.db.prepare(`SELECT t.kind FROM tokens t JOIN users u ON t.user_id = u.id
      WHERE t.id = ? AND u.id = ? AND t.revoked_at IS NULL AND u.disabled_at IS NULL`).get(tokenId, uid) as { kind: string } | undefined;
    const kind = session()?.kind;
    if (kind !== "device" && (kind !== "web" || forDevice)) {
      throw new HttpError(403, "forbidden", "この操作は許可されていません。");
    }
    if (path === "/v1/speechmatics" && method === "GET") return json(200, d.speechmatics.status(uid), headers);
    if (method !== (path === "/v1/speechmatics" ? "PUT" : "POST")) throw new HttpError(405, "method_not_allowed", "操作が正しくありません。");
    const body = await readJson(req, 4096);
    if (session()?.kind !== kind) throw new HttpError(401, "unauthorized", "もう一度ログインしてください。");
    if (method === "PUT") return json(200, d.speechmatics.save(uid, body), headers);
    return json(200, await d.speechmatics.request(uid, tokenId, body, forDevice), headers);
  }

  // 翻訳は有効な device（Mac）と web（iPhone・ブラウザ）のトークンだけ。会議データも同期用の経路も使わない。
  if ((path === "/v1/translate/status" && method === "GET") || (path === "/v1/translate" && method === "POST")) {
    if (!d.db.prepare("SELECT 1 FROM tokens WHERE id = ? AND kind IN ('device', 'web') AND revoked_at IS NULL").get(tokenId)) {
      throw new HttpError(403, "forbidden", "同時翻訳を使うには、アプリからログインしてください");
    }
    const headers = { "Cache-Control": "no-store" };
    if (method === "GET") return json(200, await d.translator.status(getAnthropicKey(d.db)), headers);
    const input = await readTranslation(req);
    // 本文を待っている間に設定が変わっても、古いキーを使わない。
    const key = getAnthropicKey(d.db);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "ClaudeのAPIキーが設定されていません");
    return json(200, await d.translator.translate(uid, key, input), headers);
  }

  // ---- MCP 用のトークン（14章）----
  if (path === "/v1/mcp-tokens") {
    if (method === "GET") {
      const rows = d.db.prepare("SELECT id, name, created_at, last_used_at, can_write FROM tokens WHERE user_id = ? AND kind = 'mcp' AND revoked_at IS NULL ORDER BY created_at DESC").all(uid) as { id: string; name: string; created_at: string; last_used_at: string | null; can_write: number }[];
      return json(200, { tokens: rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at, write: Number(r.can_write) === 1 })) });
    }
    if (method === "POST") {
      if (!d.issueToken) throw new HttpError(404, "not_configured", "発行できません");
      const body = (await readJson(req)) as { name?: unknown; write?: unknown };
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 100) : "AI 連携";
      const n = Number((d.db.prepare("SELECT COUNT(*) AS n FROM tokens WHERE user_id = ? AND kind = 'mcp' AND revoked_at IS NULL").get(uid) as { n: number }).n);
      if (n >= 20) throw new HttpError(400, "too_many", "MCP 用の URL は 20 個までです。使わないものを止めてください");
      const { id, token } = d.issueToken(name, "mcp", uid);
      const write = body.write === true;
      if (write) d.db.prepare("UPDATE tokens SET can_write = 1 WHERE id = ?").run(id);
      return json(201, { id, name, token, url: `${url.origin}/mcp/${token}`, write });
    }
  }
  // 17.38 ほかの AI が書いたことの記録
  if (path === "/v1/mcp-writes" && method === "GET") return json(200, { writes: listWrites(d.db, uid) });
  const mt = /^\/v1\/mcp-tokens\/([^/]+)$/.exec(path);
  if (mt && method === "DELETE") {
    const r = d.db.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND kind = 'mcp' AND revoked_at IS NULL").run(new Date(d.service.now()).toISOString(), decodeURIComponent(mt[1]), uid) as { changes?: number | bigint };
    if (!Number(r.changes ?? 0)) throw new HttpError(404, "not_found", "見つかりません");
    return json(200, { ok: true });
  }
  const needAdmin = () => {
    if (user.role !== "admin") throw new HttpError(403, "admin_only", "管理者だけができる操作です");
  };

  // ---- ユーザー（CONTRACTS.md 13章）----
  if (path === "/v1/me" && method === "GET") return json(200, { user });
  if (path === "/v1/me/password" && method === "POST") {
    const body = (await readJson(req)) as { current?: unknown; next?: unknown };
    changeOwnPassword(d.db, user, body.current, body.next);
    return json(200, { ok: true });
  }
  if (path === "/v1/users") {
    needAdmin();
    if (method === "GET") return json(200, { users: listUsers(d.db) });
    if (method === "POST") return json(201, { user: createUser(d.db, (await readJson(req)) as Record<string, unknown>, new Date(d.service.now()).toISOString()) });
  }
  const um = /^\/v1\/users\/([^/]+)$/.exec(path);
  if (um && method === "PATCH") {
    needAdmin();
    const body = (await readJson(req)) as Record<string, unknown>;
    return json(200, { user: updateUser(d.db, user, decodeURIComponent(um[1]), body, new Date(d.service.now()).toISOString()) });
  }

  if (path === "/v1/config" && d.config) {
    if (method === "GET") return json(200, { ...d.config.view(url.origin), canEdit: user.role === "admin" });
    if (method === "PUT") {
      needAdmin();
      const body = (await readJson(req)) as Record<string, unknown>;
      const input: ConfigInput = {};
      for (const k of ["openaiApiKey", "anthropicApiKey", "recallApiKey", "recallWebhookSecret", "googleClientId", "googleClientSecret"] as const) {
        if (k in body) {
          const v = body[k];
          if (v !== null && typeof v !== "string") throw new HttpError(400, "bad_request", `${k} は文字列です`);
          input[k] = v as string | null;
        }
      }
      if ("recallRegion" in body) input.recallRegion = String(body.recallRegion);
      const err = await d.config.save(input);
      if (err) throw new HttpError(400, "bad_request", err);
      if (input.anthropicApiKey !== undefined) d.translator.resetModelCheck();
      return json(200, { ...d.config.view(url.origin), canEdit: true });
    }
  }
  if (path === "/v1/config/test" && method === "POST" && d.config) return json(200, await d.config.test());
  if (path === "/v1/config/test-openai" && method === "POST") {
    const k = getOpenaiKey(d.db);
    return json(200, k ? await testOpenaiKey(k) : { ok: false, message: "OpenAI の API キーが入っていません" });
  }
  // ブラウザ版の文字起こし：本文は 16kHz モノラルの WAV（1 区間、最大 2MB）。?language=ja
  if (path === "/v1/transcribe" && method === "POST") {
    const key = getOpenaiKey(d.db) ?? (d.transcribe ? "mock" : null);
    if (!key) throw new HttpError(503, "openai_not_configured", "OpenAI の API キーが設定されていません。設定画面の「OpenAI」で入れてください");
    const len = Number(req.headers.get("content-length") ?? "0");
    if (len > TRANSCRIBE_MAX) throw new HttpError(413, "too_large", "区間が長すぎます");
    const wav = new Uint8Array(await req.arrayBuffer());
    if (!isWavHeader(wav) || wav.length > TRANSCRIBE_MAX) throw new HttpError(400, "bad_request", "WAV ではありません");
    const rawLang = url.searchParams.get("language");
    const lang = rawLang ?? "ja";
    if (rawLang !== null && !/^[a-z]{2}(-[A-Z]{2})?$/.test(lang)) throw new HttpError(400, "bad_request", "language が正しくありません");
    // 単語登録（固有名詞）を、認識のヒントとして渡す
    const r = await (d.transcribe ?? transcribeWithOpenai)(key, wav, lang, undefined, vocabularyPrompt(getVocabulary(d.db, uid).terms.map(termWord)));
    if (r.ok) return json(200, { text: r.text, engine: "openai" });
    return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message, retryAfter: r.retryAfter });
  }

  // ---- 要約（15章）：字幕を Claude（Anthropic）に送り、決まったこと・課題・次にやることを作る ----
  if (path === "/v1/config/test-anthropic" && method === "POST") {
    const k = getAnthropicKey(d.db);
    if (!k) return json(200, { ok: false, message: "Claude の API キーが設定されていません" });
    return json(200, await testAnthropicKey(k));
  }
  if (path === "/v1/summarize" && method === "POST") {
    const key = getAnthropicKey(d.db) ?? (d.summarize ? "mock" : null);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "Claude の API キーが設定されていません。ブラウザ版の設定画面の「Claude」で入れてください");
    const body = await readJson(req, MAX_SYNC_BODY);
    const input = parseSummaryInput(body);
    input.vocabulary = getVocabulary(d.db, uid).terms;
    input.attachments = (await attachmentBlocks(d.files, uid, (body as { prepFiles?: unknown }).prepFiles)).blocks;
    const r = await (d.summarize ?? summarizeWithClaude)(key, input, new Date(d.service.now()).toISOString());
    if (r.ok) {
      const summary = { ...r.summary, todos: withKeptTodos(parseKeptTodos(body), r.summary.todos, (t) => t) };
      return json(200, { summary, text: summaryText(summary) });
    }
    return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
  }

  // ---- 会議名（17.5）：字幕・参加者から「会社名 名前様｜テーマ」の短い名前を Claude に付けてもらう ----
  // ---- 17.17 Google カレンダーと直接つなぐ ----
  if (path.startsWith("/v1/google/")) {
    const g = new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch);
    if (path === "/v1/google/connect" && method === "POST") {
      const body = (await readJson(req)) as { loginHint?: unknown; purpose?: unknown };
      return json(200, { url: g.connectUrl(uid, `${url.origin}/v1/google/callback`, typeof body.loginHint === "string" ? body.loginHint.slice(0, 200) : undefined, body.purpose === "drive" ? "drive" : undefined) });
    }
    if (path === "/v1/google/accounts" && method === "GET") return json(200, { accounts: g.accounts(uid), configured: !!getGoogleCreds(d.db) });
    const ga = /^\/v1\/google\/accounts\/([A-Za-z0-9_-]{1,40})$/.exec(path);
    if (ga && method === "DELETE") {
      if (d.files instanceof RoutedFileStore && d.files.drive.usesAccount(uid, ga[1])) {
        throw new HttpError(409, "drive_in_use", "このアカウントの Google ドライブに録画を保存しています。外す前に、設定の「録画の保存先」で保存先を替えてください");
      }
      await g.disconnect(uid, ga[1]);
      return json(200, { ok: true });
    }
    if (path === "/v1/google/calendars" && method === "GET") return json(200, await g.calendars(uid));
    if (path === "/v1/google/events" && method === "GET") {
      const ids = url.searchParams.getAll("calendar");
      return json(200, await g.events(uid, url.searchParams.get("start") ?? "", url.searchParams.get("end") ?? "", ids.length ? ids : undefined));
    }
    if (path === "/v1/google/events" && method === "POST") {
      const body = (await readJson(req)) as { event?: Record<string, unknown>; sendUpdates?: unknown; scope?: unknown };
      if (!body.event || typeof body.event !== "object") throw new HttpError(400, "bad_request", "event が必要です");
      const ev = await g.save(uid, body.event as never, typeof body.sendUpdates === "string" ? body.sendUpdates : "none", typeof body.scope === "string" ? body.scope : "this");
      return json(200, { event: ev });
    }
    if (path === "/v1/google/events" && method === "DELETE") {
      await g.remove(uid, url.searchParams.get("id") ?? "", url.searchParams.get("sendUpdates") ?? "none", url.searchParams.get("scope") ?? "this");
      return json(200, { ok: true });
    }
    if (path === "/v1/google/rsvp" && method === "POST") {
      const body = (await readJson(req)) as { id?: unknown; response?: unknown };
      return json(200, { event: await g.rsvp(uid, String(body.id ?? ""), String(body.response ?? "")) });
    }
    throw new HttpError(404, "not_found", "見つかりません");
  }

  // 17.14：字幕の聞き間違いを、単語登録の言葉に直す（どこを直すかを返すだけ。直すのは端末）
  if (path === "/v1/term-fix" && method === "POST") {
    const key = getAnthropicKey(d.db) ?? (d.termFix ? "mock" : null);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "Claude の API キーが設定されていません。ブラウザ版の設定画面の「Claude」で入れてください");
    const input = parseTermFixInput(await readJson(req, MAX_SYNC_BODY));
    input.terms = [...new Set([...getVocabulary(d.db, uid).terms, ...input.terms].map(termWord).filter(Boolean))];
    const r = await (d.termFix ?? termFixWithClaude)(key, input);
    if (r.ok) return json(200, { fixes: r.fixes, model: r.model });
    return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
  }

  if (path === "/v1/title" && method === "POST") {
    const key = getAnthropicKey(d.db) ?? (d.title ? "mock" : null);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "Claude の API キーが設定されていません。ブラウザ版の設定画面の「Claude」で入れてください");
    const input = parseTitleInput(await readJson(req, MAX_SYNC_BODY));
    input.vocabulary = getVocabulary(d.db, uid).terms;
    try {
      const rows = d.db
        .prepare("SELECT json_extract(data, '$.meeting.title') AS title, json_extract(data, '$.participants') AS participants, json_extract(data, '$.organizer') AS organizer, json_extract(data, '$.titleSource') AS titleSource FROM sync_docs WHERE user_id = ? AND deleted = 0 AND data IS NOT NULL ORDER BY updated_at DESC LIMIT 400")
        .all(uid) as unknown as PastMeetingRow[];
      input.pastTitles = pastTitlesFor(input, rows);
    } catch {
      input.pastTitles = [];
    }
    const r = await (d.title ?? titleWithClaude)(key, input);
    if (r.ok) return json(200, { title: r.title, model: r.model });
    return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
  }

  // ---- 会議中の同期（17.11）：変化（字幕・メモ・論点など）を、同じユーザーのほかの端末にすぐ流す ----
  const lv = /^\/v1\/live\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  // 17.105 つながりが切れていた・開くのが遅れた端末が、届かなかった字幕を取り直す（隠した字幕は本文がないので返さない）
  if (lv && method === "GET") {
    const utterances = liveRows(d.db, uid, lv[1], d.service.now()).filter((u) => !u.hiddenReason).map((u) => ({
      id: u.id, meetingId: lv[1], speaker: u.speaker === "mic" ? "me" : u.speaker, speakerName: u.speakerName ?? null,
      startMs: u.startMs, endMs: u.endMs, text: u.text, engine: u.engine ?? "", finalizedAt: u.finalizedAt ?? u.receivedAt,
      revision: u.revision, hidden: false,
    }));
    return json(200, { utterances });
  }
  if (lv && method === "POST") {
    const len = Number(req.headers.get("content-length") ?? "0");
    if (len > LIVE_MAX) throw new HttpError(413, "too_large", "大きすぎます");
    const body = (await readJson(req, LIVE_MAX)) as { kind?: unknown; data?: unknown; device?: unknown };
    const kind = typeof body.kind === "string" ? body.kind : "";
    if (!LIVE_KINDS.includes(kind)) throw new HttpError(400, "bad_request", "kind が正しくありません");
    const device = typeof body.device === "string" ? body.device.slice(0, 64) : "";
    // 書き込み元は認証済みの会議クライアントのみ。MCP のキーはこの経路に入れない。
    cacheLive(d.db, uid, lv[1], kind, body.data, d.service.now());
    d.publish?.(uid, { type: "live", meetingId: lv[1], kind, data: body.data ?? null, device, at: new Date(d.service.now()).toISOString() });
    return json(200, { ok: true });
  }

  // ---- 17.65 日程調整リンク（1 人 1 つ） ----
  if (path === "/v1/booking") {
    const view = () => {
      const b = bookingOf(d.db, uid);
      return json(200, { link: b ? { url: `${url.origin}/b/${b.token}`, ...b.settings } : null });
    };
    if (method === "GET") {
      // リンクが今使えないなら、その理由（画面に出す）
      const g = new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch);
      const problem = bookingOf(d.db, uid) ? await bookingProblem(d.db, g, uid, d.service.now()).catch(() => null) : null;
      const r = view();
      return json(200, { ...(await r.json()), problem });
    }
    if (method === "POST") {
      const s = parseSettings(await readJson(req));
      const g = new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch);
      const { calendars } = await g.calendars(uid);
      if (!calendars.some((c) => c.id === s.calendarId && c.writable)) throw new HttpError(400, "bad_calendar", "予定を入れるカレンダーは、自分が書ける Google のカレンダーから選んでください");
      saveBooking(d.db, uid, s, new Date(d.service.now()).toISOString());
      return view();
    }
    if (method === "DELETE") {
      revokeBooking(d.db, uid);
      return view();
    }
  }

  // ---- 議事メモの共有リンク（17.10） ----
  const sh = /^\/v1\/shares\/([A-Za-z0-9_-]{1,64})$/.exec(path);
  if (sh) {
    const mid = sh[1];
    const owns = d.db.prepare("SELECT 1 FROM sync_docs WHERE id = ? AND user_id = ? AND deleted = 0").get(mid, uid);
    const link = (t: string | null) => (t ? `${url.origin}/s/${t}` : null);
    if (method === "GET") return json(200, { url: link(shareOf(d.db, uid, mid)) });
    if (method === "POST") {
      if (!owns) throw new HttpError(404, "not_synced", "この会議はまだクラウドにありません。同期してからもう一度試してください");
      return json(200, { url: link(createShare(d.db, uid, mid, new Date(d.service.now()).toISOString())) });
    }
    if (method === "DELETE") {
      revokeShare(d.db, uid, mid);
      return json(200, { url: null });
    }
  }

  // ---- 論点整理モード（17.7）：会議中の論点の更新と、終えたときの議事メモ ----
  if ((path === "/v1/issues" || path === "/v1/minutes") && method === "POST") {
    const fn = path === "/v1/issues" ? d.issues : d.minutes;
    const key = getAnthropicKey(d.db) ?? (fn ? "mock" : null);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "Claude の API キーが設定されていません。ブラウザ版の設定画面の「Claude」で入れてください");
    const body = await readJson(req, MAX_SYNC_BODY);
    const input = parseIssuesInput(body);
    input.vocabulary = getVocabulary(d.db, uid).terms;
    input.attachments = (await attachmentBlocks(d.files, uid, (body as { prepFiles?: unknown }).prepFiles)).blocks;
    if (path === "/v1/issues") {
      const r = await (d.issues ?? issuesWithClaude)(key, input);
      if (r.ok) return json(200, { ...r.state, model: r.model });
      return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
    }
    const r = await (d.minutes ?? minutesWithClaude)(key, input);
    if (r.ok) {
      const minutes = { ...r.minutes, todos: withKeptTodos(parseKeptTodos(body), r.minutes.todos, ({ ms: _, ...t }) => ({ ...t, owner: t.owner ?? "", due: t.due ?? "" })) };
      return json(200, { minutes, text: minutesTextUnder(r.text, minutes), model: r.model });
    }
    return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
  }

  // ---- 17.50 カンペモード・ブレストモード：会議中の短いコメント ----
  if (path === "/v1/assist" && method === "POST") {
    const key = getAnthropicKey(d.db) ?? (d.assist ? "mock" : null);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "Claude の API キーが設定されていません。ブラウザ版の設定画面の「Claude」で入れてください");
    const body = await readJson(req, MAX_SYNC_BODY);
    const input = parseAssistInput(body);
    input.vocabulary = getVocabulary(d.db, uid).terms;
    input.attachments = (await attachmentBlocks(d.files, uid, (body as { prepFiles?: unknown }).prepFiles)).blocks;
    const r = await (d.assist ?? assistWithClaude)(key, input);
    if (r.ok) return json(200, { comments: r.comments, model: r.model });
    return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
  }

  // ---- 会議について Claude に質問する（17.6） ----
  if (path === "/v1/ask" && method === "POST") {
    const key = getAnthropicKey(d.db) ?? (d.ask ? "mock" : null);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "Claude の API キーが設定されていません。ブラウザ版の設定画面の「Claude」で入れてください");
    const body = await readJson(req, MAX_SYNC_BODY);
    const input = parseAskInput(body);
    input.vocabulary = getVocabulary(d.db, uid).terms;
    input.attachments = (await attachmentBlocks(d.files, uid, (body as { prepFiles?: unknown }).prepFiles)).blocks;
    const r = await (d.ask ?? askWithClaude)(key, input);
    if (r.ok) return json(200, { answer: r.answer, model: r.model });
    return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
  }

  // ---- すべての会議について Claude に質問する（17.12） ----
  if (path === "/v1/ask-all" && method === "POST") {
    const key = getAnthropicKey(d.db) ?? (d.askAll ? "mock" : null);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "Claude の API キーが設定されていません。ブラウザ版の設定画面の「Claude」で入れてください");
    const input = parseAskAllInput(await readJson(req));
    const index = loadIndex(d.db, uid);
    const today = new Date(d.service.now() + input.tzOffsetMin * 60_000).toISOString().slice(0, 10);
    const r = await (d.askAll ?? askAllWithClaude)(key, input, index, (picked) => loadDetails(d.db, uid, picked), today);
    if (r.ok) return json(200, { answer: r.answer, sources: r.sources, meetings: index.length, model: r.model });
    return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
  }

  // ---- 単語登録（15章）：ユーザーごとの固有名詞。認識のヒントと要約に使う ----
  // 単語登録の候補：このユーザーの同期した会議（新しい 40 件）から、Claude に固有名詞を挙げてもらう
  if (path === "/v1/vocabulary/suggest" && method === "POST") {
    const key = getAnthropicKey(d.db) ?? (d.suggestVocabulary ? "mock" : null);
    if (!key) throw new HttpError(503, "anthropic_not_configured", "Claude の API キーが設定されていません。ブラウザ版の設定画面の「Claude」で入れてください");
    // apply: true なら、候補をそのまま登録する（アカウントで1回だけの自動登録。画面を開いたときにアプリが呼ぶ）
    const apply = ((await readJson(req).catch(() => ({}))) as { apply?: unknown }).apply === true;
    const nowIso = new Date(d.service.now()).toISOString();
    if (apply && getVocabulary(d.db, uid).seededAt) return json(200, { terms: [], added: [], meetings: 0, skipped: "already_seeded", vocabulary: getVocabulary(d.db, uid) });
    const rows = d.db.prepare("SELECT data FROM sync_docs WHERE user_id = ? AND deleted = 0 AND data IS NOT NULL ORDER BY updated_at DESC LIMIT 40").all(uid) as { data: string }[];
    const meetings = vocabMaterial(rows.map((r) => { try { return JSON.parse(r.data); } catch { return null; } }).filter(Boolean));
    const chars = meetings.reduce((n, m) => n + m.lines.reduce((k, l) => k + l.length, 0), 0);
    if (!meetings.length || (apply && chars < 2000)) throw new HttpError(400, "no_meetings", "候補を作れる会議がまだありません（同期をオンにした会議から作ります）");
    // 同時に2つの端末から呼ばれても1回で済むよう、先に印を付ける（失敗したら外す）
    if (apply) setVocabularySeeded(d.db, uid, nowIso);
    const r = await (d.suggestVocabulary ?? suggestVocabularyWithClaude)(key, meetings, getVocabulary(d.db, uid).terms);
    if (!r.ok) {
      if (apply) setVocabularySeeded(d.db, uid, null);
      return json(r.retryable ? 503 : 502, { error: r.retryable ? "retryable" : "fatal", message: r.message });
    }
    if (!apply) return json(200, { terms: r.terms, meetings: meetings.length, model: r.model });
    const cur = getVocabulary(d.db, uid).terms;
    const added = r.terms.map((t) => t.term).filter((t) => !cur.includes(t)).slice(0, Math.max(0, VOCAB_MAX_TERMS - cur.length));
    const vocabulary = added.length ? putVocabulary(d.db, uid, cleanTerms([...cur, ...added]), nowIso) : getVocabulary(d.db, uid);
    return json(200, { terms: r.terms, added, meetings: meetings.length, model: r.model, vocabulary });
  }

  if (path === "/v1/vocabulary") {
    if (method === "GET") return json(200, getVocabulary(d.db, uid));
    if (method === "PUT") {
      const body = (await readJson(req)) as { terms?: unknown };
      return json(200, putVocabulary(d.db, uid, cleanTerms(body.terms), new Date(d.service.now()).toISOString()));
    }
  }

  // 17.35 OpenAI のキーが入っているか（キーそのものは返さない）。Mac 0.1.42 からは /v1/transcribe の中継で文字にする
  if (path === "/v1/config/openai" && method === "GET") {
    return json(200, { configured: !!getOpenaiKey(d.db) }, { "Cache-Control": "no-store" });
  }
  // 古い Mac（0.1.41 まで）がキーを受け取る窓口。17.35 から管理者の端末だけ（メンバーは 0.1.42 に上がれば中継を使う）
  if (path === "/v1/config/openai-key" && method === "GET") {
    if (tokenKind(d.db, tokenId) === "web") throw new HttpError(403, "forbidden", "ブラウザからはキーを取り出せません");
    if (user.role !== "admin" && !d.openaiKeyToMembers) throw new HttpError(403, "admin_only", "キーは端末に渡さなくなりました。myrec を最新版にしてください");
    return json(200, { key: getOpenaiKey(d.db) }, { "Cache-Control": "no-store" });
  }

  if (path === "/v1/logout" && method === "POST") {
    revokeToken(d.db, tokenId, new Date(d.service.now()).toISOString());
    return json(200, { ok: true });
  }

  if (path === "/v1/usage" && method === "GET") {
    return json(200, d.service.usage());
  }

  if (path === "/v1/bots" && method === "POST") {
    if (d.botsDisabledReason) throw new HttpError(503, "bots_not_configured", d.botsDisabledReason);
    const { bot, created } = await d.service.createBot({ tokenId, userId: uid }, await readJson(req));
    d.afterChange?.();
    return json(created ? 201 : 200, bot);
  }

  const m = /^\/v1\/bots\/([^/]+)(?:\/(leave|audio|ack-download|archive|archive-video))?$/.exec(path);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const action = m[2];
    if (!action && method === "GET") return json(200, d.service.get(uid, id));
    if (action === "leave" && method === "POST") {
      const r = await d.service.leave(uid, id);
      d.afterChange?.();
      return json(200, r);
    }
    if (action === "ack-download" && method === "POST") return json(200, await d.service.ackDownload(uid, id));
    if (action === "archive" && method === "POST") {
      // ブラウザ版：ボットの録音（と録画）をサーバーの置き場（R2）に移し、Recall 側を消す。
      // 録画をまだ作っている途中なら 409 video_not_ready（音声は置いたので、次に呼ばれたときは録画だけ取る）
      if (!d.files) throw new HttpError(503, "files_not_configured", "サーバーに音声の保存先（R2）がないため、録音を保存できません");
      const files = d.files;
      const bot = d.service.get(uid, id);
      const prefix = `meetings/${bot.meetingId}/`;
      if (!validFileKey(`${prefix}bot-${id}.wav`)) throw new HttpError(400, "bad_request", "会議 ID が正しくありません");
      let name: string | null = null;
      let size = 0;
      for (const ext of ["mp3", "wav", "m4a"]) {
        const n = await files.head(`${prefix}bot-${id}.${ext}`);
        if (n !== null) { name = `bot-${id}.${ext}`; size = n; break; }
      }
      if (!name) {
        const audio = await d.service.fetchAudio(uid, id);
        const ext = audio.contentType.includes("wav") ? "wav" : audio.contentType.includes("mpeg") ? "mp3" : "m4a";
        name = `bot-${id}.${ext}`;
        size = await putMedia(files, prefix + name, audio);
      }
      const video = await archiveVideo(d, uid, id, prefix);
      await d.service.ackDownload(uid, id);
      return json(200, { file: name, key: prefix + name, size, video });
    }
    if (action === "archive-video" && method === "POST") {
      // Mac アプリ：音声は自分で取る。録画だけ置き場に移す（このあと ack-download で Recall 側を消す）
      if (!d.files) return json(200, { video: null });
      const bot = d.service.get(uid, id);
      const prefix = `meetings/${bot.meetingId}/`;
      if (!validFileKey(`${prefix}bot-${id}.mp4`)) throw new HttpError(400, "bad_request", "会議 ID が正しくありません");
      return json(200, { video: await archiveVideo(d, uid, id, prefix) });
    }
    if (action === "audio" && method === "GET") {
      const audio = await d.service.fetchAudio(uid, id);
      const ext = audio.contentType.includes("wav") ? "wav" : audio.contentType.includes("mp4") || audio.contentType.includes("m4a") ? "m4a" : "mp3";
      const headers: Record<string, string> = {
        "Content-Type": audio.contentType,
        "Content-Disposition": `attachment; filename="bot-${id}.${ext}"`,
        "Cache-Control": "no-store",
      };
      if (audio.contentLength !== null) headers["Content-Length"] = String(audio.contentLength);
      return new Response(audio.body as BodyInit, { status: 200, headers });
    }
    throw new HttpError(405, "method_not_allowed", "使えないメソッドです");
  }

  // ---- 17.69 会社・人のマスタと、会議とのひもづけ ----
  if (path.startsWith("/v1/dir/")) {
    const dir = new Directory(d.db, uid, { kind: "user", tokenId }, new Date(d.service.now()).toISOString());
    return json(200, await handleDirHttp(dir, method, path, url.searchParams, () => readJson(req)));
  }

  // ---- 同期（CONTRACTS.md 7章）----
  if (path === "/v1/sync/stats" && method === "GET") return json(200, { ...d.sync.stats(uid), files: d.files !== null });
  if (path === "/v1/sync/pull" && method === "GET") {
    const since = Number(url.searchParams.get("since") ?? "0");
    const limit = Number(url.searchParams.get("limit") ?? "100");
    if (!Number.isInteger(since) || since < 0) throw new HttpError(400, "bad_request", "since が正しくありません");
    return json(200, d.sync.pull(uid, since, limit));
  }
  if (path === "/v1/sync/push" && method === "POST") {
    const docs = SyncStore.parsePush(await readJson(req, MAX_SYNC_BODY));
    const { results, deletedIds } = d.sync.push(tokenId, uid, docs);
    // 17.69 置いた会議の参加者を、メールアドレスで人マスタにつなぐ（消した会議はひもづけも消す）
    const dir = new Directory(d.db, uid, { kind: "user", tokenId }, new Date(d.service.now()).toISOString());
    for (const r of results) {
      if (!r.ok) continue;
      const doc = docs.find((x) => x.id === r.id);
      if (!doc) continue;
      try {
        if (doc.deleted) dir.forgetMeeting(doc.id);
        else dir.indexDoc(doc.id, doc.data);
      } catch {
        /* ひもづけの失敗で同期は止めない（次に読むときに入れ直す） */
      }
    }
    if (d.files) for (const id of deletedIds) await d.files.deletePrefix(meetingPrefix(id));
    // 17.70 文書より先に届いて元の置き場に入った録音を、ときどき Drive に移す
    if (d.files instanceof RoutedFileStore && d.files.drive.nudge(uid)) d.afterChange?.();
    return json(200, { results });
  }

  // 17.37 資料を開く：自分の置き場の資料の、期限つき URL
  const pf = /^\/v1\/prep-files\/([A-Za-z0-9_-]{8,40})\/url$/.exec(path);
  if (pf && method === "POST") {
    const key = `preps/${uid}/${pf[1]}`;
    if (!d.files || (await d.files.head(key)) === null) throw new HttpError(404, "not_found", "資料がありません");
    const h = tokenIdHash(d.db, tokenId)!;
    const exp = Math.floor(d.service.now() / 1000) + SIGNED_URL_SEC;
    const q = new URLSearchParams({ tid: tokenId, exp: String(exp), sig: fileSig(h, key, exp) });
    return json(200, { url: `/v1/files/${key}?${q}`, expiresAt: new Date(exp * 1000).toISOString() }, { "Cache-Control": "no-store" });
  }

  // ---- 17.41 ユーザーごとの設定（ボットの名前。全端末で同じ） ----
  if (path === "/v1/prefs" && method === "GET") return json(200, getPrefs(d.db, uid));
  if (path === "/v1/prefs" && method === "PUT") return json(200, putPrefs(d.db, uid, await readJson(req), new Date(d.service.now()).toISOString()));

  // ---- 17.37 予定の議題・前提と資料（全端末で同じ） ----
  if (path === "/v1/event-prep" || path.startsWith("/v1/event-prep/")) {
    const keys = url.searchParams.getAll("key").filter(validPrepKey).slice(0, 4);
    if (!keys.length) throw new HttpError(400, "bad_request", "予定の鍵（key）が必要です");
    const nowIso = new Date(d.service.now()).toISOString();
    if (path === "/v1/event-prep" && method === "GET") return json(200, findPrep(d.db, uid, keys));
    if (path === "/v1/event-prep" && method === "PUT") return json(200, putPrepText(d.db, uid, keys[0], await readJson(req), nowIso));
    if (path === "/v1/event-prep/files" && method === "POST") {
      if (!d.files) throw new HttpError(503, "files_not_configured", "サーバーにファイルの保存先が設定されていません");
      const name = url.searchParams.get("name") ?? "";
      // 従来の資料は省略時にオン。本文画像は初回の保存からオフにできる。
      const flags = url.searchParams.getAll("ai");
      if (flags.length > 1 || flags.some(v => v !== "true" && v !== "false")) throw new HttpError(400, "bad_request", "ai は true か false で指定してください");
      const bytes = await readBytes(req, PREP_MAX_FILE_BYTES);
      const r = await addPrepFile(d.db, d.files, uid, keys[0], name, bytes, nowIso, flags[0] !== "false");
      d.afterChange?.();
      return json(201, r);
    }
    const fm = /^\/v1\/event-prep\/files\/([A-Za-z0-9_-]{8,40})$/.exec(path);
    if (fm && method === "PATCH") {
      const b = (await readJson(req)) as { ai?: unknown };
      return json(200, setPrepFileAi(d.db, uid, keys[0], fm[1], b.ai !== false, nowIso));
    }
    if (fm && method === "DELETE") return json(200, await removePrepFile(d.db, d.files, uid, keys[0], fm[1], nowIso));
    throw new HttpError(404, "not_found", "見つかりません");
  }

  // ---- 17.70 録画の保存先（Google ドライブのフォルダ） ----
  if (path === "/v1/storage" || path.startsWith("/v1/storage/")) {
    if (!(d.files instanceof RoutedFileStore)) throw new HttpError(503, "files_not_configured", "サーバーにファイルの保存先が設定されていません");
    const files = d.files;
    const g = new Google(d.db, () => getGoogleCreds(d.db), () => d.service.now(), d.googleFetch ?? fetch);
    if (path === "/v1/storage" && method === "GET") {
      return json(200, { ...(await files.status(uid)), accounts: getGoogleCreds(d.db) ? g.driveAccounts(uid) : [], googleConfigured: !!getGoogleCreds(d.db) });
    }
    if (path === "/v1/storage/connect" && method === "POST") {
      const body = (await readJson(req)) as { loginHint?: unknown };
      return json(200, { url: g.connectUrl(uid, `${url.origin}/v1/google/callback`, typeof body.loginHint === "string" ? body.loginHint.slice(0, 200) : undefined, "drive") });
    }
    if (path === "/v1/storage/folders" && method === "GET") {
      const acc = url.searchParams.get("account") ?? "";
      return json(200, await files.drive.folders(uid, acc, url.searchParams.get("parent") || undefined));
    }
    if (path === "/v1/storage/drive" && method === "PUT") {
      const body = (await readJson(req)) as { accountId?: unknown; folder?: unknown };
      if (typeof body.accountId !== "string" || typeof body.folder !== "string") throw new HttpError(400, "bad_request", "accountId と folder が必要です");
      await files.drive.setFolder(uid, body.accountId, body.folder);
      d.afterChange?.();
      return json(200, await files.status(uid));
    }
    if (path === "/v1/storage/drive" && method === "DELETE") {
      files.drive.clear(uid);
      return json(200, await files.status(uid));
    }
    if (path === "/v1/storage/move" && method === "POST") {
      const body = (await readJson(req)) as { on?: unknown };
      if (!files.drive.config(uid)) throw new HttpError(400, "no_drive", "先に保存先の Google ドライブのフォルダを選んでください");
      files.drive.setMoving(uid, body.on !== false);
      d.afterChange?.();
      return json(200, await files.status(uid));
    }
    throw new HttpError(404, "not_found", "見つかりません");
  }

  if (path === "/v1/files-sign" && method === "POST") {
    const body = (await readJson(req)) as { key?: unknown };
    const key = typeof body.key === "string" ? body.key : "";
    if (!validFileKey(key)) throw new HttpError(400, "bad_request", "ファイル名が正しくありません");
    if (fileAccess(d.db, uid, key) !== "owner") throw new HttpError(404, "not_found", "ファイルがありません");
    const h = tokenIdHash(d.db, tokenId)!;
    const exp = Math.floor(d.service.now() / 1000) + SIGNED_URL_SEC;
    const q = new URLSearchParams({ tid: tokenId, exp: String(exp), sig: fileSig(h, key, exp) });
    return json(200, { url: `/v1/files/${key}?${q}`, expiresAt: new Date(exp * 1000).toISOString() });
  }

  if (path.startsWith("/v1/files/")) {
    const key = decodeURIComponent(path.slice("/v1/files/".length));
    if (!validFileKey(key)) throw new HttpError(400, "bad_request", "ファイル名が正しくありません");
    if (!d.files) throw new HttpError(503, "files_not_configured", "サーバーに音声の保存先が設定されていません（Cloudflare では R2）");
    const access = fileAccess(d.db, uid, key);
    // ほかのユーザーの会議の音声は、あるかどうかも教えない
    if (access === "other") throw new HttpError(404, "not_found", "ファイルがありません");
    if (access === "unclaimed" && method === "GET") throw new HttpError(404, "not_found", "ファイルがありません");
    if (method === "PUT") {
      const len = Number(req.headers.get("content-length") ?? "NaN");
      if (!Number.isFinite(len) || len <= 0) throw new HttpError(411, "length_required", "Content-Length が必要です");
      if (len > MAX_FILE_BYTES) throw new HttpError(413, "too_large", "ファイルが大きすぎます");
      if (!req.body) throw new HttpError(400, "bad_request", "本文がありません");
      await d.files.put(key, req.body, len, contentTypeOf(key));
      return json(200, { ok: true, key, size: len });
    }
    if (method === "HEAD") {
      const size = await d.files.head(key);
      return new Response(null, { status: size === null ? 404 : 200, headers: size === null ? {} : { "Content-Length": String(size) } });
    }
    if (method === "GET") return serveFile(req, d.files, key, "no-store");
    // 17.91 撮った画像だけは 1 枚ずつ消せる。録音・録画は会議ごと消す。
    // 会議の文書より先に画像が届いているあいだも、置ける人（上の PUT と同じ）は消せる
    if (method === "DELETE") {
      if (!/^meetings\/[^/]+\/cap-/.test(key)) throw new HttpError(403, "forbidden", "このファイルは消せません");
      await d.files.delete(key);
      return json(200, { ok: true });
    }
    throw new HttpError(405, "method_not_allowed", "使えないメソッドです");
  }

  throw new HttpError(404, "not_found", "見つかりません");
}

/** 置き場のファイルを返す。Range があれば 206 で途中から返す（録画・録音の再生位置を移すのに要る） */
async function serveFile(req: Request, files: FileStore, key: string, cache: string): Promise<Response> {
  const size = await files.head(key);
  if (size === null) throw new HttpError(404, "not_found", "ファイルがありません");
  const range = parseRange(req.headers.get("range"), size);
  if (range === "invalid") return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}`, "Accept-Ranges": "bytes" } });
  const f = await files.get(key, range ?? undefined);
  if (!f) throw new HttpError(404, "not_found", "ファイルがありません");
  const headers: Record<string, string> = { "Content-Type": f.contentType, "Cache-Control": cache, "Accept-Ranges": "bytes" };
  if (range) {
    headers["Content-Range"] = `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`;
    headers["Content-Length"] = String(range.length);
    return new Response(f.body, { status: 206, headers });
  }
  headers["Content-Length"] = String(size);
  return new Response(f.body, { status: 200, headers });
}
