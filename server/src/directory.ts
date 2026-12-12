// 17.69 会社・人のマスタと、会議とのひもづけ（CONTRACTS.md 17.69）。
// myrec は入れ物を持つだけ。中身を整える（会社を作る・名前をそろえる・まとめる・会議に付ける）のは、MCP 経由の AI と、画面の手作業。
// 自動でやるのは 1 つだけ：会議の参加者・主催者のうちメールアドレスが分かる人を、メールアドレスで「人」につなぐ（いなければ作る）。
// 画面と AI の変更はすべて dir_log に残し、行ごとの「変える前」を持っているので元に戻せる。
import { randomBytes } from "node:crypto";
import type { SqlDb, SqlValue } from "./sql.ts";
import { HttpError } from "./service.ts";

export const DIRECTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS dir_companies (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'external', note TEXT NOT NULL DEFAULT '', name_locked INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dir_companies_user ON dir_companies(user_id, name_key);
  CREATE TABLE IF NOT EXISTS dir_company_domains (
    user_id TEXT NOT NULL, domain TEXT NOT NULL, company_id TEXT NOT NULL, PRIMARY KEY (user_id, domain)
  );
  CREATE INDEX IF NOT EXISTS dir_company_domains_c ON dir_company_domains(company_id);
  CREATE TABLE IF NOT EXISTS dir_people (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL,
    company_id TEXT, title TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
    name_locked INTEGER NOT NULL DEFAULT 0, company_locked INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dir_people_user ON dir_people(user_id, name_key);
  CREATE INDEX IF NOT EXISTS dir_people_company ON dir_people(company_id);
  CREATE TABLE IF NOT EXISTS dir_person_emails (
    user_id TEXT NOT NULL, email TEXT NOT NULL, person_id TEXT NOT NULL, PRIMARY KEY (user_id, email)
  );
  CREATE INDEX IF NOT EXISTS dir_person_emails_p ON dir_person_emails(person_id);
  CREATE TABLE IF NOT EXISTS dir_event_links (
    user_id TEXT NOT NULL, event_key TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL,
    source TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (user_id, event_key, kind, ref_id)
  );
  CREATE INDEX IF NOT EXISTS dir_event_links_ref ON dir_event_links(user_id, kind, ref_id);
  CREATE TABLE IF NOT EXISTS dir_meeting_events (
    user_id TEXT NOT NULL, meeting_id TEXT NOT NULL, event_key TEXT,
    PRIMARY KEY (user_id, meeting_id)
  );
  CREATE INDEX IF NOT EXISTS dir_meeting_events_event ON dir_meeting_events(user_id, event_key);
  CREATE TABLE IF NOT EXISTS dir_meeting_people (
    user_id TEXT NOT NULL, meeting_id TEXT NOT NULL, person_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (user_id, meeting_id, person_id)
  );
  CREATE INDEX IF NOT EXISTS dir_meeting_people_p ON dir_meeting_people(person_id);
  CREATE TABLE IF NOT EXISTS dir_meeting_companies (
    user_id TEXT NOT NULL, meeting_id TEXT NOT NULL, company_id TEXT NOT NULL,
    source TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (user_id, meeting_id, company_id)
  );
  CREATE INDEX IF NOT EXISTS dir_meeting_companies_c ON dir_meeting_companies(company_id);
  CREATE TABLE IF NOT EXISTS dir_meeting_hidden (
    user_id TEXT NOT NULL, meeting_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL,
    by TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (user_id, meeting_id, kind, ref_id)
  );
  CREATE TABLE IF NOT EXISTS dir_meeting_names (
    user_id TEXT NOT NULL, meeting_id TEXT NOT NULL, names TEXT NOT NULL, sig TEXT NOT NULL,
    reviewed_sig TEXT, reviewed_at TEXT, PRIMARY KEY (user_id, meeting_id)
  );
  CREATE TABLE IF NOT EXISTS dir_profiles (
    user_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL, field TEXT NOT NULL,
    value TEXT NOT NULL, source TEXT NOT NULL, meeting_id TEXT, updated_at TEXT NOT NULL, locked INTEGER NOT NULL,
    PRIMARY KEY (user_id, kind, ref_id, field)
  );
  CREATE TABLE IF NOT EXISTS dir_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL, token_id TEXT,
    op TEXT NOT NULL, summary TEXT NOT NULL, keys TEXT NOT NULL, undo TEXT, undone_at TEXT
  );
  CREATE INDEX IF NOT EXISTS dir_log_user ON dir_log(user_id, seq);
`;

/** 行ごとに「変える前」を控える表と、その主キー */
const KEYS = {
  dir_meeting_events: ["user_id", "meeting_id"],
  dir_event_links: ["user_id", "event_key", "kind", "ref_id"],
  dir_profiles: ["user_id", "kind", "ref_id", "field"],
  dir_companies: ["id"],
  dir_company_domains: ["user_id", "domain"],
  dir_people: ["id"],
  dir_person_emails: ["user_id", "email"],
  dir_meeting_people: ["user_id", "meeting_id", "person_id"],
  dir_meeting_companies: ["user_id", "meeting_id", "company_id"],
  dir_meeting_hidden: ["user_id", "meeting_id", "kind", "ref_id"],
  dir_meeting_names: ["user_id", "meeting_id"],
} as const;
type Table = keyof typeof KEYS;
type Row = Record<string, SqlValue>;

const NAME_MAX = 120;
const NOTE_MAX = 2000;
const LOG_KEEP = 3000;
/** これまでの会議を目録に入れるのは、1 回の呼び出しでここまで（残りは次の呼び出しで） */
const INDEX_BATCH = 150;
const WRITE_METHODS = ["createCompany", "updateCompany", "mergeCompanies", "deleteCompany", "createPerson", "updatePerson", "setPeopleCompany", "mergePeople", "deletePerson", "linkMeeting", "unlinkMeeting", "changeEventLinks", "setReviewed", "undo"] as const;
const sameRow = (a: Row | null, b: Row | null): boolean => {
  if (!a || !b) return a === b || (!a && !b);
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => (a[k] ?? null) === (b[k] ?? null));
};
const UNDO_MAX_BYTES = 600_000;
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const DOMAIN_RE = /^(?=.{3,100}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
/** だれでも取れるメールのドメイン。会社のドメインにはしない（別々の会社の人が同じ会社に入ってしまう） */
export const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.co.jp", "yahoo.com", "ymail.com", "outlook.com", "outlook.jp", "hotmail.com", "hotmail.co.jp", "live.jp", "live.com", "msn.com",
  "icloud.com", "me.com", "mac.com", "docomo.ne.jp", "ezweb.ne.jp", "au.com", "softbank.ne.jp", "i.softbank.jp", "nifty.com", "aol.com", "proton.me", "protonmail.com",
]);

const CORP_WORDS =
  /株式会社|有限会社|合同会社|合資会社|合名会社|一般社団法人|一般財団法人|公益社団法人|公益財団法人|特定非営利活動法人|\(株\)|\(有\)|\(同\)|(^|[\s,])(inc|corp|corporation|co|ltd|llc|kk|k\.k|gmbh|limited|company)\.?(?=$|[\s,.])/g;
const PUNCT = /[\s・･,.\-‐−–—_'"()[\]{}\/|｜]/g;
/** 会社名の見分け用の形（法人の種類・空白・記号・全角半角の違いを無視する）。同じ会社の二重登録を見つけるのに使う */
export function companyKey(name: string): string {
  const s = name.normalize("NFKC").toLowerCase();
  const k = s.replace(CORP_WORDS, " ").replace(CORP_WORDS, " ").replace(PUNCT, "");
  return k || s.replace(PUNCT, "");
}
/** 人の名前の見分け用の形（空白・敬称・全角半角の違いを無視する） */
export function personKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/(様|さま|さん|氏|殿|先生)$/u, "").replace(PUNCT, "");
}
/** 一覧の検索用の形（全角半角・大小・カタカナとひらがな・数字の間のハイフンの違いを無視） */
const searchNorm = (text: string) => text.normalize("NFKC").toLowerCase()
  .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
  .replace(/(\d)[‐‑−ー-](?=\d)/g, "$1");
const searchWords = (q: string) => searchNorm(q).split(/\s+/).filter(Boolean);
/** 空白で区切った語がすべて、どれかの値に含まれる */
const matchesAll = (words: string[], values: string[]) => {
  if (!words.length) return false;
  const text = searchNorm(values.join("\n"));
  return words.every((w) => text.includes(w));
};
const normEmail = (s: unknown): string => (typeof s === "string" ? s.trim().toLowerCase() : "");
const domainOf = (email: string): string => email.slice(email.lastIndexOf("@") + 1);
const newId = (p: string) => `${p}_${randomBytes(9).toString("base64url")}`;

export type Actor = { kind: "user" | "ai"; tokenId: string | null };
type NameEntry = { name: string; email?: string; kind: "organizer" | "participant" | "speaker" };

/** 会議の文書から、参加者・主催者・話者の名前を取り出す */
export function namesOfDoc(doc: unknown): NameEntry[] {
  const d = (doc ?? {}) as { organizer?: { name?: unknown; email?: unknown } | null; participants?: unknown; utterances?: unknown };
  const out: NameEntry[] = [];
  const seen = new Set<string>();
  const add = (name: unknown, email: unknown, kind: NameEntry["kind"]) => {
    const e = normEmail(email);
    const em = EMAIL_RE.test(e) && e.length <= 200 ? e : "";
    const n = (typeof name === "string" ? name.trim() : "").slice(0, NAME_MAX) || em;
    if (!n) return;
    const k = em ? `e:${em}` : `n:${personKey(n)}`;
    if (seen.has(k) || out.length >= 120) return;
    seen.add(k);
    out.push(em ? { name: n, email: em, kind } : { name: n, kind });
  };
  if (d.organizer && typeof d.organizer === "object") add(d.organizer.name, d.organizer.email, "organizer");
  if (Array.isArray(d.participants)) for (const p of d.participants as { name?: unknown; email?: unknown }[]) if (p && typeof p === "object") add(p.name, p.email, "participant");
  if (Array.isArray(d.utterances)) {
    for (const u of d.utterances as { speakerName?: unknown; hiddenReason?: unknown }[]) {
      if (u && typeof u.speakerName === "string" && u.speakerName.trim() && !u.hiddenReason) add(u.speakerName, null, "speaker");
    }
  }
  return out;
}
function sigOf(names: NameEntry[]): string {
  let h = 5381;
  for (const ch of JSON.stringify(names.map((n) => [n.email ?? "", personKey(n.name)]).sort())) h = ((h << 5) + h + ch.charCodeAt(0)) | 0;
  return `${names.length}.${(h >>> 0).toString(36)}`;
}

/** 行ごとの「変える前」を控えながら書く。commit で dir_log に残す */
class Tx {
  private prior = new Map<string, { table: Table; key: SqlValue[]; row: Row | null }>();
  private db: SqlDb;
  constructor(db: SqlDb) {
    this.db = db;
  }
  private keyOf(table: Table, row: Row): SqlValue[] {
    return KEYS[table].map((k) => row[k]);
  }
  read(table: Table, key: SqlValue[]): Row | null {
    return (this.db.prepare(`SELECT * FROM ${table} WHERE ${KEYS[table].map((k) => `${k} = ?`).join(" AND ")}`).get(...key) as Row | undefined) ?? null;
  }
  private snap(table: Table, key: SqlValue[]) {
    const k = `${table}|${key.join("\u0000")}`;
    if (!this.prior.has(k)) this.prior.set(k, { table, key, row: this.read(table, key) });
  }
  put(table: Table, row: Row) {
    this.snap(table, this.keyOf(table, row));
    rawPut(this.db, table, row);
  }
  del(table: Table, key: SqlValue[]) {
    this.snap(table, key);
    rawDel(this.db, table, key);
  }
  get touched() {
    return this.prior.size;
  }
  /** 途中で断ったとき：ここまでに書いたものを、書く前に戻す */
  rollback() {
    for (const p of [...this.prior.values()].reverse()) {
      if (p.row) rawPut(this.db, p.table, p.row);
      else rawDel(this.db, p.table, p.key);
    }
    this.prior.clear();
  }
  commit(userId: string, actor: Actor, op: string, summary: string, nowIso: string): number | null {
    if (!this.prior.size) return null;
    // after：この変更のあとの姿。元に戻すとき、そのあとで（同期などで）変わっていないかを見る
    const priors = [...this.prior.values()].map((p) => ({ ...p, after: this.read(p.table, p.key) }));
    let undo: string | null = JSON.stringify(priors);
    if (undo.length > UNDO_MAX_BYTES) undo = null;
    this.db
      .prepare("INSERT INTO dir_log (user_id, at, actor, token_id, op, summary, keys, undo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(userId, nowIso, actor.kind, actor.tokenId, op, summary.slice(0, 400), JSON.stringify([...this.prior.keys()]), undo);
    const seq = Number((this.db.prepare("SELECT MAX(seq) AS s FROM dir_log WHERE user_id = ?").get(userId) as { s: number }).s);
    // 記録は利用者ごとに新しいほうから LOG_KEEP 件（seq は全員で通しなので、引き算では数えない）
    this.db.prepare("DELETE FROM dir_log WHERE user_id = ? AND seq <= (SELECT seq FROM dir_log WHERE user_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)").run(userId, userId, LOG_KEEP);
    return seq;
  }
}
function rawPut(db: SqlDb, table: Table, row: Row) {
  const cols = Object.keys(row);
  db.prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
}
function rawDel(db: SqlDb, table: Table, key: SqlValue[]) {
  db.prepare(`DELETE FROM ${table} WHERE ${KEYS[table].map((k) => `${k} = ?`).join(" AND ")}`).run(...key);
}

interface CompanyRow { id: string; user_id: string; name: string; name_key: string; kind: string; note: string; name_locked: number; created_by: string; created_at: string; updated_at: string }
interface PersonRow { id: string; user_id: string; name: string; name_key: string; company_id: string | null; title: string; note: string; name_locked: number; company_locked: number; created_by: string; created_at: string; updated_at: string }
interface MeetingHead { id: string; title: string; startedAt: string }

const PERSON_PROFILE_FIELDS = ["hobbies", "interests", "personality", "communicationStyle", "preferences", "department", "phone", "mobile", "facebook", "line", "linkedin", "x", "website", "otherContacts"];
const COMPANY_PROFILE_FIELDS = ["legalName", "industry", "business", "website", "postalCode", "address", "phone", "representative", "founded", "employees", "capital", "corporateNumber", "fiscalYearEnd", "facebook", "linkedin"];
const PROFILE_MAX = 2000;
type ProfileOut = { profile?: Record<string, string>; profileMeta?: Record<string, { source: "user" | "ai"; meetingId: string | null; updatedAt: string; locked: boolean }> };
type ProfileInput = { profile?: unknown; profile_before?: unknown; source_meeting_id?: unknown };

export type CompanyOut = ProfileOut & { id: string; name: string; kind: "external" | "internal"; domains: string[]; note: string; nameLocked: boolean; createdBy: string; people: number; meetings: number; lastMeetingAt: string | null; updatedAt: string };
export type PersonOut = ProfileOut & { id: string; name: string; emails: string[]; companyId: string | null; companyName: string | null; title: string; note: string; nameLocked: boolean; companyLocked: boolean; createdBy: string; self: boolean; meetings: number; lastMeetingAt: string | null; updatedAt: string };

const bad = (msg: string) => new HttpError(400, "bad_request", msg);
const notFound = (what: string) => new HttpError(404, "not_found", `${what}が見つかりません（まとめた・消したあとの id かもしれません。探し直してください）`);
const locked = (msg: string) => new HttpError(409, "locked", msg);

function cleanName(v: unknown, what: string): string {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!s) throw bad(`${what}の名前を入れてください`);
  if (s.length > NAME_MAX) throw bad(`${what}の名前は ${NAME_MAX} 字までです`);
  return s;
}
const cleanNote = (v: unknown): string => (typeof v === "string" ? v.trim().slice(0, NOTE_MAX) : "");
function cleanEmails(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad("メールアドレスは配列で渡してください");
  const out = [...new Set(v.map(normEmail).filter(Boolean))];
  for (const e of out) if (!EMAIL_RE.test(e) || e.length > 200) throw bad(`メールアドレスの形が正しくありません：${e}`);
  if (out.length > 20) throw bad("メールアドレスは 20 個までです");
  return out;
}
function cleanDomains(v: unknown): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw bad("ドメインは配列で渡してください");
  const out = [...new Set(v.map((x) => (typeof x === "string" ? x.trim().toLowerCase().replace(/^@/, "") : "")).filter(Boolean))];
  for (const d of out) {
    if (!DOMAIN_RE.test(d)) throw bad(`ドメインの形が正しくありません：${d}（例 example.co.jp）`);
    if (FREE_MAIL.has(d)) throw bad(`${d} はだれでも使えるメールのドメインなので、会社のドメインにはできません`);
  }
  if (out.length > 20) throw bad("ドメインは 20 個までです");
  return out;
}
function idList(v: unknown, what: string, max = 200): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw bad(`${what}は id の配列で渡してください`);
  const out = [...new Set(v as string[])];
  if (out.length > max) throw bad(`${what}は一度に ${max} 件までです`);
  return out;
}

// 予定からの開始も後付けも、同期文書の calendarEvent を使う。件名・URL・録音時刻では結ばない。
function eventKey(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const e = value as Record<string, unknown>;
  const field = (x: unknown) => typeof x === "string" && x.length <= 1024 ? x.trim() : "";
  const uid = field(e.uid), id = field(e.id), calendar = field(e.calendarId), start = field(e.start);
  if (e.detached || (!uid && (!id || !calendar)) || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(start)) return null;
  // Google の終日はオフセットなしの 00:00。サーバーのタイムゾーンに依存させない。
  const time = Date.parse(start.length > 10 && !/(Z|[+-]\d\d:\d\d)$/.test(start) ? start + "Z" : start);
  if (!Number.isFinite(time)) return null;
  return JSON.stringify(uid ? ["uid", uid, time] : ["id", calendar, id, time]);
}
function requireEventKey(event: unknown) {
  const key = eventKey(event);
  if (!key) throw bad("予定の uid（なければ calendarId と id）と開始日時が必要です");
  return key;
}

export class Directory {
  private db: SqlDb;
  private userId: string;
  private actor: Actor;
  private nowIso: string;
  constructor(db: SqlDb, userId: string, actor: Actor, nowIso: string) {
    this.db = db;
    this.userId = userId;
    this.actor = actor;
    this.nowIso = nowIso;
    // 書く操作は「全部か、何もなしか」：途中で断ったら、そこまでに書いたものを戻す（SQL のトランザクションは Durable Object で使えないので、控えから戻す）
    const self = this as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const k of WRITE_METHODS) {
      const f = self[k].bind(this);
      self[k] = (...a: unknown[]) => {
        try {
          return f(...a);
        } catch (e) {
          this.cur?.rollback();
          throw e;
        } finally {
          this.cur = null;
        }
      };
    }
  }
  private cur: Tx | null = null;
  /** これまでの会議のうち、まだ目録に入れていない数（多いときは何回かに分けて入れる） */
  pending = 0;

  // ---------- 読む ----------
  private company(id: string): CompanyRow {
    const r = this.db.prepare("SELECT * FROM dir_companies WHERE id = ? AND user_id = ?").get(id, this.userId) as CompanyRow | undefined;
    if (!r) throw notFound("会社");
    return r;
  }
  private person(id: string): PersonRow {
    const r = this.db.prepare("SELECT * FROM dir_people WHERE id = ? AND user_id = ?").get(id, this.userId) as PersonRow | undefined;
    if (!r) throw notFound("人");
    return r;
  }
  private meetingHead(id: string): MeetingHead {
    const r = this.db.prepare("SELECT id, json_extract(meta, '$.title') AS title, started_at FROM sync_docs WHERE id = ? AND user_id = ? AND deleted = 0 AND data IS NOT NULL").get(id, this.userId) as { id: string; title: string | null; started_at: string | null } | undefined;
    if (!r) throw new HttpError(404, "not_found", "会議が見つかりません。list_meetings で id を確かめてください");
    return { id: r.id, title: r.title ?? "", startedAt: r.started_at ?? "" };
  }
  private profileRows(kind: "person" | "company", id: string): Row[] {
    return this.db.prepare("SELECT * FROM dir_profiles WHERE user_id = ? AND kind = ? AND ref_id = ?").all(this.userId, kind, id) as Row[];
  }
  private profileOut(rows: Row[]): ProfileOut {
    if (!rows.length) return {};
    const profile: Record<string, string> = {};
    const profileMeta: NonNullable<ProfileOut["profileMeta"]> = {};
    for (const r of rows) {
      profile[String(r.field)] = String(r.value);
      profileMeta[String(r.field)] = { source: r.source === "user" ? "user" : "ai", meetingId: r.meeting_id == null ? null : String(r.meeting_id), updatedAt: String(r.updated_at), locked: r.locked === 1 };
    }
    return { profile, profileMeta };
  }
  private setProfile(tx: Tx, kind: "person" | "company", id: string, input: ProfileInput): boolean {
    let meetingId: string | null = null;
    if (input.source_meeting_id !== undefined) {
      if (typeof input.source_meeting_id !== "string" || !input.source_meeting_id.trim()) throw bad("source_meeting_id は会議 id の文字列で指定してください");
      meetingId = this.meetingHead(input.source_meeting_id).id;
    }
    const fields = kind === "person" ? PERSON_PROFILE_FIELDS : COMPANY_PROFILE_FIELDS;
    let before: Record<string, string> = {};
    if (input.profile_before !== undefined) {
      if (!input.profile_before || typeof input.profile_before !== "object" || Array.isArray(input.profile_before)) throw bad("profile_before は項目名と読取時の文字列のオブジェクトで指定してください");
      for (const [field, value] of Object.entries(input.profile_before)) {
        if (!fields.includes(field) || typeof value !== "string" || value.length > PROFILE_MAX) throw bad(`profile_before.${field} は有効な項目の ${PROFILE_MAX} 字以内の文字列で指定してください`);
        if (!input.profile || !Object.hasOwn(input.profile, field)) throw bad(`profile_before.${field} は更新する profile の項目だけ指定してください`);
      }
      before = input.profile_before as Record<string, string>;
    }
    if (input.profile === undefined) return false;
    if (!input.profile || typeof input.profile !== "object" || Array.isArray(input.profile)) throw bad("profile は項目名と文字列のオブジェクトで指定してください");
    let changed = false;
    for (const [field, value] of Object.entries(input.profile)) {
      if (!fields.includes(field)) throw bad(`profile の項目が正しくありません：${field}`);
      if (typeof value !== "string" || value.length > PROFILE_MAX) throw bad(`profile.${field} は ${PROFILE_MAX} 字以内の文字列で指定してください`);
      const key = [this.userId, kind, id, field];
      const prior = tx.read("dir_profiles", key);
      const current = prior ? String(prior.value) : "";
      if (current !== value) {
        if (Object.hasOwn(before, field) && before[field] !== current) throw new HttpError(409, "profile_conflict", `profile.${field} は読取後に変わりました。再読込・再確認してから再試行してください`);
        if (this.isAi && prior?.locked !== 1 && current !== "" && !value.startsWith(current) && !Object.hasOwn(before, field)) throw new HttpError(409, "profile_conflict", `profile.${field} の既存値を変更するには profile_before に読取時の文字列が必要です。再読込・再確認してから再試行してください`);
      }
      if (this.isAi && prior?.locked === 1) {
        if (prior.value !== value) throw locked(`profile.${field} は利用者が決めたものなので、変えられません`);
        continue;
      }
      if (prior?.value === value && (this.isAi || prior.locked === 1)) continue;
      tx.put("dir_profiles", { user_id: this.userId, kind, ref_id: id, field, value, source: this.actor.kind, meeting_id: meetingId, updated_at: this.nowIso, locked: this.isAi ? 0 : 1 });
      changed = true;
    }
    return changed;
  }
  private removeProfiles(tx: Tx, kind: "person" | "company", id: string, intoId?: string) {
    for (const r of this.profileRows(kind, id)) {
      const target = intoId ? tx.read("dir_profiles", [this.userId, kind, intoId, r.field]) : null;
      if (target && target.value !== r.value) throw new HttpError(409, "profile_conflict", `プロフィールの ${r.field} が異なります（手動クリアも含む）。両方を保持しました。再読込・再確認し、同じ内容に揃えてから再試行してください`);
      if (this.isAi && r.locked === 1 && !target) throw locked("利用者が決めたプロフィールは、まとめて消す・削除することはできません。残す側にしてください");
      if (intoId && (!target || (r.locked === 1 && target.locked !== 1))) tx.put("dir_profiles", { ...r, ref_id: intoId });
      tx.del("dir_profiles", [this.userId, kind, id, r.field]);
    }
  }
  private selfEmail(): string {
    const r = this.db.prepare("SELECT email FROM users WHERE id = ?").get(this.userId) as { email: string } | undefined;
    return normEmail(r?.email);
  }

  /** 画面・一覧のための全体像（会社・人・会議ごとのひもづけ）。件数は多くても数千なので、まとめて読んで数える */
  private moveEventLinks(tx: Tx, kind: "person" | "company", ref: string, into?: string) {
    const u = this.userId;
    for (const row of this.db.prepare("SELECT * FROM dir_event_links WHERE user_id = ? AND kind = ? AND ref_id = ?").all(u, kind, ref) as Row[]) {
      tx.del("dir_event_links", [u, row.event_key, kind, ref]);
      const kept = into && tx.read("dir_event_links", [u, row.event_key, kind, into]);
      if (into && (!kept || kept.source === "ai")) {
        tx.put("dir_event_links", { ...row, ref_id: into });
      }
    }
  }

  private load() {
    this.ensureIndexed();
    const u = this.userId;
    const companies = this.db.prepare("SELECT * FROM dir_companies WHERE user_id = ?").all(u) as CompanyRow[];
    const people = this.db.prepare("SELECT * FROM dir_people WHERE user_id = ?").all(u) as PersonRow[];
    const domains = this.db.prepare("SELECT domain, company_id FROM dir_company_domains WHERE user_id = ? ORDER BY domain").all(u) as { domain: string; company_id: string }[];
    const emails = this.db.prepare("SELECT email, person_id FROM dir_person_emails WHERE user_id = ? ORDER BY email").all(u) as { email: string; person_id: string }[];
    const mp = this.db.prepare("SELECT meeting_id, person_id, label, source FROM dir_meeting_people WHERE user_id = ?").all(u) as { meeting_id: string; person_id: string; label: string; source: string }[];
    const mc = this.db.prepare("SELECT meeting_id, company_id, source FROM dir_meeting_companies WHERE user_id = ?").all(u) as { meeting_id: string; company_id: string; source: string }[];
    const hidden = this.db.prepare("SELECT meeting_id, kind, ref_id FROM dir_meeting_hidden WHERE user_id = ?").all(u) as { meeting_id: string; kind: string; ref_id: string }[];
    const nameRows = this.db.prepare("SELECT meeting_id, names, sig, reviewed_sig FROM dir_meeting_names WHERE user_id = ?").all(u) as { meeting_id: string; names: string; sig: string; reviewed_sig: string | null }[];
    const namesOf = new Map(nameRows.map((r) => [r.meeting_id, r]));
    const heads = this.db.prepare("SELECT id, json_extract(meta, '$.title') AS title, started_at FROM sync_docs WHERE user_id = ? AND deleted = 0 AND data IS NOT NULL").all(u) as { id: string; title: string | null; started_at: string | null }[];
    const meetings = new Map(heads.map((h) => [h.id, { id: h.id, title: h.title ?? "", startedAt: h.started_at ?? "" }]));
    const cById = new Map(companies.map((c) => [c.id, c]));
    const pById = new Map(people.map((p) => [p.id, p]));
    const hid = new Set(hidden.map((h) => `${h.kind}|${h.meeting_id}|${h.ref_id}`));
    // 予定から引き継いだものは複製しない。記録を別の予定に移したときにも古い相手が残らない。
    const attached = new Set([...mp.map(l => `person|${l.meeting_id}|${l.person_id}`), ...mc.map(l => `company|${l.meeting_id}|${l.company_id}`)]);
    const inherited = this.db.prepare(
      "SELECT e.meeting_id, l.kind, l.ref_id, l.source FROM dir_event_links l JOIN dir_meeting_events e ON e.user_id = l.user_id AND e.event_key = l.event_key WHERE l.user_id = ? AND l.source <> 'excluded'"
    ).all(u) as { meeting_id: string; kind: string; ref_id: string; source: string }[];
    for (const { meeting_id, kind, ref_id, source } of inherited) {
      const key = `${kind}|${meeting_id}|${ref_id}`;
      if (hid.has(key) || attached.has(key)) continue;
      if (kind === "person") mp.push({ meeting_id, person_id: ref_id, label: "", source });
      else mc.push({ meeting_id, company_id: ref_id, source });
    }
    const domainsOf = new Map<string, string[]>();
    for (const d of domains) domainsOf.set(d.company_id, [...(domainsOf.get(d.company_id) ?? []), d.domain]);
    const emailsOf = new Map<string, string[]>();
    for (const e of emails) emailsOf.set(e.person_id, [...(emailsOf.get(e.person_id) ?? []), e.email]);
    // 会議 → 人、会議 → 会社（人の所属から。社内の会社は相手の会社に数えない。手で付けたものは足し、外したものは除く）
    const peopleOfMeeting = new Map<string, { person: PersonRow; label: string; source: string }[]>();
    const meetingsOfPerson = new Map<string, Set<string>>();
    for (const l of mp) {
      const p = pById.get(l.person_id);
      if (!p || !meetings.has(l.meeting_id)) continue;
      peopleOfMeeting.set(l.meeting_id, [...(peopleOfMeeting.get(l.meeting_id) ?? []), { person: p, label: l.label, source: l.source }]);
      if (!meetingsOfPerson.has(p.id)) meetingsOfPerson.set(p.id, new Set());
      meetingsOfPerson.get(p.id)!.add(l.meeting_id);
    }
    const companiesOfMeeting = new Map<string, Map<string, string>>();
    const meetingsOfCompany = new Map<string, Set<string>>();
    const link = (mid: string, cid: string, source: string, own: boolean) => {
      const c = cById.get(cid);
      if (!c || !meetings.has(mid)) return;
      if (!meetingsOfCompany.has(cid)) meetingsOfCompany.set(cid, new Set());
      // 会社のページには、社内の会社でもその人たちの会議を出す。会議の「相手の会社」には、社内・外したものは出さない
      if (!hid.has(`company|${mid}|${cid}`)) meetingsOfCompany.get(cid)!.add(mid);
      if (hid.has(`company|${mid}|${cid}`) || (own && c.kind === "internal")) return;
      if (!companiesOfMeeting.has(mid)) companiesOfMeeting.set(mid, new Map());
      const cur = companiesOfMeeting.get(mid)!;
      if (!cur.has(cid) || source !== "derived") cur.set(cid, source);
    };
    for (const [mid, ps] of peopleOfMeeting) for (const { person } of ps) if (person.company_id) link(mid, person.company_id, "derived", true);
    for (const l of mc) link(l.meeting_id, l.company_id, l.source, false);
    const last = (ids: Set<string> | undefined) => {
      let best: string | null = null;
      for (const id of ids ?? []) {
        const s = meetings.get(id)?.startedAt;
        if (s && (!best || s > best)) best = s;
      }
      return best;
    };
    const self = this.selfEmail();
    const peopleCount = new Map<string, number>();
    for (const p of people) if (p.company_id) peopleCount.set(p.company_id, (peopleCount.get(p.company_id) ?? 0) + 1);
    // load ごとに必要になったときだけ一括取得する。書き込み後の次の load では取り直す。
    let profiles: Map<string, Row[]> | undefined;
    const profileOut = (kind: "person" | "company", id: string): ProfileOut => {
      if (!profiles) {
        profiles = new Map();
        for (const row of this.db.prepare("SELECT * FROM dir_profiles WHERE user_id = ?").all(u) as Row[]) {
          const key = `${row.kind}|${row.ref_id}`;
          const rows = profiles.get(key) ?? [];
          rows.push(row);
          profiles.set(key, rows);
        }
      }
      return this.profileOut(profiles.get(`${kind}|${id}`) ?? []);
    };
    const companyOut = (c: CompanyRow): CompanyOut => ({
      ...profileOut("company", c.id), id: c.id, name: c.name, kind: c.kind === "internal" ? "internal" : "external", domains: domainsOf.get(c.id) ?? [], note: c.note, nameLocked: c.name_locked === 1, createdBy: c.created_by,
      people: peopleCount.get(c.id) ?? 0, meetings: meetingsOfCompany.get(c.id)?.size ?? 0, lastMeetingAt: last(meetingsOfCompany.get(c.id)), updatedAt: c.updated_at,
    });
    const personOut = (p: PersonRow): PersonOut => ({
      ...profileOut("person", p.id), id: p.id, name: p.name, emails: emailsOf.get(p.id) ?? [], companyId: p.company_id && cById.has(p.company_id) ? p.company_id : null, companyName: (p.company_id && cById.get(p.company_id)?.name) || null,
      title: p.title, note: p.note, nameLocked: p.name_locked === 1, companyLocked: p.company_locked === 1, createdBy: p.created_by, self: !!self && (emailsOf.get(p.id) ?? []).includes(self),
      meetings: meetingsOfPerson.get(p.id)?.size ?? 0, lastMeetingAt: last(meetingsOfPerson.get(p.id)), updatedAt: p.updated_at,
    });
    return { namesOf, companies, people, meetings, cById, pById, peopleOfMeeting, companiesOfMeeting, meetingsOfCompany, meetingsOfPerson, companyOut, personOut };
  }

  private sortMeetings(ids: Iterable<string>, meetings: Map<string, MeetingHead>): MeetingHead[] {
    return [...ids].map((id) => meetings.get(id)).filter((m): m is MeetingHead => !!m).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  overview() {
    const s = this.load();
    const byRecent = <T extends { lastMeetingAt: string | null; name: string }>(a: T, b: T) => (b.lastMeetingAt ?? "").localeCompare(a.lastMeetingAt ?? "") || a.name.localeCompare(b.name, "ja");
    return {
      companies: s.companies.map(s.companyOut).sort(byRecent),
      people: s.people.map(s.personOut).sort(byRecent),
      unlinked: this.unlinked({ limit: 1 }, s).total,
      meetings: s.meetings.size,
      pending: this.pending,
    };
  }

  /** 一覧の件数だけ（タブの数字用）。全件の中身は返さない */
  counts() {
    const s = this.load();
    return { companies: s.companies.length, people: s.people.length, unlinked: this.unlinked({ limit: 1 }, s).total, meetings: s.meetings.size, pending: this.pending };
  }

  listCompanies(q: string, limit: number, offset: number) {
    const s = this.load();
    const k = companyKey(q), raw = q.trim().toLowerCase(), words = searchWords(q);
    const all = s.companies.map(s.companyOut).filter((c) => !raw || (k && c.name && companyKey(c.name).includes(k)) || c.name.toLowerCase().includes(raw) || c.domains.some((d) => d.includes(raw))
      || matchesAll(words, [c.name, ...c.domains, c.note, ...Object.values(c.profile ?? {})]));
    all.sort((a, b) => (b.lastMeetingAt ?? "").localeCompare(a.lastMeetingAt ?? "") || a.name.localeCompare(b.name, "ja"));
    return { total: all.length, companies: all.slice(offset, offset + limit) };
  }
  listPeople(o: { q?: string; companyId?: string; noCompany?: boolean; limit: number; offset: number }) {
    const s = this.load();
    const raw = (o.q ?? "").trim().toLowerCase(), k = personKey(o.q ?? ""), words = searchWords(o.q ?? "");
    const all = s.people.map(s.personOut).filter((p) => {
      if (o.companyId && p.companyId !== o.companyId) return false;
      if (o.noCompany && p.companyId) return false;
      return !raw || (k && personKey(p.name).includes(k)) || p.emails.some((e) => e.includes(raw)) || (p.companyName ?? "").toLowerCase().includes(raw)
        || matchesAll(words, [p.name, p.companyName ?? "", p.title, ...p.emails, p.note, ...Object.values(p.profile ?? {})]);
    });
    all.sort((a, b) => (b.lastMeetingAt ?? "").localeCompare(a.lastMeetingAt ?? "") || a.name.localeCompare(b.name, "ja"));
    return { total: all.length, people: all.slice(o.offset, o.offset + o.limit) };
  }
  /** 予定の参加者のメールアドレスに合う人（予定に人を足すときのおすすめ） */
  suggestPeople(v: unknown) {
    const emails = cleanEmails(((v ?? {}) as Record<string, unknown>).emails);
    if (!emails.length) return { suggestions: [] };
    const s = this.load();
    const ids = new Set<string>();
    for (const e of emails) {
      const r = this.db.prepare("SELECT person_id FROM dir_person_emails WHERE user_id = ? AND email = ?").get(this.userId, e) as { person_id: string } | undefined;
      if (r && s.pById.has(r.person_id)) ids.add(r.person_id);
    }
    return { suggestions: [...ids].map((id) => ({ person: s.personOut(s.pById.get(id)!), reason: "予定の参加者" })) };
  }
  /** 人の会社を選ぶときのおすすめ。メールのドメインが合う会社、その人が出た会議の相手の会社、一緒に出た人の会社の順に、理由を付けて返す */
  suggestCompanies(v: unknown) {
    const x = (v ?? {}) as Record<string, unknown>;
    const s = this.load();
    const personId = typeof x.personId === "string" && x.personId ? x.personId : null;
    const p = personId ? this.person(personId) : null;
    const emails = new Set<string>(cleanEmails(x.emails));
    if (p) for (const e of this.db.prepare("SELECT email FROM dir_person_emails WHERE user_id = ? AND person_id = ?").all(this.userId, p.id) as { email: string }[]) emails.add(e.email);
    const score = new Map<string, { score: number; reasons: string[] }>();
    const add = (cid: string | null, n: number, reason: string) => {
      if (!cid || !s.cById.has(cid) || cid === p?.company_id) return;
      const cur = score.get(cid) ?? { score: 0, reasons: [] };
      cur.score += n;
      if (!cur.reasons.includes(reason)) cur.reasons.push(reason);
      score.set(cid, cur);
    };
    for (const e of emails) {
      const d = domainOf(e);
      if (FREE_MAIL.has(d)) continue;
      const r = this.db.prepare("SELECT company_id FROM dir_company_domains WHERE user_id = ? AND domain = ?").get(this.userId, d) as { company_id: string } | undefined;
      add(r?.company_id ?? null, 1000, `メールのドメイン（${d}）`);
    }
    if (p) {
      const inMeeting = new Map<string, number>(), withPeople = new Map<string, number>();
      for (const mid of s.meetingsOfPerson.get(p.id) ?? []) {
        for (const cid of s.companiesOfMeeting.get(mid)?.keys() ?? []) inMeeting.set(cid, (inMeeting.get(cid) ?? 0) + 1);
        for (const { person } of s.peopleOfMeeting.get(mid) ?? []) if (person.id !== p.id && person.company_id) withPeople.set(person.company_id, (withPeople.get(person.company_id) ?? 0) + 1);
      }
      for (const [cid, n] of inMeeting) add(cid, 10 * n, `この人の会議の相手（${n} 回）`);
      for (const [cid, n] of withPeople) if (!inMeeting.has(cid)) add(cid, n, `一緒に出た人の会社（${n} 回）`);
    }
    const out = [...score.entries()]
      .filter(([cid]) => s.cById.get(cid)?.kind !== "internal" || score.get(cid)!.score >= 1000)
      .sort((a, b) => b[1].score - a[1].score || s.cById.get(a[0])!.name.localeCompare(s.cById.get(b[0])!.name, "ja"))
      .slice(0, 5)
      .map(([cid, r]) => ({ company: s.companyOut(s.cById.get(cid)!), reason: r.reasons.join("・") }));
    return { suggestions: out };
  }
  getCompany(id: string) {
    const s = this.load();
    const c = this.company(id);
    return {
      company: s.companyOut(c),
      people: s.people.filter((p) => p.company_id === id).map(s.personOut).sort((a, b) => (b.lastMeetingAt ?? "").localeCompare(a.lastMeetingAt ?? "") || a.name.localeCompare(b.name, "ja")),
      meetings: this.sortMeetings(s.meetingsOfCompany.get(id) ?? [], s.meetings),
    };
  }
  getPerson(id: string) {
    const s = this.load();
    const p = this.person(id);
    return { person: s.personOut(p), meetings: this.sortMeetings(s.meetingsOfPerson.get(id) ?? [], s.meetings) };
  }

  private namesRow(meetingId: string, pre?: Map<string, { names: string; sig: string; reviewed_sig: string | null }>): { names: NameEntry[]; sig: string; reviewed_sig: string | null } {
    const r = pre ? pre.get(meetingId) : (this.db.prepare("SELECT names, sig, reviewed_sig FROM dir_meeting_names WHERE user_id = ? AND meeting_id = ?").get(this.userId, meetingId) as { names: string; sig: string; reviewed_sig: string | null } | undefined);
    if (!r) return { names: [], sig: "", reviewed_sig: null };
    try {
      return { names: JSON.parse(r.names) as NameEntry[], sig: r.sig, reviewed_sig: r.reviewed_sig };
    } catch {
      return { names: [], sig: r.sig, reviewed_sig: r.reviewed_sig };
    }
  }

  /** 会議 1 件のひもづけ。unresolved：メールアドレスがなく、まだだれにもつないでいない名前 */
  private meetingView(m: MeetingHead, s: ReturnType<Directory["load"]>) {
    const nr = this.namesRow(m.id, s.namesOf);
    const linked = s.peopleOfMeeting.get(m.id) ?? [];
    const keys = new Set(linked.flatMap((l) => [personKey(l.person.name), l.label ? personKey(l.label) : ""]).filter(Boolean));
    const unresolved = nr.names.filter((n) => !n.email && !keys.has(personKey(n.name))).map((n) => ({ name: n.name, kind: n.kind }));
    const people = linked.map((l) => ({ ...s.personOut(l.person), label: l.label, source: l.source })).sort((a, b) => a.name.localeCompare(b.name, "ja"));
    const companies = [...(s.companiesOfMeeting.get(m.id) ?? new Map<string, string>())].map(([cid, source]) => ({ ...s.companyOut(s.cById.get(cid)!), source })).sort((a, b) => a.name.localeCompare(b.name, "ja"));
    const noCompany = people.filter((p) => !p.companyId && !p.self).map((p) => ({ id: p.id, name: p.name, emails: p.emails }));
    const reviewed = !!nr.reviewed_sig && nr.reviewed_sig === nr.sig;
    const needs = !reviewed && (unresolved.length > 0 || noCompany.length > 0 || (people.length === 0 && companies.length === 0));
    return { id: m.id, title: m.title, startedAt: m.startedAt, people, companies, unresolved, noCompany, reviewed, needs };
  }
  getMeeting(meetingId: string) {
    const s = this.load();
    return this.meetingView(this.meetingHead(meetingId), s);
  }
  /** 会議の一覧・検索の絞り込み用：会議 → 相手の会社の名前、人の id */
  meetingIndex() {
    const s = this.load();
    const out: Record<string, { companies: { id: string; name: string }[]; people: string[] }> = {};
    for (const id of s.meetings.keys()) {
      const cs = [...(s.companiesOfMeeting.get(id) ?? new Map<string, string>()).keys()].map((cid) => ({ id: cid, name: s.cById.get(cid)!.name }));
      const ps = (s.peopleOfMeeting.get(id) ?? []).map((l) => l.person.id);
      if (cs.length || ps.length) out[id] = { companies: cs, people: ps };
    }
    return out;
  }
  /** まだ整理していない会議（新しい順） */
  unlinked(o: { limit?: number; offset?: number; from?: number; to?: number }, loaded?: ReturnType<Directory["load"]>) {
    const s = loaded ?? this.load();
    const all = this.sortMeetings(s.meetings.keys(), s.meetings)
      .filter((m) => {
        const t = Date.parse(m.startedAt);
        return (o.from === undefined || t >= o.from) && (o.to === undefined || t < o.to);
      })
      .map((m) => this.meetingView(m, s))
      .filter((v) => v.needs);
    const offset = o.offset ?? 0;
    return { total: all.length, meetings: all.slice(offset, offset + (o.limit ?? 20)) };
  }

  // ---------- 自動：メールアドレスで人につなぐ ----------
  private indexEvent(meetingId: string, event: unknown) {
    rawPut(this.db, "dir_meeting_events", { user_id: this.userId, meeting_id: meetingId, event_key: eventKey(event) });
  }
  /** 会議の文書を置いた・書き換えたときに呼ぶ */
  indexDoc(meetingId: string, doc: unknown) {
    this.indexEvent(meetingId, (doc as { calendarEvent?: unknown } | null)?.calendarEvent);
    const names = namesOfDoc(doc);
    const cur = this.db.prepare("SELECT reviewed_sig, reviewed_at FROM dir_meeting_names WHERE user_id = ? AND meeting_id = ?").get(this.userId, meetingId) as { reviewed_sig: string | null; reviewed_at: string | null } | undefined;
    rawPut(this.db, "dir_meeting_names", { user_id: this.userId, meeting_id: meetingId, names: JSON.stringify(names), sig: sigOf(names), reviewed_sig: cur?.reviewed_sig ?? null, reviewed_at: cur?.reviewed_at ?? null });
    this.autoLink(meetingId, names);
  }
  /** 会議を消したとき */
  forgetMeeting(meetingId: string) {
    for (const t of ["dir_meeting_people", "dir_meeting_companies", "dir_meeting_hidden", "dir_meeting_names", "dir_meeting_events"]) this.db.prepare(`DELETE FROM ${t} WHERE user_id = ? AND meeting_id = ?`).run(this.userId, meetingId);
  }
  private companyOfDomain(email: string): string | null {
    const r = this.db.prepare("SELECT company_id FROM dir_company_domains WHERE user_id = ? AND domain = ?").get(this.userId, domainOf(email)) as { company_id: string } | undefined;
    return r?.company_id ?? null;
  }
  private autoLink(meetingId: string, names: NameEntry[]) {
    const u = this.userId;
    const want = new Set<string>();
    for (const n of names) {
      if (!n.email) continue;
      let pid = (this.db.prepare("SELECT person_id FROM dir_person_emails WHERE user_id = ? AND email = ?").get(u, n.email) as { person_id: string } | undefined)?.person_id;
      if (pid) {
        // 名前がメールアドレスのままの人に、予定から名前が分かったら入れる（直すのは AI・手作業。ここでは空欄を埋めるだけ）
        const p = this.db.prepare("SELECT name, name_locked FROM dir_people WHERE id = ?").get(pid) as { name: string; name_locked: number } | undefined;
        if (p && p.name_locked !== 1 && p.name.includes("@") && !n.name.includes("@")) this.db.prepare("UPDATE dir_people SET name = ?, name_key = ?, updated_at = ? WHERE id = ?").run(n.name, personKey(n.name), this.nowIso, pid);
      } else {
        pid = newId("p");
        rawPut(this.db, "dir_people", { id: pid, user_id: u, name: n.name, name_key: personKey(n.name), company_id: this.companyOfDomain(n.email), title: "", note: "", name_locked: 0, company_locked: 0, created_by: "auto", created_at: this.nowIso, updated_at: this.nowIso });
        rawPut(this.db, "dir_person_emails", { user_id: u, email: n.email, person_id: pid });
      }
      want.add(pid);
      const hiddenRow = this.db.prepare("SELECT 1 FROM dir_meeting_hidden WHERE user_id = ? AND meeting_id = ? AND kind = 'person' AND ref_id = ?").get(u, meetingId, pid);
      const linked = this.db.prepare("SELECT 1 FROM dir_meeting_people WHERE user_id = ? AND meeting_id = ? AND person_id = ?").get(u, meetingId, pid);
      if (!hiddenRow && !linked) rawPut(this.db, "dir_meeting_people", { user_id: u, meeting_id: meetingId, person_id: pid, label: n.name, source: "auto", at: this.nowIso });
    }
    // 参加者から外れた人の、自動のひもづけは外す（手・AI が付けたものは残す）
    const autos = this.db.prepare("SELECT person_id FROM dir_meeting_people WHERE user_id = ? AND meeting_id = ? AND source = 'auto'").all(u, meetingId) as { person_id: string }[];
    for (const a of autos) if (!want.has(a.person_id)) rawDel(this.db, "dir_meeting_people", [u, meetingId, a.person_id]);
  }
  /** メールアドレスの持ち主が変わったとき、そのアドレスが出てくる会議をつなぎ直す */
  private relinkEmails(emails: Iterable<string>) {
    const mids = new Set<string>();
    for (const e of new Set(emails)) {
      const rows = this.db.prepare("SELECT meeting_id FROM dir_meeting_names WHERE user_id = ? AND instr(names, ?) > 0").all(this.userId, JSON.stringify(e)) as { meeting_id: string }[];
      for (const r of rows) mids.add(r.meeting_id);
    }
    for (const mid of mids) this.autoLink(mid, this.namesRow(mid).names);
  }
  /** これまでの会議を、いちど目録に入れる（まだ入っていない会議だけ。文書は 1 件ずつ読む） */
  ensureIndexed() {
    // 旧版で目録に入った会議だけを分割して補完。本文は取り出さず、予定なしも目録に残す。
    const old = this.db.prepare(
      "SELECT n.meeting_id, CASE WHEN json_valid(s.data) AND length(CAST(s.data AS BLOB)) <= 1900000 THEN substr(json_extract(s.data, '$.calendarEvent'), 1, 16384) END AS event FROM dir_meeting_names n JOIN sync_docs s ON s.id = n.meeting_id AND s.user_id = n.user_id LEFT JOIN dir_meeting_events e ON e.user_id = n.user_id AND e.meeting_id = n.meeting_id WHERE n.user_id = ? AND e.meeting_id IS NULL AND s.deleted = 0 AND s.data IS NOT NULL LIMIT ?"
    ).all(this.userId, INDEX_BATCH + 1) as { meeting_id: string; event: string | null }[];
    for (const row of old.slice(0, INDEX_BATCH)) {
      let value: unknown = null;
      if (typeof row.event === "string" && row.event.startsWith("{")) {
        try { value = JSON.parse(row.event); } catch { /* 不正な予定には結ばない */ }
      }
      this.indexEvent(row.meeting_id, value);
    }
    const missing = this.db
      .prepare("SELECT s.id FROM sync_docs s LEFT JOIN dir_meeting_names n ON n.user_id = s.user_id AND n.meeting_id = s.id WHERE s.user_id = ? AND s.deleted = 0 AND s.data IS NOT NULL AND n.meeting_id IS NULL")
      .all(this.userId) as { id: string }[];
    this.pending = Math.max(0, missing.length - INDEX_BATCH) + Math.max(0, old.length - INDEX_BATCH);
    const get = this.db.prepare("SELECT data FROM sync_docs WHERE id = ?");
    for (const { id } of missing.slice(0, INDEX_BATCH)) {
      const r = get.get(id) as { data: string | null } | undefined;
      let doc: unknown = {};
      try {
        doc = r?.data ? JSON.parse(r.data) : {};
      } catch {
        /* 壊れた文書は、名前なしで目録に入れる */
      }
      this.indexDoc(id, doc);
    }
  }

  // ---------- 書く ----------
  private tx() {
    this.cur = new Tx(this.db);
    return this.cur;
  }
  private done(tx: Tx, op: string, summary: string): number | null {
    this.cur = null;
    return tx.commit(this.userId, this.actor, op, summary, this.nowIso);
  }
  /** AI は、利用者が予定や会議で付けた・外したものがある人・会社を消せない（消すと、その決定も消える） */
  private userDecided(kind: "person" | "company", id: string): boolean {
    const u = this.userId;
    const t = kind === "person" ? "dir_meeting_people" : "dir_meeting_companies", col = kind === "person" ? "person_id" : "company_id";
    return !!this.db.prepare("SELECT 1 FROM dir_event_links WHERE user_id = ? AND kind = ? AND ref_id = ? AND source IN ('user','excluded') LIMIT 1").get(u, kind, id)
      || !!this.db.prepare(`SELECT 1 FROM ${t} WHERE user_id = ? AND ${col} = ? AND source = 'user' LIMIT 1`).get(u, id) || !!this.db.prepare("SELECT 1 FROM dir_meeting_hidden WHERE user_id = ? AND kind = ? AND ref_id = ? AND by = 'user' LIMIT 1").get(u, kind, id);
  }
  /** まとめるとき：外した印を、残す側へ移す（残す側がその会議に付いていれば、印は要らない） */
  private moveHidden(tx: Tx, kind: "person" | "company", fromId: string, intoId: string) {
    const u = this.userId;
    for (const h of this.db.prepare("SELECT * FROM dir_meeting_hidden WHERE user_id = ? AND kind = ? AND ref_id = ?").all(u, kind, fromId) as Row[]) {
      tx.del("dir_meeting_hidden", [u, h.meeting_id, kind, fromId]);
      const linked = tx.read(kind === "person" ? "dir_meeting_people" : "dir_meeting_companies", [u, h.meeting_id, intoId]);
      if (!linked && !tx.read("dir_meeting_hidden", [u, h.meeting_id, kind, intoId])) tx.put("dir_meeting_hidden", { ...h, ref_id: intoId });
    }
  }
  private get isAi() {
    return this.actor.kind === "ai";
  }
  private sameCompany(name: string, exceptId?: string): CompanyRow | undefined {
    const k = companyKey(name);
    return (this.db.prepare("SELECT * FROM dir_companies WHERE user_id = ? AND name_key = ?").all(this.userId, k) as CompanyRow[]).find((c) => c.id !== exceptId);
  }
  /** ドメインを会社に付ける。そのドメインのメールアドレスの人で、まだ会社がない人はその会社に入れる */
  private setDomains(tx: Tx, companyId: string, add: string[], remove: string[]) {
    const u = this.userId;
    for (const d of remove) {
      const cur = tx.read("dir_company_domains", [u, d]);
      if (cur && cur.company_id === companyId) tx.del("dir_company_domains", [u, d]);
    }
    for (const d of add) {
      const cur = tx.read("dir_company_domains", [u, d]);
      if (cur && cur.company_id !== companyId) {
        const other = this.db.prepare("SELECT name FROM dir_companies WHERE id = ?").get(cur.company_id as string) as { name: string } | undefined;
        throw new HttpError(409, "domain_taken", `ドメイン ${d} は、すでに「${other?.name ?? "別の会社"}」（id: ${cur.company_id}）に付いています。同じ会社なら、まとめてください`);
      }
      tx.put("dir_company_domains", { user_id: u, domain: d, company_id: companyId });
      const rows = this.db
        .prepare("SELECT DISTINCT p.* FROM dir_people p JOIN dir_person_emails e ON e.person_id = p.id WHERE p.user_id = ? AND p.company_id IS NULL AND p.company_locked = 0 AND e.email LIKE ?")
        .all(u, `%@${d}`) as PersonRow[];
      for (const p of rows) tx.put("dir_people", { ...p, company_id: companyId, updated_at: this.nowIso } as unknown as Row);
    }
  }

  createCompany(input: { name?: unknown; domains?: unknown; kind?: unknown; note?: unknown; allowDuplicate?: unknown } & ProfileInput) {
    const name = cleanName(input.name, "会社");
    const domains = cleanDomains(input.domains);
    const dup = this.sameCompany(name);
    if (dup && input.allowDuplicate !== true) throw new HttpError(409, "duplicate", `同じ会社と思われる「${dup.name}」（id: ${dup.id}）がすでにあります。それを使うか、名前を直してください`);
    const id = newId("c");
    const tx = this.tx();
    tx.put("dir_companies", { id, user_id: this.userId, name, name_key: companyKey(name), kind: input.kind === "internal" ? "internal" : "external", note: cleanNote(input.note), name_locked: this.isAi ? 0 : 1, created_by: this.actor.kind, created_at: this.nowIso, updated_at: this.nowIso });
    this.setProfile(tx, "company", id, input);
    this.setDomains(tx, id, domains, []);
    const logId = this.done(tx, "create_company", `会社「${name}」を作った${domains.length ? `（${domains.join("、")}）` : ""}`);
    return { ...this.getCompany(id), logId };
  }

  updateCompany(id: string, input: { name?: unknown; kind?: unknown; note?: unknown; domains?: unknown; addDomains?: unknown; removeDomains?: unknown; nameLocked?: unknown } & ProfileInput) {
    const c = this.company(id);
    const next = { ...c };
    const changes: string[] = [];
    if (input.name !== undefined) {
      const name = cleanName(input.name, "会社");
      if (name !== c.name) {
        if (this.isAi && c.name_locked === 1) throw locked(`「${c.name}」の名前は利用者が決めたものなので、変えられません`);
        const dup = this.sameCompany(name, id);
        if (dup) throw new HttpError(409, "duplicate", `同じ会社と思われる「${dup.name}」（id: ${dup.id}）がすでにあります。同じ会社なら、まとめてください`);
        next.name = name;
        next.name_key = companyKey(name);
        if (!this.isAi) next.name_locked = 1;
        changes.push(`名前「${c.name}」→「${name}」`);
      }
    }
    if (input.kind !== undefined) {
      const kind = input.kind === "internal" ? "internal" : "external";
      if (kind !== c.kind) {
        next.kind = kind;
        changes.push(kind === "internal" ? "社内にした" : "社外にした");
      }
    }
    if (input.note !== undefined && cleanNote(input.note) !== c.note) {
      next.note = cleanNote(input.note);
      changes.push("メモ");
    }
    if (typeof input.nameLocked === "boolean" && !this.isAi && (input.nameLocked ? 1 : 0) !== next.name_locked) {
      next.name_locked = input.nameLocked ? 1 : 0;
      changes.push(input.nameLocked ? "名前を AI が変えないようにした" : "名前を AI が変えてよいことにした");
    }
    const cur = (this.db.prepare("SELECT domain FROM dir_company_domains WHERE user_id = ? AND company_id = ?").all(this.userId, id) as { domain: string }[]).map((d) => d.domain);
    let add = cleanDomains(input.addDomains), remove = cleanDomains(input.removeDomains);
    if (input.domains !== undefined) {
      const want = cleanDomains(input.domains);
      add = want.filter((d) => !cur.includes(d));
      remove = cur.filter((d) => !want.includes(d));
    } else {
      add = add.filter((d) => !cur.includes(d));
      remove = remove.filter((d) => cur.includes(d));
    }
    if (add.length) changes.push(`ドメイン ${add.join("、")} を足した`);
    if (remove.length) changes.push(`ドメイン ${remove.join("、")} を外した`);
    const tx = this.tx();
    if (this.setProfile(tx, "company", id, input)) changes.push("プロフィール");
    if (!changes.length) return { ...this.getCompany(id), logId: null };
    tx.put("dir_companies", { ...next, updated_at: this.nowIso } as unknown as Row);
    this.setDomains(tx, id, add, remove);
    const logId = this.done(tx, "update_company", `会社「${next.name}」：${changes.join("・")}`);
    return { ...this.getCompany(id), logId };
  }

  /** from を into にまとめる（人・ドメイン・会議のひもづけを引き継ぎ、from は消す） */
  mergeCompanies(intoId: string, fromIds: string[]) {
    const into = this.company(intoId);
    const froms = [...new Set(fromIds)].filter((x) => x !== intoId).map((x) => this.company(x));
    if (!froms.length) throw bad("まとめる相手の会社（別の id）を指定してください");
    const keepC = this.isAi ? froms.find((f) => f.name_locked === 1 || f.created_by === "user") : undefined;
    if (keepC) throw locked(`「${keepC.name}」（id: ${keepC.id}）は利用者が作った・直した会社なので、まとめて消すことはできません。そちらを残す側（keep_id）にしてください`);
    const u = this.userId;
    const tx = this.tx();
    for (const f of froms) {
      for (const p of this.db.prepare("SELECT * FROM dir_people WHERE user_id = ? AND company_id = ?").all(u, f.id) as PersonRow[]) tx.put("dir_people", { ...p, company_id: intoId, updated_at: this.nowIso } as unknown as Row);
      for (const d of this.db.prepare("SELECT * FROM dir_company_domains WHERE user_id = ? AND company_id = ?").all(u, f.id) as Row[]) tx.put("dir_company_domains", { ...d, company_id: intoId });
      for (const l of this.db.prepare("SELECT * FROM dir_meeting_companies WHERE user_id = ? AND company_id = ?").all(u, f.id) as Row[]) {
        tx.del("dir_meeting_companies", [u, l.meeting_id, f.id]);
        if (!tx.read("dir_meeting_companies", [u, l.meeting_id, intoId])) tx.put("dir_meeting_companies", { ...l, company_id: intoId });
      }
      this.moveHidden(tx, "company", f.id, intoId);
      this.removeProfiles(tx, "company", f.id, intoId);
      this.moveEventLinks(tx, "company", f.id, intoId);
      tx.del("dir_companies", [f.id]);
    }
    // まとめた先にメモがなければ、まとめられた側のメモを残す
    const notes = [into.note, ...froms.map((f) => f.note)].filter(Boolean);
    tx.put("dir_companies", { ...into, note: notes.join("\n").slice(0, NOTE_MAX), kind: into.kind, updated_at: this.nowIso } as unknown as Row);
    const logId = this.done(tx, "merge_companies", `会社${froms.map((f) => `「${f.name}」`).join("")}を「${into.name}」にまとめた`);
    return { ...this.getCompany(intoId), logId };
  }

  deleteCompany(id: string) {
    const c = this.company(id);
    if (this.isAi && (c.name_locked === 1 || c.created_by === "user")) throw locked(`「${c.name}」は利用者が作った・直した会社なので、消せません`);
    const u = this.userId;
    if (this.isAi && (this.userDecided("company", id) || this.db.prepare("SELECT 1 FROM dir_people WHERE user_id = ? AND company_id = ? AND company_locked = 1 LIMIT 1").get(u, id))) throw locked(`「${c.name}」には、利用者が決めたこと（所属・会議とのひもづけ）があるので、消せません`);
    const tx = this.tx();
    for (const p of this.db.prepare("SELECT * FROM dir_people WHERE user_id = ? AND company_id = ?").all(u, id) as PersonRow[]) tx.put("dir_people", { ...p, company_id: null, updated_at: this.nowIso } as unknown as Row);
    for (const d of this.db.prepare("SELECT domain FROM dir_company_domains WHERE user_id = ? AND company_id = ?").all(u, id) as { domain: string }[]) tx.del("dir_company_domains", [u, d.domain]);
    for (const l of this.db.prepare("SELECT meeting_id FROM dir_meeting_companies WHERE user_id = ? AND company_id = ?").all(u, id) as { meeting_id: string }[]) tx.del("dir_meeting_companies", [u, l.meeting_id, id]);
    for (const h of this.db.prepare("SELECT meeting_id FROM dir_meeting_hidden WHERE user_id = ? AND kind = 'company' AND ref_id = ?").all(u, id) as { meeting_id: string }[]) tx.del("dir_meeting_hidden", [u, h.meeting_id, "company", id]);
    this.removeProfiles(tx, "company", id);
    this.moveEventLinks(tx, "company", id);
    tx.del("dir_companies", [id]);
    return { ok: true, logId: this.done(tx, "delete_company", `会社「${c.name}」を消した（所属していた人は、会社なしになる）`) };
  }

  private setEmails(tx: Tx, personId: string, add: string[], remove: string[]) {
    const u = this.userId;
    for (const e of remove) {
      const cur = tx.read("dir_person_emails", [u, e]);
      if (cur && cur.person_id === personId) tx.del("dir_person_emails", [u, e]);
    }
    for (const e of add) {
      const cur = tx.read("dir_person_emails", [u, e]);
      if (cur && cur.person_id !== personId) {
        const other = this.db.prepare("SELECT name FROM dir_people WHERE id = ?").get(cur.person_id as string) as { name: string } | undefined;
        throw new HttpError(409, "email_taken", `${e} は、すでに「${other?.name ?? "別の人"}」（id: ${cur.person_id}）のメールアドレスです。同じ人なら、まとめてください`);
      }
      tx.put("dir_person_emails", { user_id: u, email: e, person_id: personId });
    }
  }

  createPerson(input: { name?: unknown; emails?: unknown; companyId?: unknown; title?: unknown; note?: unknown } & ProfileInput) {
    const emails = cleanEmails(input.emails);
    const name = cleanName(input.name ?? emails[0], "人");
    let companyId = typeof input.companyId === "string" && input.companyId ? this.company(input.companyId).id : null;
    if (!companyId) for (const e of emails) companyId = companyId ?? this.companyOfDomain(e);
    const id = newId("p");
    const tx = this.tx();
    tx.put("dir_people", { id, user_id: this.userId, name, name_key: personKey(name), company_id: companyId, title: cleanNote(input.title).slice(0, NAME_MAX), note: cleanNote(input.note), name_locked: this.isAi ? 0 : 1, company_locked: !this.isAi && typeof input.companyId === "string" && input.companyId ? 1 : 0, created_by: this.actor.kind, created_at: this.nowIso, updated_at: this.nowIso });
    this.setProfile(tx, "person", id, input);
    this.setEmails(tx, id, emails, []);
    const logId = this.done(tx, "create_person", `人「${name}」を作った${emails.length ? `（${emails.join("、")}）` : ""}`);
    this.relinkEmails(emails);
    return { ...this.getPerson(id), logId };
  }

  updatePerson(id: string, input: { name?: unknown; companyId?: unknown; title?: unknown; note?: unknown; emails?: unknown; addEmails?: unknown; removeEmails?: unknown; nameLocked?: unknown; companyLocked?: unknown } & ProfileInput) {
    const p = this.person(id);
    const next = { ...p };
    const changes: string[] = [];
    if (input.name !== undefined) {
      const name = cleanName(input.name, "人");
      if (name !== p.name) {
        if (this.isAi && p.name_locked === 1) throw locked(`「${p.name}」の名前は利用者が決めたものなので、変えられません`);
        next.name = name;
        next.name_key = personKey(name);
        if (!this.isAi) next.name_locked = 1;
        changes.push(`名前「${p.name}」→「${name}」`);
      }
    }
    if (input.companyId !== undefined) {
      const cid = typeof input.companyId === "string" && input.companyId ? this.company(input.companyId).id : null;
      if (cid !== p.company_id) {
        if (this.isAi && p.company_locked === 1) throw locked(`「${p.name}」の会社は利用者が決めたものなので、変えられません`);
        next.company_id = cid;
        if (!this.isAi) next.company_locked = 1;
        changes.push(cid ? `会社を「${this.company(cid).name}」にした` : "会社を外した");
      }
    }
    if (input.title !== undefined && cleanNote(input.title).slice(0, NAME_MAX) !== p.title) {
      next.title = cleanNote(input.title).slice(0, NAME_MAX);
      changes.push("肩書き");
    }
    if (input.note !== undefined && cleanNote(input.note) !== p.note) {
      next.note = cleanNote(input.note);
      changes.push("メモ");
    }
    if (!this.isAi) {
      if (typeof input.nameLocked === "boolean" && (input.nameLocked ? 1 : 0) !== next.name_locked) {
        next.name_locked = input.nameLocked ? 1 : 0;
        changes.push(input.nameLocked ? "名前を AI が変えないようにした" : "名前を AI が変えてよいことにした");
      }
      if (typeof input.companyLocked === "boolean" && (input.companyLocked ? 1 : 0) !== next.company_locked) {
        next.company_locked = input.companyLocked ? 1 : 0;
        changes.push(input.companyLocked ? "会社を AI が変えないようにした" : "会社を AI が変えてよいことにした");
      }
    }
    const cur = (this.db.prepare("SELECT email FROM dir_person_emails WHERE user_id = ? AND person_id = ?").all(this.userId, id) as { email: string }[]).map((e) => e.email);
    let add = cleanEmails(input.addEmails), remove = cleanEmails(input.removeEmails);
    if (input.emails !== undefined) {
      const want = cleanEmails(input.emails);
      add = want.filter((e) => !cur.includes(e));
      remove = cur.filter((e) => !want.includes(e));
    } else {
      add = add.filter((e) => !cur.includes(e));
      remove = remove.filter((e) => cur.includes(e));
    }
    if (add.length) changes.push(`${add.join("、")} を足した`);
    if (remove.length) changes.push(`${remove.join("、")} を外した`);
    const tx = this.tx();
    if (this.setProfile(tx, "person", id, input)) changes.push("プロフィール");
    if (!changes.length) return { ...this.getPerson(id), logId: null };
    // メールアドレスを足して会社のドメインに当たれば、会社なしの人はその会社に入れる
    if (!next.company_id && next.company_locked !== 1 && input.companyId === undefined) for (const e of add) next.company_id = next.company_id ?? this.companyOfDomain(e);
    tx.put("dir_people", { ...next, updated_at: this.nowIso } as unknown as Row);
    this.setEmails(tx, id, add, remove);
    const logId = this.done(tx, "update_person", `人「${next.name}」：${changes.join("・")}`);
    this.relinkEmails([...add, ...remove]);
    return { ...this.getPerson(id), logId };
  }

  /** 何人かの会社をまとめて決める（companyId が null なら外す）。利用者が決めた人は飛ばして、その数を返す */
  setPeopleCompany(companyId: string | null, personIds: string[]) {
    const c = companyId ? this.company(companyId) : null;
    if (!personIds.length) throw bad("人の id を指定してください");
    const tx = this.tx();
    let changed = 0;
    const skipped: { id: string; name: string }[] = [];
    for (const pid of personIds) {
      const p = this.person(pid);
      if (p.company_id === (c?.id ?? null)) continue;
      if (this.isAi && p.company_locked === 1) {
        skipped.push({ id: p.id, name: p.name });
        continue;
      }
      tx.put("dir_people", { ...p, company_id: c?.id ?? null, company_locked: this.isAi ? p.company_locked : 1, updated_at: this.nowIso } as unknown as Row);
      changed++;
    }
    const logId = this.done(tx, "set_people_company", c ? `${changed} 人を「${c.name}」に入れた` : `${changed} 人の会社を外した`);
    return { changed, skipped, logId };
  }

  mergePeople(intoId: string, fromIds: string[]) {
    const into = this.person(intoId);
    const froms = [...new Set(fromIds)].filter((x) => x !== intoId).map((x) => this.person(x));
    if (!froms.length) throw bad("まとめる相手の人（別の id）を指定してください");
    const keepP = this.isAi ? froms.find((f) => f.name_locked === 1 || f.company_locked === 1 || f.created_by === "user") : undefined;
    if (keepP) throw locked(`「${keepP.name}」（id: ${keepP.id}）は利用者が作った・直した人なので、まとめて消すことはできません。そちらを残す側（keep_id）にしてください`);
    const u = this.userId;
    const tx = this.tx();
    const next = { ...into };
    for (const f of froms) {
      for (const e of this.db.prepare("SELECT * FROM dir_person_emails WHERE user_id = ? AND person_id = ?").all(u, f.id) as Row[]) tx.put("dir_person_emails", { ...e, person_id: intoId });
      for (const l of this.db.prepare("SELECT * FROM dir_meeting_people WHERE user_id = ? AND person_id = ?").all(u, f.id) as Row[]) {
        tx.del("dir_meeting_people", [u, l.meeting_id, f.id]);
        if (!tx.read("dir_meeting_people", [u, l.meeting_id, intoId])) tx.put("dir_meeting_people", { ...l, person_id: intoId });
      }
      this.moveHidden(tx, "person", f.id, intoId);
      // 残す側にないものだけ、まとめられた側から引き継ぐ（利用者が「会社なし」と決めた人には、AI は会社を入れない）
      if (!next.company_id && f.company_id && !(this.isAi && next.company_locked === 1)) next.company_id = f.company_id;
      if (!next.title && f.title) next.title = f.title;
      if (f.note) next.note = [next.note, f.note].filter(Boolean).join("\n").slice(0, NOTE_MAX);
      // 残す側の名前がメールアドレスのままなら、まとめられた側の名前を使う
      if (next.name.includes("@") && !f.name.includes("@") && next.name_locked !== 1) {
        next.name = f.name;
        next.name_key = f.name_key;
      }
      this.removeProfiles(tx, "person", f.id, intoId);
      this.moveEventLinks(tx, "person", f.id, intoId);
      tx.del("dir_people", [f.id]);
    }
    tx.put("dir_people", { ...next, updated_at: this.nowIso } as unknown as Row);
    const logId = this.done(tx, "merge_people", `人${froms.map((f) => `「${f.name}」`).join("")}を「${next.name}」にまとめた`);
    return { ...this.getPerson(intoId), logId };
  }

  deletePerson(id: string) {
    const p = this.person(id);
    if (this.isAi && (p.name_locked === 1 || p.company_locked === 1 || p.created_by === "user")) throw locked(`「${p.name}」は利用者が作った・直した人なので、消せません`);
    if (this.isAi && this.userDecided("person", id)) throw locked(`「${p.name}」には、利用者が会議に付けた・外した記録があるので、消せません`);
    const u = this.userId;
    const tx = this.tx();
    const emails = (this.db.prepare("SELECT email FROM dir_person_emails WHERE user_id = ? AND person_id = ?").all(u, id) as { email: string }[]).map((e) => e.email);
    for (const e of emails) tx.del("dir_person_emails", [u, e]);
    for (const l of this.db.prepare("SELECT meeting_id FROM dir_meeting_people WHERE user_id = ? AND person_id = ?").all(u, id) as { meeting_id: string }[]) tx.del("dir_meeting_people", [u, l.meeting_id, id]);
    for (const h of this.db.prepare("SELECT meeting_id FROM dir_meeting_hidden WHERE user_id = ? AND kind = 'person' AND ref_id = ?").all(u, id) as { meeting_id: string }[]) tx.del("dir_meeting_hidden", [u, h.meeting_id, "person", id]);
    this.removeProfiles(tx, "person", id);
    this.moveEventLinks(tx, "person", id);
    tx.del("dir_people", [id]);
    return { ok: true, logId: this.done(tx, "delete_person", `人「${p.name}」を消した${emails.length ? "（メールアドレスがまた会議に出てくれば、新しく作られる）" : ""}`) };
  }

  /** 会議に人・会社を付ける。people は { id, label? }（label：その会議での呼ばれ方。メールアドレスのない参加者・話者の名前） */
  linkMeeting(meetingId: string, people: { id: string; label?: string }[], companyIds: string[]) {
    const m = this.meetingHead(meetingId);
    if (!people.length && !companyIds.length) throw bad("付ける人か会社を指定してください");
    const u = this.userId;
    const tx = this.tx();
    const names: string[] = [];
    for (const pl of people) {
      const p = this.person(pl.id);
      const hid = tx.read("dir_meeting_hidden", [u, meetingId, "person", p.id]);
      if (hid && this.isAi && hid.by === "user") throw locked(`「${p.name}」は、利用者がこの会議から外した人なので、付けられません`);
      if (hid) tx.del("dir_meeting_hidden", [u, meetingId, "person", p.id]);
      const cur = tx.read("dir_meeting_people", [u, meetingId, p.id]);
      const label = (pl.label ?? "").trim().slice(0, NAME_MAX);
      if (cur && (!label || cur.label === label)) continue;
      tx.put("dir_meeting_people", { user_id: u, meeting_id: meetingId, person_id: p.id, label: label || ((cur?.label as string) ?? ""), source: cur ? (cur.source as string) : this.actor.kind, at: this.nowIso });
      names.push(p.name);
    }
    for (const cid of companyIds) {
      const c = this.company(cid);
      const hid = tx.read("dir_meeting_hidden", [u, meetingId, "company", c.id]);
      if (hid && this.isAi && hid.by === "user") throw locked(`「${c.name}」は、利用者がこの会議から外した会社なので、付けられません`);
      if (hid) tx.del("dir_meeting_hidden", [u, meetingId, "company", c.id]);
      if (!tx.read("dir_meeting_companies", [u, meetingId, c.id])) tx.put("dir_meeting_companies", { user_id: u, meeting_id: meetingId, company_id: c.id, source: this.actor.kind, at: this.nowIso });
      names.push(c.name);
    }
    const logId = this.done(tx, "link_meeting", `会議「${m.title}」に ${names.join("、")} を付けた`);
    return { ...this.getMeeting(meetingId), logId };
  }

  getEventLinks(event: unknown) {
    const key = requireEventKey(event);
    const refs = this.db.prepare("SELECT kind, ref_id, source FROM dir_event_links WHERE user_id = ? AND event_key = ? AND source <> 'excluded' ORDER BY at, ref_id")
      .all(this.userId, key) as { kind: string; ref_id: string; source: string }[];
    // 空の予定を開くだけでは、会議や連絡先の一覧を読み込まない。
    if (!refs.length) return { people: [], companies: [] };
    const s = this.load();
    const people = refs.flatMap(({ kind, ref_id, source }) => {
      const p = kind === "person" && s.pById.get(ref_id);
      return p ? [{ ...s.personOut(p), source }] : [];
    });
    const companies = refs.flatMap(({ kind, ref_id, source }) => {
      const c = kind === "company" && s.cById.get(ref_id);
      return c ? [{ ...s.companyOut(c), source }] : [];
    });
    return { people, companies };
  }

  changeEventLinks(event: unknown, personIds: string[], companyIds: string[], remove: boolean) {
    const key = requireEventKey(event);
    const u = this.userId;
    const refs = [...personIds.map(id => ({ kind: "person", ...this.person(id) })), ...companyIds.map(id => ({ ...this.company(id), kind: "company" }))];
    if (!refs.length) throw bad("人か会社を指定してください");
    const tx = this.tx();
    const names: string[] = [];
    for (const { kind, id, name } of refs) {
      const pk = [u, key, kind, id];
      const cur = tx.read("dir_event_links", pk);
      if (remove) {
        if (!cur || cur.source === "excluded") continue;
        if (this.isAi && cur.source === "user") throw locked(`「${name}」は利用者が予定に付けたので外せません`);
        if (this.isAi) tx.del("dir_event_links", pk);
        else tx.put("dir_event_links", { ...cur, source: "excluded", at: this.nowIso });
      } else {
        if (cur && cur.source !== "excluded") continue;
        if (cur && this.isAi) throw locked(`「${name}」は利用者が予定から外したので付けられません`);
        tx.put("dir_event_links", { user_id: u, event_key: key, kind, ref_id: id, source: this.actor.kind, at: this.nowIso });
      }
      names.push(name);
    }
    const logId = this.done(tx, remove ? "unlink_event" : "link_event", `予定${remove ? "から" : "に"} ${names.join("、")} を${remove ? "外した" : "付けた"}`);
    return { ...this.getEventLinks(event), logId };
  }

  private inheritedSource(mid: string, kind: string, refId: string) {
    const r = this.db.prepare("SELECT l.source FROM dir_meeting_events e JOIN dir_event_links l ON e.user_id = l.user_id AND e.event_key = l.event_key WHERE e.user_id = ? AND e.meeting_id = ? AND l.kind = ? AND l.ref_id = ? AND l.source <> 'excluded'").get(this.userId, mid, kind, refId) as Row | undefined;
    return r?.source;
  }

  unlinkMeeting(meetingId: string, personIds: string[], companyIds: string[]) {
    const m = this.meetingHead(meetingId);
    if (!personIds.length && !companyIds.length) throw bad("外す人か会社を指定してください");
    const u = this.userId;
    const tx = this.tx();
    const names: string[] = [];
    for (const pid of personIds) {
      const p = this.person(pid);
      const cur = tx.read("dir_meeting_people", [u, meetingId, pid]);
      const inherited = this.inheritedSource(meetingId, "person", pid);
      if (!cur && !inherited) continue;
      if (this.isAi && (cur?.source === "user" || inherited === "user")) throw locked(`「${p.name}」は、利用者が付けた人なので、外せません`);
      tx.del("dir_meeting_people", [u, meetingId, pid]);
      // 自動でつないだ人は、外した印を残す（次の同期でまたつながないように）
      if (tx.read("dir_meeting_hidden", [u, meetingId, "person", pid])?.by !== "user") tx.put("dir_meeting_hidden", { user_id: u, meeting_id: meetingId, kind: "person", ref_id: pid, by: this.actor.kind, at: this.nowIso });
      names.push(p.name);
    }
    for (const cid of companyIds) {
      const c = this.company(cid);
      const cur = tx.read("dir_meeting_companies", [u, meetingId, cid]);
      if (this.isAi && (cur?.source === "user" || this.inheritedSource(meetingId, "company", cid) === "user")) throw locked(`「${c.name}」は、利用者が付けた会社なので、外せません`);
      if (cur) tx.del("dir_meeting_companies", [u, meetingId, cid]);
      // 人の所属から出ている会社も、この会議には出さない
      if (tx.read("dir_meeting_hidden", [u, meetingId, "company", cid])?.by !== "user") tx.put("dir_meeting_hidden", { user_id: u, meeting_id: meetingId, kind: "company", ref_id: cid, by: this.actor.kind, at: this.nowIso });
      names.push(c.name);
    }
    const logId = this.done(tx, "unlink_meeting", `会議「${m.title}」から ${names.join("、")} を外した`);
    return { ...this.getMeeting(meetingId), logId };
  }

  /** 整理済みにする（参加者が変わるまで、未整理の一覧に出さない）。reviewed=false で戻す */
  setReviewed(meetingIds: string[], reviewed: boolean) {
    if (!meetingIds.length) throw bad("会議の id を指定してください");
    this.ensureIndexed();
    const tx = this.tx();
    for (const mid of meetingIds) {
      this.meetingHead(mid);
      const cur = tx.read("dir_meeting_names", [this.userId, mid]);
      if (!cur) continue;
      tx.put("dir_meeting_names", { ...cur, reviewed_sig: reviewed ? cur.sig : null, reviewed_at: reviewed ? this.nowIso : null });
    }
    return { ok: true, logId: this.done(tx, "review_meetings", `${meetingIds.length} 件の会議を${reviewed ? "整理済みにした" : "未整理に戻した"}`) };
  }

  // ---------- 記録・元に戻す ----------
  log(limit = 100, offset = 0) {
    const rows = this.db
      .prepare("SELECT l.seq, l.at, l.actor, l.op, l.summary, l.undone_at, l.undo IS NOT NULL AS can, t.name AS token_name FROM dir_log l LEFT JOIN tokens t ON t.id = l.token_id WHERE l.user_id = ? ORDER BY l.seq DESC LIMIT ? OFFSET ?")
      .all(this.userId, limit, offset) as { seq: number; at: string; actor: string; op: string; summary: string; undone_at: string | null; can: number; token_name: string | null }[];
    return rows.map((r) => ({ id: Number(r.seq), at: r.at, actor: r.actor, by: r.actor === "ai" ? (r.token_name ?? "AI") : "自分", op: r.op, summary: r.summary, undoneAt: r.undone_at, canUndo: Number(r.can) === 1 && !r.undone_at }));
  }
  /** 変更を 1 つ元に戻す。そのあとに同じものを変えた記録が残っていれば、そちらを先に戻してもらう */
  undo(seq: number) {
    const r = this.db.prepare("SELECT seq, actor, summary, keys, undo, undone_at FROM dir_log WHERE seq = ? AND user_id = ?").get(seq, this.userId) as { seq: number; actor: string; summary: string; keys: string; undo: string | null; undone_at: string | null } | undefined;
    if (!r) throw new HttpError(404, "not_found", "その記録は見つかりません");
    if (this.isAi && r.actor !== "ai") throw locked("利用者が自分で行った変更は、AI からは元に戻せません");
    if (r.undone_at) throw new HttpError(409, "already_undone", "この変更は、もう元に戻してあります");
    if (!r.undo) throw new HttpError(409, "cannot_undo", "この変更は大きすぎて、元に戻す控えがありません");
    const keys = new Set(JSON.parse(r.keys) as string[]);
    const later = this.db.prepare("SELECT seq, summary, keys FROM dir_log WHERE user_id = ? AND seq > ? AND undone_at IS NULL ORDER BY seq").all(this.userId, seq) as { seq: number; summary: string; keys: string }[];
    const block = later.find((l) => (JSON.parse(l.keys) as string[]).some((k) => keys.has(k)));
    if (block) throw new HttpError(409, "undo_blocked", `このあとの変更（id: ${block.seq}「${block.summary}」）が同じものを変えています。先にそちらを元に戻してください`);
    const priors = (JSON.parse(r.undo) as { table: Table; key: SqlValue[]; row: Row | null; after?: Row | null }[]).filter((p) => p.table in KEYS);
    const blocked = (why: string) => new HttpError(409, "undo_blocked", `${why}ので、この変更は元に戻せません。今の状態から直してください`);
    const tx = this.tx();
    // 記録に残らない変更（同期での自動のひもづけ）も見る：この変更のあとの姿から変わっていたら、戻さない
    for (const p of priors) if (p.after !== undefined && !sameRow(tx.read(p.table, p.key), p.after)) throw blocked("このあとの同期や変更で、同じものが変わっている");
    const emails: string[] = [];
    for (const p of priors.slice().reverse()) {
      if (p.row) tx.put(p.table, p.row);
      else tx.del(p.table, p.key);
      if (p.table === "dir_person_emails") emails.push(String(p.key[1]));
    }
    // 戻した結果、消えた会社・人を指すものが残るなら、戻さない（その会社・人を、あとの変更が使っている）
    const u = this.userId;
    const one = (sql: string, ...a: SqlValue[]) => !!this.db.prepare(sql).get(u, ...a);
    for (const p of priors) {
      const id = String(p.key[0]);
      if (p.table === "dir_companies") {
        if (!p.row && (one("SELECT 1 FROM dir_event_links WHERE user_id = ? AND kind = 'company' AND ref_id = ? LIMIT 1", id) || one("SELECT 1 FROM dir_profiles WHERE user_id = ? AND kind = 'company' AND ref_id = ? LIMIT 1", id) || one("SELECT 1 FROM dir_people WHERE user_id = ? AND company_id = ? LIMIT 1", id) || one("SELECT 1 FROM dir_company_domains WHERE user_id = ? AND company_id = ? LIMIT 1", id) || one("SELECT 1 FROM dir_meeting_companies WHERE user_id = ? AND company_id = ? LIMIT 1", id))) throw blocked("このあとの変更が、この会社を使っている");
        if (p.row && this.sameCompany(String(p.row.name), id)) throw blocked(`同じ名前の会社「${String(p.row.name)}」がもうある`);
      }
      if (p.table === "dir_people") {
        if (!p.row && (one("SELECT 1 FROM dir_event_links WHERE user_id = ? AND kind = 'person' AND ref_id = ? LIMIT 1", id) || one("SELECT 1 FROM dir_profiles WHERE user_id = ? AND kind = 'person' AND ref_id = ? LIMIT 1", id) || one("SELECT 1 FROM dir_person_emails WHERE user_id = ? AND person_id = ? LIMIT 1", id) || one("SELECT 1 FROM dir_meeting_people WHERE user_id = ? AND person_id = ? LIMIT 1", id))) throw blocked("このあとの変更や同期が、この人を使っている");
        if (p.row && p.row.company_id && !one("SELECT 1 FROM dir_companies WHERE user_id = ? AND id = ?", String(p.row.company_id))) throw blocked("この人の会社が、もうない");
      }
      if ((p.table === "dir_profiles" || p.table === "dir_event_links") && p.row) {
        const table = p.row.kind === "person" ? "dir_people" : "dir_companies";
        if (!one(`SELECT 1 FROM ${table} WHERE user_id = ? AND id = ?`, String(p.row.ref_id))) throw blocked("このプロフィールの人・会社が、もうない");
      }
      if (p.table === "dir_person_emails" && p.row && !one("SELECT 1 FROM dir_people WHERE user_id = ? AND id = ?", String(p.row.person_id))) throw blocked("このメールアドレスの人が、もういない");
      if (p.table === "dir_company_domains" && p.row && !one("SELECT 1 FROM dir_companies WHERE user_id = ? AND id = ?", String(p.row.company_id))) throw blocked("このドメインの会社が、もうない");
    }
    this.cur = null;
    this.db.prepare("UPDATE dir_log SET undone_at = ? WHERE seq = ?").run(this.nowIso, seq);
    this.relinkEmails(emails);
    return { ok: true, undone: { id: seq, summary: r.summary } };
  }
}

// ---------- 画面からの API（/v1/dir/...）----------
export async function handleDirHttp(dir: Directory, method: string, path: string, query: URLSearchParams, readBody: () => Promise<unknown>): Promise<unknown> {
  const body = async () => ((await readBody()) ?? {}) as Record<string, unknown>;
  const seg = path.replace(/^\/v1\/dir\/?/, "").split("/").filter(Boolean).map((x) => {
    try {
      return decodeURIComponent(x);
    } catch {
      throw new HttpError(404, "not_found", "見つかりません");
    }
  });
  const num = (k: string, def: number, max: number) => {
    const n = Number(query.get(k));
    return Number.isFinite(n) && n >= 0 && query.get(k) !== null ? Math.min(max, Math.floor(n)) : def;
  };
  const [a, id, b] = seg;
  if (a === "events" && !b) {
    // 予定の識別子（メールアドレスを含むことがある）は URL に入れない。
    if (id === "lookup" && method === "POST") return dir.getEventLinks((await body()).event);
    if (id === "links" && (method === "POST" || method === "DELETE")) {
      const x = await body();
      return dir.changeEventLinks(x.event, idList(x.personIds, "人"), idList(x.companyIds, "会社"), method === "DELETE");
    }
  }
  if (a === "overview" && method === "GET") return dir.overview();
  // メールアドレスを URL に入れないため POST
  if (a === "company-suggestions" && !id && method === "POST") return dir.suggestCompanies(await body());
  if (a === "person-suggestions" && !id && method === "POST") return dir.suggestPeople(await body());
  if (a === "counts" && method === "GET") return dir.counts();
  if (a === "meeting-index" && method === "GET") return { meetings: dir.meetingIndex() };
  if (a === "unlinked" && method === "GET") return dir.unlinked({ limit: num("limit", 50, 200), offset: num("offset", 0, 100000) });
  if (a === "companies") {
    if (!id && method === "GET") return dir.listCompanies(query.get("q") ?? "", num("limit", 500, 5000), num("offset", 0, 100000));
    if (!id && method === "POST") return dir.createCompany(await body());
    if (id && !b && method === "GET") return dir.getCompany(id);
    if (id && !b && method === "PATCH") return dir.updateCompany(id, await body());
    if (id && !b && method === "DELETE") return dir.deleteCompany(id);
    if (id && b === "merge" && method === "POST") return dir.mergeCompanies(id, idList((await body()).from, "まとめる会社"));
    if (id && b === "people" && method === "POST") return dir.setPeopleCompany(id, idList((await body()).personIds, "人"));
  }
  if (a === "people") {
    if (!id && method === "GET") return dir.listPeople({ q: query.get("q") ?? "", companyId: query.get("company") ?? undefined, noCompany: query.get("noCompany") === "1", limit: num("limit", 500, 5000), offset: num("offset", 0, 100000) });
    if (!id && method === "POST") return dir.createPerson(await body());
    if (id && !b && method === "GET") return dir.getPerson(id);
    if (id && !b && method === "PATCH") return dir.updatePerson(id, await body());
    if (id && !b && method === "DELETE") return dir.deletePerson(id);
    if (id && b === "merge" && method === "POST") return dir.mergePeople(id, idList((await body()).from, "まとめる人"));
  }
  if (a === "meetings" && id) {
    if (!b && method === "GET") return dir.getMeeting(id);
    if (b === "links" && (method === "POST" || method === "DELETE")) {
      const x = await body();
      const pids = idList(x.personIds, "人"), cids = idList(x.companyIds, "会社");
      return method === "POST" ? dir.linkMeeting(id, pids.map((p) => ({ id: p, label: typeof x.label === "string" ? x.label : undefined })), cids) : dir.unlinkMeeting(id, pids, cids);
    }
    if (b === "reviewed" && method === "POST") return dir.setReviewed([id], (await body()).reviewed !== false);
  }
  if (a === "log") {
    if (!id && method === "GET") return { log: dir.log(num("limit", 100, 500), num("offset", 0, 100000)) };
    if (id && b === "undo" && method === "POST") return dir.undo(Number(id));
  }
  throw new HttpError(404, "not_found", "見つかりません");
}

// ---------- MCP の道具 ----------
const RO = { readOnlyHint: true, openWorldHint: false };
const RW = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const eventFields = {
  uid: { type: "string", description: "list_events の uid。ないときは id と calendarId を指定" },
  start: { type: "string", description: "list_events の start。繰り返しもその回だけ" },
  id: { type: "string" }, calendarId: { type: "string" },
};
export const DIR_READ_TOOLS = [
  {
    name: "get_event_links", title: "予定に付けた人と会社を見る",
    description: "list_events で得た予定の myrec 専用欄を読む。Google のゲストとは別に保存される。",
    inputSchema: { type: "object", properties: eventFields, required: ["start"] }, annotations: RO,
  },
  {
    name: "list_companies",
    title: "会社の一覧",
    description: "myrec の会社マスタ。名前・ドメインで探せる（法人の種類・空白・全角半角の違いは無視して探す）。会議の新しい順。返す id を get_company や、会議・人とのひもづけに使う。",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "名前かドメインの一部（任意）" }, limit: { type: "integer", minimum: 1, maximum: 200, description: "最大件数（既定 50）" }, offset: { type: "integer", minimum: 0 } } },
    annotations: RO,
  },
  {
    name: "get_company",
    title: "会社の詳細",
    description: "会社 1 件：名前・ドメイン・メモ・所属する人・その会社との会議（新しい順）。",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "会社の id" } }, required: ["id"] },
    annotations: RO,
  },
  {
    name: "list_people",
    title: "人の一覧",
    description: "myrec の人マスタ。名前・メールアドレス・会社名で探せる。company_id でその会社の人だけ、no_company: true で会社が決まっていない人だけにできる。",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "名前・メールアドレス・会社名の一部（任意）" }, company_id: { type: "string" }, no_company: { type: "boolean", description: "会社が決まっていない人だけ" }, limit: { type: "integer", minimum: 1, maximum: 200, description: "最大件数（既定 50）" }, offset: { type: "integer", minimum: 0 } },
    },
    annotations: RO,
  },
  {
    name: "get_person",
    title: "人の詳細",
    description: "人 1 件：名前・メールアドレス・会社・肩書き・メモ・その人が出た会議（新しい順）。",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "人の id" } }, required: ["id"] },
    annotations: RO,
  },
  {
    name: "list_unlinked_meetings",
    title: "まだ整理していない会議",
    description:
      "会社・人とのひもづけが終わっていない会議を、新しい順に返す。会議ごとに、つながっている人（people）・相手の会社（companies）・まだだれにもつないでいない名前（unresolved：メールアドレスのない参加者・話者）・会社が決まっていない人（no_company）が付く。" +
      "メールアドレスのある参加者は myrec が自動で人につないでいる。中身を知るには get_meeting・get_transcript を使う。",
    inputSchema: { type: "object", properties: { from: { type: "string", description: "この日時以降（任意、ISO 8601）" }, to: { type: "string", description: "この日時より前（任意）" }, limit: { type: "integer", minimum: 1, maximum: 100, description: "最大件数（既定 20）" }, offset: { type: "integer", minimum: 0 } } },
    annotations: RO,
  },
  {
    name: "get_meeting_links",
    title: "会議のひもづけ",
    description: "会議 1 件につながっている人・相手の会社と、まだつないでいない名前。会議の id は list_meetings の id。",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "会議の id" } }, required: ["id"] },
    annotations: RO,
  },
  {
    name: "list_directory_changes",
    title: "会社・人の変更の記録",
    description: "会社・人・ひもづけを変えた記録（新しい順）。だれが（自分＝利用者の手作業、それ以外＝AI）何をしたか。id を undo_directory_change に渡すと元に戻せる。",
    inputSchema: { type: "object", properties: { limit: { type: "integer", minimum: 1, maximum: 200, description: "最大件数（既定 30）" } } },
    annotations: RO,
  },
];

const profileSchema = (fields: string[]) => ({ type: "object", additionalProperties: false, properties: Object.fromEntries(fields.map((field) => [field, { type: "string", maxLength: PROFILE_MAX }])) });
const sourceMeetingSchema = { type: "string", description: "情報の根拠が会議なら、その自分の会議 id（任意）" };

const CLEAN_RULES =
  "プロフィールは get_person/get_company で既存値を読み、情報を保持して追記する。推測で追加しない。profile は入れ子の差分で、省略項目は保持。空文字はクリア。profileMeta.locked の項目は変更不可。根拠が会議なら source_meeting_id を指定し、link_meeting で会議に人・会社を付ける。" +
  "名前のそろえ方：会社は正式な名前（例「株式会社ABC商事」。分からなければ通称のまま。推測で法人の種類を足さない）。人は「姓 名」（分かる範囲で。敬称は付けない）。" +
  "利用者が自分で決めた名前・会社（nameLocked・companyLocked が true）は変えられない。確信のないまとめ・付け替えはしないで、利用者に確かめる。";
export const DIR_WRITE_TOOLS = [
  ...["link_event", "unlink_event"].map(name => ({
    name, title: name === "link_event" ? "予定に人・会社を付ける" : "予定から人・会社を外す",
    description: "list_events の uid と start で指定した予定の myrec 専用欄で、" +
      (name === "link_event" ? "人物・会社を追加する。" : "AI が付けた人物・会社を外す。") +
      "その予定と明示的に結んだ記録にも反映。Google の変更・招待はしない。get_event_links で確認し、推測で結ばない。",
    inputSchema: { type: "object", properties: { ...eventFields, person_ids: { type: "array", items: { type: "string" } }, company_ids: { type: "array", items: { type: "string" } } }, required: ["start"] }, annotations: RW,
  })),
  {
    name: "create_company",
    title: "会社を作る",
    description: `会社マスタに会社を足す。先に list_companies で、同じ会社がないか探すこと（同じと思われる会社があれば断られ、その id が返る）。domains にその会社のメールのドメイン（例 abc.co.jp）を入れると、そのドメインのメールアドレスの人は、今いる人もこれから出てくる人も自動でこの会社に入る（gmail.com などだれでも使えるドメインは入れられない）。kind: internal は利用者自身の会社（会議の「相手の会社」には数えない）。${CLEAN_RULES}`,
    inputSchema: {
      type: "object",
      properties: { profile: profileSchema(COMPANY_PROFILE_FIELDS), source_meeting_id: sourceMeetingSchema, name: { type: "string" }, domains: { type: "array", items: { type: "string" }, description: "メールのドメイン（任意）" }, kind: { type: "string", enum: ["external", "internal"], description: "既定 external" }, note: { type: "string", description: "メモ（任意）" } },
      required: ["name"],
    },
    annotations: RW,
  },
  {
    name: "update_company",
    title: "会社を直す",
    description: `会社の名前・ドメイン・社内か社外か・メモを直す（渡した項目だけ）。${CLEAN_RULES}`,
    inputSchema: {
      type: "object",
      properties: { profile: profileSchema(COMPANY_PROFILE_FIELDS), profile_before: { ...profileSchema(COMPANY_PROFILE_FIELDS), description: "変更項目だけ読取時の値を指定（未登録は空文字）。AIの非空値の置換に必須。同値・既存値を先頭に完全に残す追記・空欄への入力は省略可。不一致なら再読込・再確認" }, source_meeting_id: sourceMeetingSchema, id: { type: "string" }, name: { type: "string" }, add_domains: { type: "array", items: { type: "string" } }, remove_domains: { type: "array", items: { type: "string" } }, kind: { type: "string", enum: ["external", "internal"] }, note: { type: "string" } },
      required: ["id"],
    },
    annotations: { ...RW, idempotentHint: true },
  },
  {
    name: "merge_companies",
    title: "会社をまとめる",
    description: "同じ会社が二重にあるとき、merge_ids の会社を keep_id の会社にまとめる。人・ドメイン・会議のひもづけは keep_id に引き継がれ、merge_ids の会社はなくなる。残す名前は keep_id のもの。undo_directory_change で元に戻せる。同じ会社だと確かなときだけ。",
    inputSchema: { type: "object", properties: { keep_id: { type: "string", description: "残す会社" }, merge_ids: { type: "array", items: { type: "string" }, description: "まとめられる会社（なくなる）" } }, required: ["keep_id", "merge_ids"] },
    annotations: { ...RW, destructiveHint: true },
  },
  {
    name: "delete_company",
    title: "会社を消す",
    description: "会社を消す（間違って作ったものなど）。所属していた人は会社なしになる。同じ会社が二重にあるときは、消さずに merge_companies を使う。利用者が作った・直した会社は消せない。",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { ...RW, destructiveHint: true },
  },
  {
    name: "create_person",
    title: "人を作る",
    description: `人マスタに人を足す（メールアドレスのない参加者・話者を、会議につなぐ前に作る）。メールアドレスのある参加者は myrec が自動で作るので、作らなくてよい。先に list_people で同じ人がいないか探すこと。${CLEAN_RULES}`,
    inputSchema: {
      type: "object",
      properties: { profile: profileSchema(PERSON_PROFILE_FIELDS), source_meeting_id: sourceMeetingSchema, name: { type: "string" }, emails: { type: "array", items: { type: "string" } }, company_id: { type: "string" }, title: { type: "string", description: "肩書き・部署（任意）" }, note: { type: "string" } },
      required: ["name"],
    },
    annotations: RW,
  },
  {
    name: "update_person",
    title: "人を直す",
    description: `人の名前・会社・肩書き・メモ・メールアドレスを直す（渡した項目だけ）。会社を外すには company_id に空文字を渡す。${CLEAN_RULES}`,
    inputSchema: {
      type: "object",
      properties: { profile: profileSchema(PERSON_PROFILE_FIELDS), profile_before: { ...profileSchema(PERSON_PROFILE_FIELDS), description: "変更項目だけ読取時の値を指定（未登録は空文字）。AIの非空値の置換に必須。同値・既存値を先頭に完全に残す追記・空欄への入力は省略可。不一致なら再読込・再確認" }, source_meeting_id: sourceMeetingSchema, id: { type: "string" }, name: { type: "string" }, company_id: { type: "string", description: "会社の id（空文字で外す）" }, title: { type: "string" }, note: { type: "string" }, add_emails: { type: "array", items: { type: "string" } }, remove_emails: { type: "array", items: { type: "string" } } },
      required: ["id"],
    },
    annotations: { ...RW, idempotentHint: true },
  },
  {
    name: "set_people_company",
    title: "何人かの会社をまとめて決める",
    description: "person_ids の人を company_id の会社に入れる（company_id を省くと会社を外す）。利用者が会社を決めた人は変えずに飛ばし、skipped で返す。",
    inputSchema: { type: "object", properties: { company_id: { type: "string" }, person_ids: { type: "array", items: { type: "string" } } }, required: ["person_ids"] },
    annotations: { ...RW, idempotentHint: true },
  },
  {
    name: "merge_people",
    title: "人をまとめる",
    description: "同じ人が二重にいるとき（別のメールアドレス・表記ゆれ）、merge_ids の人を keep_id の人にまとめる。メールアドレス・会議のひもづけは keep_id に引き継がれ、merge_ids の人はなくなる。undo_directory_change で元に戻せる。同じ人だと確かなときだけ（同姓同名の別人に注意）。",
    inputSchema: { type: "object", properties: { keep_id: { type: "string", description: "残す人" }, merge_ids: { type: "array", items: { type: "string" }, description: "まとめられる人（なくなる）" } }, required: ["keep_id", "merge_ids"] },
    annotations: { ...RW, destructiveHint: true },
  },
  {
    name: "delete_person",
    title: "人を消す",
    description: "人を消す（間違って作ったものなど）。同じ人が二重にいるときは、消さずに merge_people を使う。利用者が作った・直した人は消せない。メールアドレスのある人は、また会議に出てくれば自動で作られる。",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { ...RW, destructiveHint: true },
  },
  {
    name: "link_meeting",
    title: "会議に人・会社を付ける",
    description:
      "会議に、人と会社を付ける。people の label には、その会議での呼ばれ方（list_unlinked_meetings の unresolved の name）を入れる（そうすると、その名前はつないだものとして扱われる）。" +
      "会社は、付けた人の所属から自動で出るので、ふつうは人を付けるだけでよい。company_ids は、その会社の人がだれも分からないときにだけ使う。",
    inputSchema: {
      type: "object",
      properties: {
        meeting_id: { type: "string" },
        people: { type: "array", items: { type: "object", properties: { id: { type: "string", description: "人の id" }, label: { type: "string", description: "その会議での呼ばれ方（任意）" } }, required: ["id"] } },
        company_ids: { type: "array", items: { type: "string" } },
      },
      required: ["meeting_id"],
    },
    annotations: { ...RW, idempotentHint: true },
  },
  {
    name: "unlink_meeting",
    title: "会議から人・会社を外す",
    description: "会議から人・会社を外す（間違ってつながっているとき）。利用者が付けたものは外せない。",
    inputSchema: { type: "object", properties: { meeting_id: { type: "string" }, person_ids: { type: "array", items: { type: "string" } }, company_ids: { type: "array", items: { type: "string" } } }, required: ["meeting_id"] },
    annotations: { ...RW, idempotentHint: true },
  },
  {
    name: "mark_meetings_reviewed",
    title: "会議を整理済みにする",
    description: "これ以上つなぐものがない会議（社内だけの会議・ひとりの録音・相手が分からない会議など）を、整理済みにする。list_unlinked_meetings に出なくなる（参加者が変わればまた出る）。",
    inputSchema: { type: "object", properties: { meeting_ids: { type: "array", items: { type: "string" } } }, required: ["meeting_ids"] },
    annotations: { ...RW, idempotentHint: true },
  },
  {
    name: "undo_directory_change",
    title: "会社・人の変更を元に戻す",
    description: "list_directory_changes の id の変更を元に戻す（作った・直した・まとめた・消した・付けた・外した、どれも）。そのあとに同じものを変えた記録があれば、新しいほうから順に戻す。",
    inputSchema: { type: "object", properties: { id: { type: "integer", description: "変更の id" } }, required: ["id"] },
    annotations: { ...RW, destructiveHint: true },
  },
];

function fmtProfile(p: ProfileOut): string {
  return Object.entries(p.profile ?? {}).map(([field, value]) => {
    const m = p.profileMeta?.[field];
    return `\n  ${field}: ${value || "（空欄）"}${m ? `（${m.source}・根拠会議: ${m.meetingId ?? "なし"}・${m.updatedAt}${m.locked ? "・手動保護" : ""}）` : ""}`;
  }).join("");
}
function fmtCompany(c: CompanyOut): string {
  return `- ${c.name}（id: ${c.id}）${c.kind === "internal" ? "・社内" : ""}${c.domains.length ? `・${c.domains.join(" ")}` : ""}・人 ${c.people}・会議 ${c.meetings}${c.lastMeetingAt ? `・最後 ${c.lastMeetingAt.slice(0, 10)}` : ""}${c.nameLocked ? "・名前は利用者が決めた" : ""}${fmtProfile(c)}`;
}
function fmtPerson(p: PersonOut): string {
  return `- ${p.name}（id: ${p.id}）${p.self ? "・利用者本人" : ""}${p.emails.length ? `・${p.emails.join(" ")}` : ""}・${p.companyName ? `${p.companyName}（${p.companyId}）` : "会社なし"}${p.title ? `・${p.title}` : ""}・会議 ${p.meetings}${p.nameLocked ? "・名前は利用者が決めた" : ""}${p.companyLocked ? "・会社は利用者が決めた" : ""}${fmtProfile(p)}`;
}
const fmtMeetings = (ms: MeetingHead[], max = 30) => ms.slice(0, max).map((m) => `- ${m.startedAt.slice(0, 10)} ${m.title}（id: ${m.id}）`).join("\n") + (ms.length > max ? `\n（ほか ${ms.length - max} 件）` : "");
function fmtMeetingView(v: ReturnType<Directory["getMeeting"]>): string {
  return [
    `## ${v.startedAt.slice(0, 10)} ${v.title}（id: ${v.id}）`,
    v.companies.length ? `相手の会社：${v.companies.map((c) => `${c.name}（${c.id}）`).join("、")}` : "相手の会社：なし",
    v.people.length ? `人：${v.people.map((p) => `${p.name}（${p.id}${p.companyName ? `・${p.companyName}` : "・会社なし"}${p.self ? "・本人" : ""}${p.emails[0] ? `・${p.emails[0]}` : ""}）`).join("、")}` : "人：なし",
    v.unresolved.length ? `まだつないでいない名前：${v.unresolved.map((u) => `${u.name}（${u.kind === "speaker" ? "話者" : u.kind === "organizer" ? "主催者" : "参加者"}）`).join("、")}` : "",
    ...v.companies.filter((c) => c.profile).map((c) => `${c.name}${fmtProfile(c)}`),
    ...v.people.filter((p) => p.profile).map((p) => `${p.name}${fmtProfile(p)}`),
    v.reviewed ? "（整理済み）" : "",
  ].filter(Boolean).join("\n");
}

type ToolResult = { content: { type: string; text: string }[]; structuredContent?: unknown; isError?: boolean };
const okRaw = (t: string, structured?: unknown): ToolResult => ({ content: [{ type: "text", text: t }], ...(structured !== undefined ? { structuredContent: structured } : {}), isError: false });

/** 会社・人の道具を呼ぶ。知らない名前なら null。断るとき（見つからない・利用者が決めたもの など）は isError で理由を返す */
export function callDirTool(dir: Directory, name: string, args: Record<string, unknown>, onWrite?: (tool: string, target: string, detail: string) => void): ToolResult | null {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  const int = (k: string, def: number, max: number) => {
    const n = Number(args[k]);
    return Number.isFinite(n) && n >= 0 && args[k] !== undefined ? Math.min(max, Math.floor(n)) : def;
  };
  const date = (k: string): number | undefined => {
    if (!str(k)) return undefined;
    const t = Date.parse(str(k));
    if (Number.isNaN(t)) throw bad(`${k} は ISO 8601 の日時で指定してください（例 2026-12-01）`);
    return t;
  };
  const wrote = <T extends { logId?: number | null }>(r: T, target: string, detail: string): T => {
    if (r.logId != null) onWrite?.(name, target, `${detail}（元に戻す id: ${r.logId}）`);
    return r;
  };
  // これまでの会議が多いときは、何回かに分けて目録に入れる。途中なら、そのことを伝える
  const ok = (t: string, structured?: unknown): ToolResult => okRaw(dir.pending > 0 ? `${t}\n（これまでの会議を読み込んでいる途中です：あと約 ${dir.pending} 件。もう一度呼ぶと続きが入ります）` : t, structured);
  const undoNote = (logId: number | null | undefined) => (logId != null ? `（変更の id: ${logId}。undo_directory_change で元に戻せます）` : "（変わったところはありません）");
  try {
    switch (name) {
      case "get_event_links":
      case "link_event":
      case "unlink_event": {
        const remove = name === "unlink_event";
        const r = name === "get_event_links" ? dir.getEventLinks(args) :
          wrote(dir.changeEventLinks(args, idList(args.person_ids, "person_ids"), idList(args.company_ids, "company_ids"), remove), str("start"), remove ? "予定から外した" : "予定に付けた");
        const names = [...r.people, ...r.companies].map(x => x.name);
        return ok(`予定の人・会社：${names.join("、") || "なし"}` + ("logId" in r ? undoNote(r.logId as number | null) : ""), r);
      }
      case "list_companies": {
        const r = dir.listCompanies(str("query"), Math.max(1, int("limit", 50, 200)), int("offset", 0, 100000));
        return ok(r.companies.length ? `${r.total}件中 ${r.companies.length}件\n${r.companies.map(fmtCompany).join("\n")}` : "該当する会社はありません。", r);
      }
      case "get_company": {
        const r = dir.getCompany(str("id"));
        return ok([`# ${r.company.name}`, fmtCompany(r.company), r.company.note ? `メモ：${r.company.note}` : "", `\n## 人（${r.people.length}）`, r.people.map(fmtPerson).join("\n") || "なし", `\n## 会議（${r.meetings.length}）`, fmtMeetings(r.meetings) || "なし"].filter(Boolean).join("\n"), r);
      }
      case "list_people": {
        const r = dir.listPeople({ q: str("query"), companyId: str("company_id") || undefined, noCompany: args.no_company === true, limit: Math.max(1, int("limit", 50, 200)), offset: int("offset", 0, 100000) });
        return ok(r.people.length ? `${r.total}件中 ${r.people.length}件\n${r.people.map(fmtPerson).join("\n")}` : "該当する人はいません。", r);
      }
      case "get_person": {
        const r = dir.getPerson(str("id"));
        return ok([`# ${r.person.name}`, fmtPerson(r.person), r.person.note ? `メモ：${r.person.note}` : "", `\n## 会議（${r.meetings.length}）`, fmtMeetings(r.meetings) || "なし"].filter(Boolean).join("\n"), r);
      }
      case "list_unlinked_meetings": {
        const r = dir.unlinked({ limit: Math.max(1, int("limit", 20, 100)), offset: int("offset", 0, 100000), from: date("from"), to: date("to") });
        return ok(r.meetings.length ? `まだ整理していない会議：${r.total}件中 ${r.meetings.length}件\n\n${r.meetings.map(fmtMeetingView).join("\n\n")}` : "整理していない会議はありません。", r);
      }
      case "get_meeting_links": {
        const r = dir.getMeeting(str("id"));
        return ok(fmtMeetingView(r), r);
      }
      case "list_directory_changes": {
        const log = dir.log(Math.max(1, int("limit", 30, 200)));
        return ok(log.length ? log.map((l) => `- id: ${l.id}・${l.at.slice(0, 16).replace("T", " ")} UTC・${l.by}：${l.summary}${l.undoneAt ? "（元に戻した）" : ""}`).join("\n") : "記録はありません。", { log });
      }
      case "create_company": {
        const r = wrote(dir.createCompany({ profile: args.profile, source_meeting_id: args.source_meeting_id, name: args.name, domains: args.domains, kind: args.kind, note: args.note }), str("name"), "会社を作った");
        return ok(`会社「${r.company.name}」を作りました（id: ${r.company.id}）。${r.people.length ? `ドメインから ${r.people.length} 人が入りました。` : ""}${undoNote(r.logId)}`, r);
      }
      case "update_company": {
        const r = wrote(dir.updateCompany(str("id"), { profile_before: args.profile_before, profile: args.profile, source_meeting_id: args.source_meeting_id, name: args.name, kind: args.kind, note: args.note, addDomains: args.add_domains, removeDomains: args.remove_domains }), str("id"), "会社を直した");
        return ok(`会社「${r.company.name}」を直しました。${undoNote(r.logId)}`, r);
      }
      case "merge_companies": {
        const r = wrote(dir.mergeCompanies(str("keep_id"), idList(args.merge_ids, "merge_ids", 50)), str("keep_id"), "会社をまとめた");
        return ok(`「${r.company.name}」にまとめました（人 ${r.people.length}・会議 ${r.meetings.length}）。${undoNote(r.logId)}`, r);
      }
      case "delete_company": {
        const r = wrote(dir.deleteCompany(str("id")), str("id"), "会社を消した");
        return ok(`会社を消しました。${undoNote(r.logId)}`, r);
      }
      case "create_person": {
        const r = wrote(dir.createPerson({ profile: args.profile, source_meeting_id: args.source_meeting_id, name: args.name, emails: args.emails, companyId: args.company_id, title: args.title, note: args.note }), str("name"), "人を作った");
        return ok(`人「${r.person.name}」を作りました（id: ${r.person.id}）。${undoNote(r.logId)}`, r);
      }
      case "update_person": {
        const r = wrote(dir.updatePerson(str("id"), { profile_before: args.profile_before, profile: args.profile, source_meeting_id: args.source_meeting_id, name: args.name, companyId: args.company_id, title: args.title, note: args.note, addEmails: args.add_emails, removeEmails: args.remove_emails }), str("id"), "人を直した");
        return ok(`人「${r.person.name}」を直しました。${undoNote(r.logId)}`, r);
      }
      case "set_people_company": {
        const r = wrote(dir.setPeopleCompany(str("company_id") || null, idList(args.person_ids, "person_ids")), str("company_id") || "会社なし", "会社をまとめて決めた");
        return ok(`${r.changed} 人を変えました。${r.skipped.length ? `利用者が会社を決めた ${r.skipped.length} 人（${r.skipped.map((s) => s.name).join("、")}）は変えていません。` : ""}${undoNote(r.logId)}`, r);
      }
      case "merge_people": {
        const r = wrote(dir.mergePeople(str("keep_id"), idList(args.merge_ids, "merge_ids", 50)), str("keep_id"), "人をまとめた");
        return ok(`「${r.person.name}」にまとめました（会議 ${r.meetings.length}）。${undoNote(r.logId)}`, r);
      }
      case "delete_person": {
        const r = wrote(dir.deletePerson(str("id")), str("id"), "人を消した");
        return ok(`人を消しました。${undoNote(r.logId)}`, r);
      }
      case "link_meeting": {
        const people = Array.isArray(args.people) ? (args.people as { id?: unknown; label?: unknown }[]).filter((p) => p && typeof p.id === "string").slice(0, 200).map((p) => ({ id: p.id as string, label: typeof p.label === "string" ? p.label : undefined })) : [];
        const r = wrote(dir.linkMeeting(str("meeting_id"), people, idList(args.company_ids, "company_ids")), str("meeting_id"), "会議に付けた");
        return ok(`付けました。${undoNote(r.logId)}\n${fmtMeetingView(r)}`, r);
      }
      case "unlink_meeting": {
        const r = wrote(dir.unlinkMeeting(str("meeting_id"), idList(args.person_ids, "person_ids"), idList(args.company_ids, "company_ids")), str("meeting_id"), "会議から外した");
        return ok(`外しました。${undoNote(r.logId)}\n${fmtMeetingView(r)}`, r);
      }
      case "mark_meetings_reviewed": {
        const ids = idList(args.meeting_ids, "meeting_ids");
        const r = wrote(dir.setReviewed(ids, true), `${ids.length} 件`, "整理済みにした");
        return ok(`${ids.length} 件を整理済みにしました。${undoNote(r.logId)}`, r);
      }
      case "undo_directory_change": {
        const r = dir.undo(Number(args.id));
        onWrite?.(name, String(r.undone.id), `元に戻した：${r.undone.summary}`);
        return ok(`元に戻しました：${r.undone.summary}`, r);
      }
      default:
        return null;
    }
  } catch (e) {
    if (e instanceof HttpError) return { content: [{ type: "text", text: e.message }], isError: true };
    throw e;
  }
}
