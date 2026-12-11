// Google カレンダーと直接つなぐ（CONTRACTS.md 17.17）。ユーザーごとに、ドメインのちがう Google アカウントをいくつでもつなげる。
// OAuth はサーバーで受け持つ（Mac・ブラウザ版・iPhone のどれからでも同じアカウントを使える）。
// 予定の作成・変更・削除では、Google と同じく「招待を送る（全員・社外のみ・送らない）」を選べる。参加者の追加・Google Meet も。
import { randomBytes } from "node:crypto";
import { HttpError } from "./service.ts";
import type { SqlDb } from "./sql.ts";

export const GOOGLE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS google_accounts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      email TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      access_token TEXT,
      access_exp INTEGER,
      broken TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, email)
    );
    CREATE TABLE IF NOT EXISTS google_oauth_states (
      state TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
`;

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const API = "https://www.googleapis.com/calendar/v3";
export const GOOGLE_SCOPES = ["openid", "email", "https://www.googleapis.com/auth/calendar"];
/** 録画の保存先に Google ドライブのフォルダを使うとき（設定でフォルダを選ぶときだけ求める）。共有ドライブ・好きなフォルダを使えるよう、ドライブ全体 */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

/** 後から足した列（許可された範囲・手続きの目的）。DB ごとに 1 回だけ確かめる */
const migrated = new WeakSet<object>();
function migrateGoogle(db: SqlDb) {
  if (migrated.has(db)) return;
  migrated.add(db);
  const has = (t: string, c: string) => (db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${t}') WHERE name = ?`).get(c) as { n: number }).n > 0;
  if (!has("google_accounts", "scopes")) db.exec("ALTER TABLE google_accounts ADD COLUMN scopes TEXT");
  if (!has("google_oauth_states", "purpose")) db.exec("ALTER TABLE google_oauth_states ADD COLUMN purpose TEXT");
}
const STATE_TTL_MS = 15 * 60 * 1000;
const MAX_ACCOUNTS = 20;

export interface GoogleCreds {
  clientId: string;
  clientSecret: string;
}

export type Fetch = typeof fetch;

interface AccountRow {
  id: string;
  user_id: string;
  email: string;
  refresh_token: string;
  access_token: string | null;
  access_exp: number | null;
  broken: string | null;
}

export interface GEvent {
  id: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  notes: string;
  url: string | null;
  attendees: { name: string; email: string | null; response?: string; self?: boolean; organizer?: boolean }[];
  organizerIsSelf: boolean;
  recurring: boolean;
  writable: boolean;
  source: "google";
  htmlLink?: string;
  meet?: string | null;
  /** 自分の出欠（参加者として招かれているとき） */
  myResponse?: string | null;
  /** 予定の共通の ID（同じ予定が複数のカレンダーにあるとき、端末で 1 つにまとめる） */
  uid?: string | null;
  /** 17.23 予定あり（false なら空き） */
  busy?: boolean;
  /** 17.23 リマインダー（何分前）。null はカレンダーの既定、-1 はなし */
  reminder?: number | null;
  /** 17.53 予定の色（"#rrggbb"）。null はカレンダーの色のまま */
  color?: string | null;
}

/** 予定・カレンダーの ID：アカウント ID とカレンダー ID（と予定 ID）を | でつなぐ（どれも | を含まない） */
const enc = (...p: string[]) => `g:${p.map(encodeURIComponent).join("|")}`;
function dec(id: string): string[] {
  if (!id.startsWith("g:")) throw new HttpError(400, "bad_id", "Google の予定・カレンダーの ID ではありません");
  return id.slice(2).split("|").map(decodeURIComponent);
}

/** アカウントごとのトークン更新。同時に何本も読むとき（カレンダーごとに読む）、更新を 1 回にまとめる。DB（＝サーバー）ごと */
const refreshing = new WeakMap<object, Map<string, Promise<{ token: string; exp: number }>>>();
type CalList = Awaited<ReturnType<Google["calendars"]>>;
/** 予定を読むときに使うカレンダーの一覧。2 分だけ覚える（予定を読むたびに、全アカウントの一覧を Google に聞いていた）。
 * カレンダーの一覧の画面（/v1/google/calendars）は毎回 Google に聞き、ここも新しくする */
const calCache = new WeakMap<object, Map<string, { at: number; v: CalList }>>();
const CAL_TTL_MS = 2 * 60_000;
function mapOf<V>(w: WeakMap<object, Map<string, V>>, db: object): Map<string, V> {
  let m = w.get(db);
  if (!m) w.set(db, (m = new Map()));
  return m;
}

export class Google {
  private db: SqlDb;
  private creds: () => GoogleCreds | null;
  private now: () => number;
  private f: Fetch;
  constructor(db: SqlDb, creds: () => GoogleCreds | null, now: () => number, f: Fetch = fetch) {
    this.db = db;
    this.creds = creds;
    this.now = now;
    // Cloudflare の Worker では、fetch をオブジェクトのメソッドとして呼ぶと「Illegal invocation」になる。ふつうの関数として呼ぶ
    this.f = (input, init) => f(input, init);
    migrateGoogle(db);
  }

  private need(): GoogleCreds {
    const c = this.creds();
    if (!c) throw new HttpError(503, "google_not_configured", "Google と直接つなぐ設定がまだです。管理者がブラウザ版の設定の「Google カレンダー」にクライアント ID とシークレットを入れてください");
    return c;
  }

  /** つなぐための Google のページの URL。state は 15 分だけ有効 */
  connectUrl(userId: string, redirectUri: string, loginHint?: string, purpose?: "drive"): string {
    const c = this.need();
    const n = Number((this.db.prepare("SELECT COUNT(*) AS n FROM google_accounts WHERE user_id = ?").get(userId) as { n: number }).n);
    if (n >= MAX_ACCOUNTS) throw new HttpError(400, "too_many", `つなげる Google アカウントは ${MAX_ACCOUNTS} 個までです`);
    const state = randomBytes(24).toString("base64url");
    this.db.prepare("DELETE FROM google_oauth_states WHERE created_at < ?").run(this.now() - STATE_TTL_MS);
    this.db.prepare("INSERT INTO google_oauth_states (state, user_id, created_at, purpose) VALUES (?, ?, ?, ?)").run(state, userId, this.now(), purpose ?? null);
    const q = new URLSearchParams({
      client_id: c.clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: [...GOOGLE_SCOPES, ...(purpose === "drive" ? [DRIVE_SCOPE] : [])].join(" "),
      access_type: "offline",
      // 毎回同意の画面を出す（refresh_token を必ず受け取る）。アカウントも毎回選ばせる
      prompt: "consent select_account",
      include_granted_scopes: "true",
      state,
    });
    if (loginHint) q.set("login_hint", loginHint);
    return `${AUTH_URL}?${q}`;
  }

  /** 17.35 state が有効なら、その手続きを始めた myrec のユーザー ID（消さない。確認の画面を出すため） */
  pendingUser(state: string): string | null {
    const row = this.db.prepare("SELECT user_id, created_at FROM google_oauth_states WHERE state = ?").get(state) as { user_id: string; created_at: number } | undefined;
    if (!row || row.created_at < this.now() - STATE_TTL_MS) return null;
    return row.user_id;
  }

  /** 17.35 確認の画面で「つながない」：手続きを捨てる */
  cancel(state: string): void {
    this.db.prepare("DELETE FROM google_oauth_states WHERE state = ?").run(state);
  }

  /** Google から戻ってきたとき：コードをトークンに替え、アカウントを保存する。戻り値はメールアドレス */
  async callback(code: string, state: string, redirectUri: string): Promise<string> {
    const c = this.need();
    const row = this.db.prepare("SELECT user_id, created_at, purpose FROM google_oauth_states WHERE state = ?").get(state) as { user_id: string; created_at: number; purpose: string | null } | undefined;
    this.db.prepare("DELETE FROM google_oauth_states WHERE state = ?").run(state);
    if (!row || row.created_at < this.now() - STATE_TTL_MS) throw new HttpError(400, "bad_state", "つなぐ手続きの期限が切れました。myrec からもう一度「Google とつなぐ」を押してください");
    const r = await this.f(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: c.clientId, client_secret: c.clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
    });
    const t = (await r.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; scope?: string; error?: string };
    if (!r.ok || !t.access_token) throw new HttpError(502, "google_token", `Google からトークンを受け取れませんでした（${t.error ?? r.status}）`);
    const granted = (t.scope ?? "").split(/\s+/);
    if (row.purpose === "drive") {
      if (!granted.includes(DRIVE_SCOPE)) throw new HttpError(400, "google_scope", "Google ドライブへのアクセスが許可されませんでした。もう一度「Google ドライブとつなぐ」を押し、「Google ドライブ」にチェックを入れてください");
    } else if (!t.scope?.includes("https://www.googleapis.com/auth/calendar")) throw new HttpError(400, "google_scope", "カレンダーへのアクセスが許可されませんでした。もう一度つなぎ、「カレンダー」にチェックを入れてください");
    const email = emailOfIdToken(t.id_token);
    if (!email) throw new HttpError(502, "google_email", "Google アカウントのメールアドレスを読めませんでした");
    const nowIso = new Date(this.now()).toISOString();
    const exp = this.now() + (t.expires_in ?? 3600) * 1000;
    const cur = this.db.prepare("SELECT id, refresh_token FROM google_accounts WHERE user_id = ? AND email = ?").get(row.user_id, email) as { id: string; refresh_token: string } | undefined;
    const refresh = t.refresh_token ?? cur?.refresh_token;
    if (!refresh) throw new HttpError(502, "google_refresh", "Google から長く使える許可を受け取れませんでした。Google のアカウント設定で myrec を外してから、もう一度つないでください");
    if (cur) {
      this.db.prepare("UPDATE google_accounts SET refresh_token = ?, access_token = ?, access_exp = ?, broken = NULL, scopes = ?, updated_at = ? WHERE id = ?").run(refresh, t.access_token, exp, t.scope ?? null, nowIso, cur.id);
    } else {
      this.db
        .prepare("INSERT INTO google_accounts (id, user_id, email, refresh_token, access_token, access_exp, broken, scopes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)")
        .run(randomBytes(9).toString("base64url"), row.user_id, email, refresh, t.access_token, exp, t.scope ?? null, nowIso, nowIso);
    }
    mapOf(calCache, this.db).delete(row.user_id);
    return email;
  }

  accounts(userId: string): { id: string; email: string; broken: string | null }[] {
    return this.db.prepare("SELECT id, email, broken FROM google_accounts WHERE user_id = ? ORDER BY created_at").all(userId) as { id: string; email: string; broken: string | null }[];
  }

  /** 録画の保存先に使える（ドライブを許可された）アカウント */
  driveAccounts(userId: string): { id: string; email: string; broken: string | null }[] {
    const rows = this.db.prepare("SELECT id, email, broken, scopes FROM google_accounts WHERE user_id = ? ORDER BY created_at").all(userId) as { id: string; email: string; broken: string | null; scopes: string | null }[];
    return rows.filter((r) => (r.scopes ?? "").split(/\s+/).includes(DRIVE_SCOPE)).map(({ id, email, broken }) => ({ id, email, broken }));
  }

  /** ドライブを読み書きするためのアクセストークン。ドライブを許可されていなければ断る */
  async driveToken(userId: string, accountId: string): Promise<string> {
    const a = this.account(userId, accountId) as AccountRow & { scopes?: string | null };
    if (!(a.scopes ?? "").split(/\s+/).includes(DRIVE_SCOPE)) throw new HttpError(403, "drive_scope", `${a.email} には Google ドライブの許可がありません。設定の「録画の保存先」で、もう一度 Google ドライブとつないでください`);
    return this.token(a);
  }

  async disconnect(userId: string, id: string): Promise<void> {
    const a = this.db.prepare("SELECT refresh_token FROM google_accounts WHERE id = ? AND user_id = ?").get(id, userId) as { refresh_token: string } | undefined;
    if (!a) throw new HttpError(404, "not_found", "つないだアカウントが見つかりません");
    // Google 側の許可も取り消す（失敗しても、こちらの記録は消す）
    await this.f(REVOKE_URL, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: a.refresh_token }) }).catch(() => null);
    this.db.prepare("DELETE FROM google_accounts WHERE id = ? AND user_id = ?").run(id, userId);
    mapOf(calCache, this.db).delete(userId);
  }

  private account(userId: string, id: string): AccountRow {
    const a = this.db.prepare("SELECT * FROM google_accounts WHERE id = ? AND user_id = ?").get(id, userId) as AccountRow | undefined;
    if (!a) throw new HttpError(404, "not_found", "つないだ Google アカウントが見つかりません");
    return a;
  }

  /** 使えるアクセストークン（切れていたら更新する） */
  private async token(a: AccountRow): Promise<string> {
    if (a.access_token && a.access_exp && a.access_exp > this.now() + 60_000) return a.access_token;
    const m = mapOf(refreshing, this.db);
    let p = m.get(a.id);
    if (!p) {
      p = this.refresh(a).finally(() => m.delete(a.id));
      m.set(a.id, p);
    }
    const r = await p;
    a.access_token = r.token;
    a.access_exp = r.exp;
    return r.token;
  }

  private async refresh(a: AccountRow): Promise<{ token: string; exp: number }> {
    const c = this.need();
    const r = await this.f(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: a.refresh_token, grant_type: "refresh_token" }),
    });
    const t = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!r.ok || !t.access_token) {
      if (t.error === "invalid_grant") {
        this.db.prepare("UPDATE google_accounts SET broken = ?, access_token = NULL WHERE id = ?").run("reconnect", a.id);
        throw new HttpError(401, "google_reconnect", `${a.email} の許可が切れました。もう一度つないでください`);
      }
      throw new HttpError(502, "google_token", `Google につながりませんでした（${t.error ?? r.status}）`);
    }
    const exp = this.now() + (t.expires_in ?? 3600) * 1000;
    this.db.prepare("UPDATE google_accounts SET access_token = ?, access_exp = ?, broken = NULL WHERE id = ?").run(t.access_token, exp, a.id);
    return { token: t.access_token, exp };
  }

  private async api<T>(a: AccountRow, method: string, path: string, body?: unknown, q?: Record<string, string>): Promise<T> {
    const tok = await this.token(a);
    const url = `${API}${path}${q ? `?${new URLSearchParams(q)}` : ""}`;
    const r = await this.f(url, { method, headers: { Authorization: `Bearer ${tok}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
    if (r.status === 204) return undefined as T;
    const j = (await r.json().catch(() => ({}))) as { error?: { message?: string; code?: number } };
    if (!r.ok) {
      const msg = j.error?.message ?? String(r.status);
      if (r.status === 403) throw new HttpError(403, "google_forbidden", `Google が断りました：${msg}`);
      if (r.status === 404 || r.status === 410) throw new HttpError(404, "google_not_found", "予定が見つかりません（ほかで消された可能性があります）");
      throw new HttpError(502, "google_api", `Google カレンダーにつながりませんでした：${msg}`);
    }
    return j as T;
  }

  /** つないだアカウントすべてのカレンダー */
  async calendars(userId: string) {
    const out: { id: string; title: string; color: string; account: string; accountId: string; kind: string; writable: boolean; default: boolean; source: "google" }[] = [];
    const errors: { account: string; message: string }[] = [];
    await Promise.all(
      this.accounts(userId).map(async (acc) => {
        try {
          const a = this.account(userId, acc.id);
          const r = await this.api<{ items?: { id: string; summary?: string; summaryOverride?: string; backgroundColor?: string; accessRole?: string; primary?: boolean; hidden?: boolean }[] }>(a, "GET", "/users/me/calendarList", undefined, { maxResults: "250" });
          for (const c of r.items ?? []) {
            if (c.hidden) continue;
            out.push({
              id: enc(acc.id, c.id),
              title: c.summaryOverride || c.summary || c.id,
              color: c.backgroundColor ?? "#8a8f98",
              account: acc.email,
              accountId: `google:${acc.id}`,
              kind: "google",
              writable: c.accessRole === "owner" || c.accessRole === "writer",
              default: !!c.primary,
              source: "google",
            });
          }
        } catch (e) {
          errors.push({ account: acc.email, message: e instanceof Error ? e.message : String(e) });
        }
      }),
    );
    const v = { calendars: out, errors };
    const cache = mapOf(calCache, this.db);
    if (errors.length) cache.delete(userId);
    else cache.set(userId, { at: this.now(), v });
    return v;
  }

  /** 予定を読むときのカレンダーの一覧（2 分以内に読んだものがあれば使う） */
  private async calendarsForEvents(userId: string): Promise<CalList> {
    const hit = mapOf(calCache, this.db).get(userId);
    if (hit && this.now() - hit.at < CAL_TTL_MS) return hit.v;
    return this.calendars(userId);
  }

  /** 期間の予定（つないだアカウントの全カレンダー。隠すのは端末の側） */
  async events(userId: string, start: string, end: string, calendarIds?: string[]) {
    if (Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)) || Date.parse(end) <= Date.parse(start) || Date.parse(end) - Date.parse(start) > 100 * 86400_000) {
      throw new HttpError(400, "bad_range", "期間が正しくありません（100 日まで）");
    }
    const cals = calendarIds?.length ? calendarIds.map((id) => ({ id, writable: true })) : (await this.calendarsForEvents(userId)).calendars;
    const out: GEvent[] = [];
    const errors: { calendar: string; message: string }[] = [];
    await Promise.all(
      cals.map(async (cal) => {
        const [accId, calId] = dec(cal.id);
        try {
          const a = this.account(userId, accId);
          let pageToken: string | undefined;
          for (let page = 0; page < 5; page++) {
            const q: Record<string, string> = { timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(), singleEvents: "true", orderBy: "startTime", maxResults: "250" };
            if (pageToken) q.pageToken = pageToken;
            const r = await this.api<{ items?: RawEvent[]; nextPageToken?: string }>(a, "GET", `/calendars/${encodeURIComponent(calId)}/events`, undefined, q);
            for (const e of r.items ?? []) if (e.status !== "cancelled") out.push(toEvent(accId, calId, e, cal.writable));
            pageToken = r.nextPageToken;
            if (!pageToken) break;
          }
          // 読みきれなかった（予定が多すぎる）ことを知らせる。日程調整リンクは、そのとき枠を出さない
          if (pageToken) errors.push({ calendar: cal.id, message: "予定が多すぎて、一部を読めませんでした" });
        } catch (e) {
          errors.push({ calendar: cal.id, message: e instanceof Error ? e.message : String(e) });
        }
      }),
    );
    out.sort((a, b) => a.start.localeCompare(b.start));
    return { events: out, errors };
  }

  /** 予定を作る・直す。sendUpdates：all（全員に知らせる）・externalOnly（社外の人だけ）・none（送らない） */
  /** newId：新しく作るときの予定の ID（a〜v・0〜9。決めておくと、失敗したように見えたときに、できたかを確かめられる） */
  async save(userId: string, ev: Partial<GEvent> & { addMeet?: boolean; newId?: string }, sendUpdates: string, scope: string = "this"): Promise<GEvent> {
    if (!["all", "externalOnly", "none"].includes(sendUpdates)) throw new HttpError(400, "bad_send", "sendUpdates が正しくありません");
    if (!["this", "following", "all"].includes(scope)) throw new HttpError(400, "bad_scope", "scope が正しくありません");
    // 17.25 同じ Google アカウントの別のカレンダーへ移す（Google の move。繰り返しの予定はシリーズごと）
    if (ev.id && ev.calendarId) {
      const [accId0, calId0, evId0] = dec(ev.id);
      const [accTo, calTo] = dec(ev.calendarId);
      if (calTo !== calId0 || accTo !== accId0) {
        if (accTo !== accId0) throw new HttpError(400, "other_account", "別のアカウントのカレンダーへは、ここでは移せません");
        const a0 = this.account(userId, accId0);
        const cur = await this.api<RawEvent>(a0, "GET", `/calendars/${encodeURIComponent(calId0)}/events/${encodeURIComponent(evId0)}`);
        await this.api(a0, "POST", `/calendars/${encodeURIComponent(calId0)}/events/${encodeURIComponent(cur.recurringEventId ?? evId0)}/move`, undefined, { destination: calTo, sendUpdates });
        ev = { ...ev, id: enc(accId0, calTo, evId0) };
      }
    }
    if (ev.id && scope !== "this") return this.saveSeries(userId, ev, sendUpdates, scope as "following" | "all");
    const isNew = !ev.id;
    const [accId, calId, evId] = isNew ? dec(ev.calendarId ?? "") : dec(ev.id!);
    const a = this.account(userId, accId);
    const body: Record<string, unknown> = {};
    if (ev.title !== undefined) body.summary = ev.title;
    if (ev.location !== undefined) body.location = ev.location;
    if (ev.notes !== undefined) body.description = ev.notes;
    if (ev.start !== undefined || ev.end !== undefined || ev.allDay !== undefined) {
      const allDay = !!ev.allDay;
      if (!ev.start || !ev.end) throw new HttpError(400, "bad_time", "始まりと終わりが必要です");
      if (allDay) {
        body.start = { date: ev.start.slice(0, 10) };
        // 終日は「終わりの日の翌日」まで（Google の決まり）
        const endDay = ev.end.slice(0, 10) <= ev.start.slice(0, 10) ? nextDay(ev.start.slice(0, 10)) : ev.end.slice(0, 10);
        body.end = { date: endDay };
      } else {
        if (Date.parse(ev.end) <= Date.parse(ev.start)) throw new HttpError(400, "bad_time", "終わりは始まりより後にしてください");
        body.start = { dateTime: new Date(ev.start).toISOString() };
        body.end = { dateTime: new Date(ev.end).toISOString() };
      }
    }
    Object.assign(body, availFields(ev));
    if (ev.attendees !== undefined) {
      body.attendees = ev.attendees
        .filter((x) => x.email && /^[^@\s]+@[^@\s]+$/.test(x.email))
        .slice(0, 200)
        .map((x) => ({ email: x.email, ...(x.name && x.name !== x.email ? { displayName: x.name } : {}), ...(x.response ? { responseStatus: x.response } : {}) }));
    }
    if (isNew && ev.newId) {
      if (!/^[a-v0-9]{5,1024}$/.test(ev.newId)) throw new HttpError(400, "bad_id", "予定の ID が正しくありません");
      body.id = ev.newId;
    }
    const q: Record<string, string> = { sendUpdates };
    if (ev.addMeet) {
      body.conferenceData = { createRequest: { requestId: randomBytes(12).toString("hex"), conferenceSolutionKey: { type: "hangoutsMeet" } } };
      q.conferenceDataVersion = "1";
    }
    const r = isNew
      ? await this.api<RawEvent>(a, "POST", `/calendars/${encodeURIComponent(calId)}/events`, body, q)
      : await this.api<RawEvent>(a, "PATCH", `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(evId)}`, body, q);
    return toEvent(accId, calId, r, true);
  }

  /** 1 件の予定（消す前に、何を消すかを記録に残すため） */
  async get(userId: string, id: string): Promise<GEvent> {
    const [accId, calId, evId] = dec(id);
    const a = this.account(userId, accId);
    const r = await this.api<RawEvent>(a, "GET", `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(evId)}`);
    return toEvent(accId, calId, r, true);
  }

  async remove(userId: string, id: string, sendUpdates: string, scope: string = "this"): Promise<void> {
    if (!["all", "externalOnly", "none"].includes(sendUpdates)) throw new HttpError(400, "bad_send", "sendUpdates が正しくありません");
    if (!["this", "following", "all"].includes(scope)) throw new HttpError(400, "bad_scope", "scope が正しくありません");
    const [accId, calId, evId] = dec(id);
    const a = this.account(userId, accId);
    const path = (x: string) => `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(x)}`;
    if (scope !== "this") {
      const inst = await this.api<RawEvent>(a, "GET", path(evId));
      if (inst.recurringEventId) {
        const master = await this.api<RawEvent>(a, "GET", path(inst.recurringEventId));
        const split = origStart(inst);
        // すべて、または最初の回から「これ以降」：繰り返しの元を消す
        if (scope === "all" || split <= startOf(master)) {
          await this.api(a, "DELETE", path(master.id), undefined, { sendUpdates });
          return;
        }
        // これ以降：繰り返しをこの回の前で区切る
        const { before } = await this.splitRules(a, calId, master, split);
        await this.api(a, "PATCH", path(master.id), { recurrence: before }, { sendUpdates });
        return;
      }
    }
    await this.api(a, "DELETE", path(evId), undefined, { sendUpdates });
  }

  /** 17.20 繰り返しの予定の「これ以降」「すべて」を直す（Google カレンダーと同じ：すべては元を直し、これ以降は区切って新しい繰り返しを作る） */
  private async saveSeries(userId: string, ev: Partial<GEvent> & { addMeet?: boolean }, sendUpdates: string, scope: "following" | "all"): Promise<GEvent> {
    const [accId, calId, evId] = dec(ev.id!);
    const a = this.account(userId, accId);
    const path = (x: string) => `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(x)}`;
    const inst = await this.api<RawEvent>(a, "GET", path(evId));
    if (!inst.recurringEventId) return this.save(userId, ev, sendUpdates, "this");
    const master = await this.api<RawEvent>(a, "GET", path(inst.recurringEventId));
    const tz = master.start?.timeZone;
    const split = origStart(inst);
    // 時刻の動き：この回の元の始まりから、新しい始まりまで
    const shift = ev.start ? Date.parse(ev.start) - Date.parse(inst.start?.dateTime ?? `${inst.start?.date}T00:00:00Z`) : 0;
    const dur = ev.start && ev.end ? Date.parse(ev.end) - Date.parse(ev.start) : null;
    const fields: Record<string, unknown> = {};
    if (ev.title !== undefined) fields.summary = ev.title;
    if (ev.location !== undefined) fields.location = ev.location;
    if (ev.notes !== undefined) fields.description = ev.notes;
    Object.assign(fields, availFields(ev));
    if (ev.attendees !== undefined) fields.attendees = ev.attendees.filter((x) => x.email).map((x) => ({ email: x.email, ...(x.name && x.name !== x.email ? { displayName: x.name } : {}), ...(x.response ? { responseStatus: x.response } : {}) }));
    const timeOf = (base: RawEvent["start"], baseEnd: RawEvent["end"]) => {
      if (!ev.start || !base?.dateTime) return {};
      const st = Date.parse(base.dateTime) + shift;
      const en = dur !== null ? st + dur : Date.parse(baseEnd?.dateTime ?? base.dateTime) + shift;
      return { start: { dateTime: new Date(st).toISOString(), ...(tz ? { timeZone: tz } : {}) }, end: { dateTime: new Date(en).toISOString(), ...(tz ? { timeZone: tz } : {}) } };
    };
    const q: Record<string, string> = { sendUpdates };
    if (scope === "all" || split <= startOf(master)) {
      const r = await this.api<RawEvent>(a, "PATCH", path(master.id), { ...fields, ...timeOf(master.start, master.end) }, q);
      return toEvent(accId, calId, r, true);
    }
    // これ以降：元の繰り返しを区切り、この回から新しい繰り返しを作る
    const { before, after } = await this.splitRules(a, calId, master, split);
    await this.api(a, "PATCH", path(master.id), { recurrence: before }, q);
    const copy: Record<string, unknown> = {
      summary: master.summary,
      description: master.description,
      location: master.location,
      attendees: master.attendees?.map((x) => ({ email: x.email, ...(x.displayName ? { displayName: x.displayName } : {}) })),
      start: inst.start ? { ...inst.start, ...(tz ? { timeZone: tz } : {}) } : undefined,
      end: inst.end ? { ...inst.end, ...(tz ? { timeZone: tz } : {}) } : undefined,
      recurrence: after,
      ...fields,
      ...timeOf(inst.start, inst.end),
    };
    const r = await this.api<RawEvent>(a, "POST", `/calendars/${encodeURIComponent(calId)}/events`, copy, q);
    return toEvent(accId, calId, r, true);
  }

  /** 繰り返しの決まり（RRULE）を、split の前（元の予定）と以降（新しい予定）に分ける。COUNT は前の回数を数えて分ける */
  private async splitRules(a: AccountRow, calId: string, master: RawEvent, split: number): Promise<{ before: string[]; after: string[] }> {
    const rules = master.recurrence ?? [];
    const allDay = !master.start?.dateTime;
    const until = allDay ? ymd(split - 86400_000) : `${new Date(split - 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`;
    let usedCount = 0;
    if (rules.some((r) => /COUNT=\d+/.test(r))) {
      const r = await this.api<{ items?: unknown[] }>(a, "GET", `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(master.id)}/instances`, undefined, { timeMax: new Date(split).toISOString(), maxResults: "2500", showDeleted: "true" });
      usedCount = r.items?.length ?? 0;
    }
    const before: string[] = [];
    const after: string[] = [];
    for (const r of rules) {
      if (!r.startsWith("RRULE:")) {
        // EXDATE などの日付は、分けた先の期間に合うほうへ（大まかに両方に残す。Google が範囲外を無視する）
        before.push(r);
        after.push(r);
        continue;
      }
      const parts = new Map(r.slice(6).split(";").map((x) => x.split("=") as [string, string]));
      const count = parts.has("COUNT") ? Number(parts.get("COUNT")) : null;
      const b = new Map(parts);
      b.delete("COUNT");
      b.set("UNTIL", until);
      before.push(`RRULE:${[...b].map(([k, v]) => `${k}=${v}`).join(";")}`);
      const n = new Map(parts);
      if (count !== null) n.set("COUNT", String(Math.max(1, count - usedCount)));
      after.push(`RRULE:${[...n].map(([k, v]) => `${k}=${v}`).join(";")}`);
    }
    return { before, after };
  }

  /** 招かれた予定の出欠を返す（accepted・declined・tentative）。主催者に知らせる */
  async rsvp(userId: string, id: string, response: string): Promise<GEvent> {
    if (!["accepted", "declined", "tentative"].includes(response)) throw new HttpError(400, "bad_response", "出欠が正しくありません");
    const [accId, calId, evId] = dec(id);
    const a = this.account(userId, accId);
    const cur = await this.api<RawEvent>(a, "GET", `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(evId)}`);
    const attendees = (cur.attendees ?? []).map((x) => (x.self ? { ...x, responseStatus: response } : x));
    if (!attendees.some((x) => x.self)) throw new HttpError(400, "not_invited", "この予定に招かれていません");
    const r = await this.api<RawEvent>(a, "PATCH", `/calendars/${encodeURIComponent(calId)}/events/${encodeURIComponent(evId)}`, { attendees }, { sendUpdates: "all" });
    return toEvent(accId, calId, r, true);
  }
}

/** 17.53 Google の予定の色（colorId → 色。Google カレンダーの画面と同じ 11 色） */
export const EVENT_COLORS: Record<string, string> = {
  "1": "#7986cb",
  "2": "#33b679",
  "3": "#8e24aa",
  "4": "#e67c73",
  "5": "#f6bf26",
  "6": "#f4511e",
  "7": "#039be5",
  "8": "#616161",
  "9": "#3f51b5",
  "10": "#0b8043",
  "11": "#d50000",
};

interface RawEvent {
  id: string;
  colorId?: string;
  transparency?: string;
  reminders?: { useDefault?: boolean; overrides?: { method?: string; minutes?: number }[] };
  iCalUID?: string;
  recurrence?: string[];
  originalStartTime?: { dateTime?: string; date?: string };
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  recurringEventId?: string;
  guestsCanModify?: boolean;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string; timeZone?: string };
  organizer?: { email?: string; self?: boolean };
  attendees?: { email?: string; displayName?: string; responseStatus?: string; self?: boolean; organizer?: boolean; resource?: boolean }[];
  conferenceData?: { entryPoints?: { entryPointType?: string; uri?: string }[] };
}

/** 繰り返しの回の、元の始まり（動かした回でも、繰り返しの中での位置） */
function origStart(e: RawEvent): number {
  const o = e.originalStartTime ?? e.start;
  return Date.parse(o?.dateTime ?? `${o?.date}T00:00:00Z`);
}
function startOf(e: RawEvent): number {
  return Date.parse(e.start?.dateTime ?? `${e.start?.date}T00:00:00Z`);
}
function ymd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
}

function nextDay(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

const MEET_URL = /https:\/\/(?:meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}|[\w.-]*zoom\.us\/[jw]\/\S+|teams\.microsoft\.com\/l\/meetup-join\/\S+|teams\.live\.com\/meet\/\S+)/i;

export function toEvent(accId: string, calId: string, e: RawEvent, calWritable: boolean): GEvent {
  const allDay = !!e.start?.date && !e.start?.dateTime;
  const start = allDay ? `${e.start!.date}T00:00:00` : (e.start?.dateTime ?? "");
  const end = allDay ? `${e.end?.date ?? e.start!.date}T00:00:00` : (e.end?.dateTime ?? start);
  const video = e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri ?? e.hangoutLink ?? null;
  const inText = MEET_URL.exec(`${e.location ?? ""}\n${e.description ?? ""}`)?.[0] ?? null;
  const organizerIsSelf = e.organizer ? !!e.organizer.self : true;
  const self = e.attendees?.find((x) => x.self);
  return {
    id: enc(accId, calId, e.id),
    calendarId: enc(accId, calId),
    title: e.summary ?? "",
    start: allDay ? start : new Date(start).toISOString(),
    end: allDay ? end : new Date(end).toISOString(),
    allDay,
    location: e.location ?? "",
    notes: e.description ?? "",
    url: video ?? inText,
    attendees: (e.attendees ?? []).filter((x) => !x.resource).map((x) => ({ name: x.displayName ?? x.email ?? "", email: x.email ?? null, response: x.responseStatus, self: !!x.self, organizer: !!x.organizer })),
    organizerIsSelf,
    recurring: !!e.recurringEventId,
    writable: calWritable && (organizerIsSelf || !!e.guestsCanModify),
    source: "google",
    htmlLink: e.htmlLink,
    meet: video,
    myResponse: self?.responseStatus ?? null,
    uid: e.iCalUID ?? null,
    busy: e.transparency !== "transparent",
    reminder: !e.reminders || e.reminders.useDefault ? null : (e.reminders.overrides?.[0]?.minutes ?? -1),
    color: (e.colorId && EVENT_COLORS[e.colorId]) || null,
  };
}

/** id_token（JWT）の中のメールアドレス。署名は確かめない（Google のトークンの窓口から直接受け取ったもののため） */
export function emailOfIdToken(t: string | undefined): string | null {
  if (!t) return null;
  try {
    const p = JSON.parse(Buffer.from(t.split(".")[1], "base64url").toString("utf8")) as { email?: string; email_verified?: boolean };
    return p.email && p.email_verified !== false ? p.email.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Google から戻ってきたときに見せるページ */
export function callbackPage(ok: boolean, message: string): Response {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>myrec</title>
<style>body{font-family:-apple-system,"Hiragino Sans",sans-serif;background:#0b0c0c;color:#eef1ef;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:420px;padding:32px;text-align:center}h1{font-size:20px}p{color:#aab3ae;line-height:1.7}</style></head>
<body><main><h1>${ok ? "Google カレンダーとつなぎました" : "つなげませんでした"}</h1><p>${esc(message)}</p><p>${ok ? "このページを閉じて、myrec に戻ってください。" : "myrec に戻って、もう一度「Google とつなぐ」を押してください。"}</p></main></body></html>`;
  return new Response(html, { status: ok ? 200 : 400, headers: PAGE_HEADERS });
}

/** 17.35 ほかのページに埋め込ませない・URL（code）を外に漏らさない */
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

/**
 * 17.35 Google から戻ったとき、すぐにはつながず「どの myrec のアカウントにつなぐか」を見せて確かめる。
 * 他人が自分の手続きの URL を送りつけ、開いた人のカレンダーを自分の myrec につなぐ（連携の CSRF）のを防ぐ
 */
export function confirmPage(state: string, code: string, userLabel: string): Response {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>myrec</title>
<style>body{font-family:-apple-system,"Hiragino Sans",sans-serif;background:#0b0c0c;color:#eef1ef;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:440px;padding:32px}h1{font-size:20px}p{color:#aab3ae;line-height:1.7}.who{color:#eef1ef;font-weight:600;background:#1b1e1d;border-radius:10px;padding:12px 14px}form{display:flex;gap:10px;margin-top:20px;flex-wrap:wrap}button{font:inherit;font-size:16px;border-radius:10px;padding:12px 18px;border:1px solid #3a403d;background:#1b1e1d;color:#eef1ef;cursor:pointer}button.go{background:#4fd1a5;border-color:#4fd1a5;color:#06281c;font-weight:600}</style></head>
<body><main><h1>Google カレンダーをつなぎますか？</h1>
<p>いま選んだ Google アカウントのカレンダーを、次の myrec のアカウントにつなぎます。</p>
<p class="who">${esc(userLabel)}</p>
<p>これが<strong>あなたの myrec のアカウントでなければ、つながないでください</strong>（ほかの人が送ってきたリンクから開いた場合など）。</p>
<form method="post" action="/v1/google/confirm"><input type="hidden" name="state" value="${esc(state)}"><input type="hidden" name="code" value="${esc(code)}">
<button class="go" type="submit" name="action" value="connect">つなぐ</button><button type="submit" name="action" value="cancel">つながない</button></form></main></body></html>`;
  return new Response(html, { status: 200, headers: PAGE_HEADERS });
}

/** 17.23 予定あり／空き・リマインダー（null は既定、-1 はなし）を Google の形に */
function availFields(ev: Partial<GEvent>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof ev.busy === "boolean") out.transparency = ev.busy ? "opaque" : "transparent";
  // PATCH は入れ子を混ぜるので、overrides を空にしないと前の「30分前」などが残る（Google 側で既定に戻らない）
  if (ev.reminder === null) out.reminders = { useDefault: true, overrides: [] };
  else if (typeof ev.reminder === "number" && Number.isFinite(ev.reminder))
    out.reminders = { useDefault: false, overrides: ev.reminder < 0 ? [] : [{ method: "popup", minutes: Math.max(0, Math.min(40320, Math.round(ev.reminder))) }] };
  // 17.53 予定の色：null でカレンダーの色に戻す。Google の 11 色のどれかだけ（ほかの色は Google に置けない）
  if (ev.color === null) out.colorId = null;
  else if (typeof ev.color === "string") {
    const id = Object.keys(EVENT_COLORS).find((k) => EVENT_COLORS[k] === ev.color!.toLowerCase());
    if (!id) throw new HttpError(400, "bad_color", "Google の予定には、この色は使えません");
    out.colorId = id;
  }
  return out;
}
