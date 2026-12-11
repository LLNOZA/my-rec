// 17.65 日程調整リンク：外の人が、ログインなしで自分の空き枠から時間を選び、予約できるページ。
// 空き枠は、つないだ Google のカレンダーすべての予定から、ページを開いたときに数える（予定の中身は出さない）。
// 予約は、リンクを作るときに選んだカレンダー（自分が書けるもの）に入れ、相手に招待を送る。
import type { SqlDb } from "./sql.ts";
import { HttpError } from "./service.ts";
import type { Google, GEvent } from "./google.ts";

export const BOOKING_SCHEMA = `
  CREATE TABLE IF NOT EXISTS booking_hits (
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    k TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS booking_hits_at ON booking_hits(at);
  CREATE INDEX IF NOT EXISTS booking_hits_k ON booking_hits(kind, k, at);
`;

export interface BookingSettings {
  title: string;
  durationMin: number;
  bufferMin: number;
  meet: boolean;
  /** 予約を入れるカレンダー（Google。g:…） */
  calendarId: string;
  /** 明日から何日ぶん */
  days: number;
  dayStart: string;
  dayEnd: string;
  skipWeekend: boolean;
  skipHoliday: boolean;
  /** 作った人の時差（分。日本は 540）。ページの時刻はこの時差で出す */
  tzOffsetMin: number;
}

interface Stored extends BookingSettings {
  uid: string;
  createdAt: string;
}

export const DURATIONS = [15, 30, 45, 60, 90, 120];
export const BUFFERS = [0, 5, 10, 15, 30];
/** 1 つの IP からページを開ける回数（10 分）・予約できる回数（1 時間）、1 つのリンクに入る予約の数（1 日） */
export const LIMITS = { viewsPerIp10m: 120, viewsPerLink10m: 600, postsPerIp10m: 20, postsPerLink1h: 120, booksPerIp1h: 5, booksPerLink1d: 10 };
/** 空き枠を数え直さず使い回す時間（Google の利用の上限を守る）。予約したら捨てる */
const CACHE_MS = 30_000;

const KEY = (t: string) => `book:${t}`;
const OF = (uid: string) => `book-of:${uid}`;
const TOKEN_RE = /^[A-Za-z0-9_-]{24}$/;
const HM_RE = /^([01]\d|2[0-3]):(00|15|30|45)$/;
// 制御文字・書式文字（改行や右から左の上書きなど）を除く
// eslint-disable-next-line no-control-regex
const clean = (s: string, max: number) => s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
/** 招待メールに載る欄（名前・ご用件）から URL を除く（持ち主の Google から迷惑なリンクを送らせないため） */
const noUrl = (s: string) => s.replace(/\b(?:https?:\/\/|www\.)\S+/gi, "（URL は省きました）").replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|jp|io|co|info|biz|xyz|top|ru|cn|me|app|dev|link|site|online|shop)(?:\/\S*)?\b/gi, "（URL は省きました）");
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]{1,63}(\.[A-Za-z0-9-]{1,63})+$/;

function put(db: SqlDb, key: string, value: string, now: string) {
  db.prepare("INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, value, now);
}
function get(db: SqlDb, key: string): string | null {
  const r = db.prepare("SELECT value FROM app_config WHERE key = ?").get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

/** 画面から来た設定を確かめる（カレンダーが自分の書けるものかは呼ぶ側で確かめる） */
export function parseSettings(b: unknown): BookingSettings {
  const o = (b ?? {}) as Record<string, unknown>;
  const bad = (m: string): never => {
    throw new HttpError(400, "bad_booking", m);
  };
  const title = typeof o.title === "string" ? clean(o.title, 60) : "";
  if (!title) bad("相手に見せる名前を入れてください");
  const durationMin = Number(o.durationMin);
  if (!DURATIONS.includes(durationMin)) bad("打ち合わせの長さが正しくありません");
  const bufferMin = Number(o.bufferMin ?? 0);
  if (!BUFFERS.includes(bufferMin)) bad("前後にあける時間が正しくありません");
  const calendarId = typeof o.calendarId === "string" ? o.calendarId : "";
  if (!calendarId.startsWith("g:") || calendarId.length > 600) bad("予定を入れるカレンダーを選んでください（Google のカレンダー）");
  const days = Number(o.days);
  if (!Number.isInteger(days) || days < 1 || days > 60) bad("期間は 1〜60 日にしてください");
  const dayStart = String(o.dayStart ?? "");
  const dayEnd = String(o.dayEnd ?? "");
  if (!HM_RE.test(dayStart) || !HM_RE.test(dayEnd) || dayEnd <= dayStart) bad("時間帯が正しくありません（15 分きざみ、終わりは始まりより後）");
  const tzOffsetMin = Number(o.tzOffsetMin ?? 540);
  if (!Number.isInteger(tzOffsetMin) || tzOffsetMin < -720 || tzOffsetMin > 840) bad("時差が正しくありません");
  return { title, durationMin, bufferMin, meet: o.meet === true, calendarId, days, dayStart, dayEnd, skipWeekend: o.skipWeekend !== false, skipHoliday: o.skipHoliday !== false, tzOffsetMin };
}

function load(db: SqlDb, token: string): Stored | null {
  if (!TOKEN_RE.test(token)) return null;
  const v = get(db, KEY(token));
  if (!v) return null;
  try {
    const s = JSON.parse(v) as Stored;
    // 止めたユーザーのリンクは開けない
    const u = db.prepare("SELECT disabled_at FROM users WHERE id = ?").get(s.uid) as { disabled_at: string | null } | undefined;
    if (u && u.disabled_at) return null;
    return s;
  } catch {
    return null;
  }
}

/** HEAD（リンクの下見をする道具）向け：リンクがあるか。Google には問い合わせない */
export const bookingExists = (db: SqlDb, token: string) => load(db, token) !== null;

export function bookingOf(db: SqlDb, uid: string): { token: string; settings: BookingSettings } | null {
  const t = get(db, OF(uid));
  if (!t) return null;
  const s = load(db, t);
  if (!s || s.uid !== uid) return null;
  const { uid: _u, createdAt: _c, ...settings } = s;
  return { token: t, settings };
}

/** 作る・設定を変える（リンクは変えない） */
export function saveBooking(db: SqlDb, uid: string, s: BookingSettings, now: string): string {
  const cur = bookingOf(db, uid);
  const token = cur?.token ?? randomToken();
  put(db, KEY(token), JSON.stringify({ ...s, uid, createdAt: now } satisfies Stored), now);
  put(db, OF(uid), token, now);
  return token;
}

export function revokeBooking(db: SqlDb, uid: string) {
  const t = get(db, OF(uid));
  db.prepare("DELETE FROM app_config WHERE key = ?").run(OF(uid));
  if (t) db.prepare("DELETE FROM app_config WHERE key = ?").run(KEY(t));
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ---- 空き枠 ----

// 祝日のカレンダー：Google の祝日のカレンダー（…#holiday@group.v.calendar.google.com）だけ。名前に「holiday」とある自分のカレンダーは含めない
const isHolidayCal = (_title: string, id: string) => /#holiday/i.test(decodeURIComponent(id));
const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

interface Day {
  /** その日の 0:00（作った人の時差で）の UTC ミリ秒 */
  at: number;
  y: number;
  m: number;
  d: number;
  wd: number;
}

/** 作った人の時差での「明日」から days 日 */
export function bookingDays(now: number, s: BookingSettings): Day[] {
  const off = s.tzOffsetMin * 60000;
  const local = new Date(now + off);
  const out: Day[] = [];
  for (let i = 1; i <= s.days; i++) {
    const t = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + i);
    const x = new Date(t);
    out.push({ at: t - off, y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate(), wd: x.getUTCDay() });
  }
  return out;
}

/**
 * 予約できる開始時刻（UTC ミリ秒）を日ごとに。ふさがっているとみなす予定は空き日程（17.56〜17.64）と同じ：
 * 「空き」・断った予定（同じ予定のどれか 1 つでもそうなら）、祝日のカレンダー、24 時間以上の時刻つきの予定、「予定あり」でない終日の予定は数えない。
 * 前後に bufferMin をあけ、開始は 30 分（15 分の打ち合わせは 15 分）きざみ。
 */
export function bookableSlots(events: GEvent[], holidayCals: Set<string>, s: BookingSettings, now: number): { day: Day; starts: number[] }[] {
  // 同じ予定の写しは、共通の ID（iCalUID）が同じものだけ（題名だけが同じ別の予定は、まとめない）
  const key = (e: GEvent) => (e.uid ? `${e.uid}\u0000${e.start}\u0000${e.end}` : `id:${e.id}`);
  const freed = new Set(events.filter((e) => e.busy === false || e.myResponse === "declined").map(key));
  const off = s.tzOffsetMin * 60000;
  const holidays = new Set<number>();
  // 終日の予定は「その日（作った人の暦）」の 0:00 から。日付だけの文字列は時差で直す
  const dayAt = (iso: string) => Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) - off;
  for (const e of events) if (e.allDay && holidayCals.has(e.calendarId)) for (let t = dayAt(e.start); t < dayAt(e.end); t += 86400_000) holidays.add(t);
  const busy = events
    .filter((e) => !freed.has(key(e)) && !holidayCals.has(e.calendarId))
    .filter((e) => (e.allDay ? e.busy === true : Date.parse(e.end) - Date.parse(e.start) < 86400_000))
    .map((e) => (e.allDay ? { a: dayAt(e.start), b: dayAt(e.end) } : { a: Date.parse(e.start), b: Date.parse(e.end) }))
    .filter((x) => Number.isFinite(x.a) && Number.isFinite(x.b) && x.b > x.a)
    .sort((p, q) => p.a - q.a);
  const dur = s.durationMin * 60000;
  const buf = s.bufferMin * 60000;
  const step = (s.durationMin === 15 ? 15 : 30) * 60000;
  const out: { day: Day; starts: number[] }[] = [];
  for (const day of bookingDays(now, s)) {
    const starts: number[] = [];
    const skip = (s.skipWeekend && (day.wd === 0 || day.wd === 6)) || (s.skipHoliday && holidays.has(day.at));
    if (!skip) {
      const a = day.at + toMin(s.dayStart) * 60000;
      const b = day.at + toMin(s.dayEnd) * 60000;
      for (let t = a; t + dur <= b; t += step) {
        if (t < now) continue;
        const lo = t - buf;
        const hi = t + dur + buf;
        if (!busy.some((x) => x.a < hi && x.b > lo)) starts.push(t);
      }
    }
    out.push({ day, starts });
  }
  return out;
}

type Counted = { slots: { day: Day; starts: number[] }[]; events: GEvent[]; hol: Set<string>; target: string };
const cache = new Map<string, { at: number; v: Counted }>();
async function slotsFor(db: SqlDb, g: Google, s: Stored, token: string, now: number, fresh = false): Promise<Counted | null> {
  const c = cache.get(token);
  if (!fresh && c && now - c.at < CACHE_MS && now >= c.at) return c.v;
  const v = await countSlots(db, g, s, token, now).catch((e) => {
    console.error(`booking ${token.slice(0, 6)}: 空き枠を数えられない`, e instanceof Error ? e.message : e);
    return null;
  });
  if (cache.size > 500) cache.clear();
  if (v) cache.set(token, { at: now, v });
  else cache.delete(token);
  return v;
}

type Cal = Awaited<ReturnType<Google["calendars"]>>["calendars"][number];
/**
 * 予約を入れるカレンダー。Google をつなぎ直すとアカウントの ID が変わり、リンクに入れた ID が古くなる。
 * そのときは、同じカレンダー（Google のカレンダー ID）で自分が書けるものが 1 つだけなら、それに読み替える
 */
export function resolveTarget(calendars: Cal[], calendarId: string): Cal | null {
  const exact = calendars.find((c) => c.id === calendarId && c.writable);
  if (exact) return exact;
  const calOf = (id: string) => {
    try {
      return decodeURIComponent(id.slice(2).split("|")[1] ?? "");
    } catch {
      return "";
    }
  };
  const want = calOf(calendarId);
  const same = calendars.filter((c) => c.writable && want !== "" && calOf(c.id) === want);
  return same.length === 1 ? same[0] : null;
}

/**
 * リンクの持ち主の空き枠を Google から数える。二重の予約を防ぐため、自分が書けるカレンダー（自分の予定が入るところ）が
 * 1 つでも読めなければ数えない。読むだけのカレンダー（購読・人のカレンダー）や、つなぎ直しが要るほかのアカウントが
 * 読めないときは、それを除いて数える（1 つの古い購読のせいで、リンクがずっと使えなくならないように）
 */
async function countSlots(db: SqlDb, g: Google, s: Stored, token: string, now: number): Promise<Counted | null> {
  const tag = `booking ${token.slice(0, 6)}`;
  // 前の日（作った人の暦）から数える：日付が変わる前に開いたページの枠を、変わったあとに送っても受け付けるため
  const days = bookingDays(now - 86400_000, { ...s, days: s.days + 1 });
  const from = new Date(days[0].at - 86400_000).toISOString();
  const to = new Date(days[days.length - 1].at + 2 * 86400_000).toISOString();
  const { calendars, errors: ce } = await g.calendars(s.uid);
  const target = resolveTarget(calendars, s.calendarId);
  if (!target) {
    console.error(`${tag}: 予約を入れるカレンダーが見つからない（つなぎ直し・権限）`, ce.map((e) => e.message).join(" / "));
    return null;
  }
  if (target.id !== s.calendarId) {
    put(db, KEY(token), JSON.stringify({ ...s, calendarId: target.id } satisfies Stored), new Date(now).toISOString());
    s.calendarId = target.id;
    console.error(`${tag}: カレンダーの ID を読み替えた（Google のつなぎ直し）`);
  }
  if (ce.length) {
    // 読めないアカウント：つなぎ直しが要ると分かっているもの以外は、数えない（その人の予定が見えないので）
    const broken = new Set(g.accounts(s.uid).filter((a) => a.broken).map((a) => a.email));
    const fatal = ce.filter((e) => !broken.has(e.account) || e.account === target.account);
    console.error(`${tag}: 読めないアカウント`, ce.map((e) => `${e.account}: ${e.message}`).join(" / "));
    if (fatal.length) return null;
  }
  if (!calendars.length) return null;
  const { events, errors } = await g.events(s.uid, from, to, calendars.map((c) => c.id));
  if (errors.length) {
    const writable = new Set(calendars.filter((c) => c.writable).map((c) => c.id));
    console.error(`${tag}: 読めないカレンダー`, errors.map((e) => e.message).join(" / "));
    if (errors.some((e) => writable.has(e.calendar))) return null;
  }
  const hol = new Set(calendars.filter((c) => isHolidayCal(c.title, c.id)).map((c) => c.id));
  return { slots: bookableSlots(events, hol, s, now), events, hol, target: target.id };
}

/** 画面向け：リンクが今使えるか（使えなければ、その理由） */
export async function bookingProblem(db: SqlDb, g: Google, uid: string, now: number): Promise<string | null> {
  const b = bookingOf(db, uid);
  if (!b) return null;
  const s = load(db, b.token);
  if (!s) return null;
  const v = await slotsFor(db, g, s, b.token, now, true);
  if (v) return null;
  const { calendars } = await g.calendars(uid).catch(() => ({ calendars: [] as Cal[] }));
  if (!resolveTarget(calendars, s.calendarId)) return "予約を入れるカレンダーが見つかりません。設定でカレンダーを選び直して保存してください";
  return "Google のカレンダーを読めないため、今は相手に空き枠を出せません。設定の「アカウント」で Google をつなぎ直してください";
}

// ---- 回数の制限 ----

function hits(db: SqlDb, kind: string, k: string, since: number): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM booking_hits WHERE kind = ? AND k = ? AND at >= ?").get(kind, k, since) as { n: number }).n);
}
function hit(db: SqlDb, kind: string, k: string, now: number) {
  db.prepare("DELETE FROM booking_hits WHERE at < ?").run(now - 2 * 86400_000);
  db.prepare("INSERT INTO booking_hits (at, kind, k) VALUES (?, ?, ?)").run(now, kind, k);
}

// ---- ページ ----

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const p2 = (n: number) => String(n).padStart(2, "0");
function hm(t: number, s: BookingSettings) {
  const x = new Date(t + s.tzOffsetMin * 60000);
  return `${p2(x.getUTCHours())}:${p2(x.getUTCMinutes())}`;
}
function dayLabel(t: number, s: BookingSettings) {
  const x = new Date(t + s.tzOffsetMin * 60000);
  return `${x.getUTCMonth() + 1}/${x.getUTCDate()} (${WD[x.getUTCDay()]})`;
}
const tzLabel = (s: BookingSettings) => (s.tzOffsetMin === 540 ? "日本時間" : `UTC${s.tzOffsetMin >= 0 ? "+" : "-"}${Math.floor(Math.abs(s.tzOffsetMin) / 60)}${Math.abs(s.tzOffsetMin) % 60 ? `:${p2(Math.abs(s.tzOffsetMin) % 60)}` : ""}`);
const durLabel = (m: number) => (m < 60 ? `${m}分` : m % 60 ? `${Math.floor(m / 60)}時間${m % 60}分` : `${m / 60}時間`);

export const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  // no-referrer だと、フォームの送信に「Origin: null」が付き、同じサイトからの予約と分からなくなる。
  // same-origin なら、ほかのサイト（Meet の URL など）へはリンクの URL を渡さない
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function page(title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${esc(title)}</title>
<style>
:root{--ink:#0b0c0c;--muted:#5a625f;--line:#dfe3e1;--bg:#fff;--soft:#f3f5f4;--mint:#0b7552;--on:#fff}
@media (prefers-color-scheme: dark){:root{--ink:#f4f6f5;--muted:#a3aba8;--line:#2a2f2d;--bg:#0b0c0c;--soft:#161918;--mint:#6fe3bb;--on:#0b0c0c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font-family:"Hiragino Sans","Noto Sans JP","Yu Gothic",system-ui,sans-serif;line-height:1.7}
main{max-width:720px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:22px;line-height:1.4;margin:0 0 4px}.sub{color:var(--muted);margin:0 0 24px;font-size:14px}
.day{display:grid;grid-template-columns:96px 1fr;gap:12px;padding:12px 0;border-top:1px solid var(--line)}
.day:last-of-type{border-bottom:1px solid var(--line)}.dl{font-size:14px;padding-top:6px}.none{color:var(--muted);font-size:13px;padding-top:6px}
.chips{display:flex;flex-wrap:wrap;gap:8px}
a.chip{display:inline-block;min-width:72px;text-align:center;padding:6px 10px;border:1px solid var(--line);border-radius:8px;color:var(--ink);text-decoration:none;font-size:14px}
a.chip:hover,a.chip:focus-visible{background:var(--mint);color:var(--on);border-color:var(--mint)}
.nav{display:flex;justify-content:space-between;margin-top:16px}.nav a,.nav span{font-size:14px;color:var(--mint);text-decoration:none}.nav span{color:var(--muted)}
form{display:grid;gap:14px;margin-top:8px}label{display:grid;gap:4px;font-size:14px}
input,textarea{font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--ink)}
textarea{min-height:88px}.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
.actions{display:flex;gap:12px;justify-content:flex-end;align-items:center}.actions a{color:var(--muted);font-size:14px}
button{font:inherit;padding:8px 20px;border-radius:8px;border:0;background:var(--mint);color:var(--on);cursor:pointer}
.box{background:var(--soft);border-radius:12px;padding:16px 20px}.err{color:#c0392b}
footer{margin-top:40px;color:var(--muted);font-size:12px}
</style></head><body><main>${body}<footer>myrec の日程調整ページ。予定の中身は表示していません。</footer></main></body></html>`,
    { status, headers: HEADERS },
  );
}

const notFound = () => page("見つかりません", "<h1>見つかりません</h1><p>このリンクは止められたか、正しくありません。</p>", 404);
const unavailable = () => page("表示できません", "<h1>今は空き枠を表示できません</h1><p>しばらくしてから、もう一度開いてください。</p>", 503);
const tooMany = () => page("しばらくお待ちください", "<h1>しばらくお待ちください</h1><p>短い時間に多く開かれたため、少し待ってからもう一度開いてください。</p>", 429);

function header(s: BookingSettings) {
  return `<h1>${esc(s.title)}</h1><p class="sub">${durLabel(s.durationMin)}${s.meet ? "・Google Meet" : ""}・${tzLabel(s)}</p>`;
}

/** GET /b/<token>（?w=週 ・ ?slot=開始） */
export async function bookingPage(db: SqlDb, g: Google, token: string, url: URL, ip: string, now: number): Promise<Response> {
  const s = load(db, token);
  if (!s) return notFound();
  if (hits(db, "view", ip, now - 10 * 60000) >= LIMITS.viewsPerIp10m || hits(db, "view-link", token, now - 10 * 60000) >= LIMITS.viewsPerLink10m) return tooMany();
  hit(db, "view", ip, now);
  hit(db, "view-link", token, now);
  const r = await slotsFor(db, g, s, token, now);
  if (!r) return unavailable();
  const slotQ = url.searchParams.get("slot");
  if (slotQ !== null) {
    const t = Number(slotQ);
    const ok = Number.isSafeInteger(t) && r.slots.some((d) => d.starts.includes(t));
    if (!ok) return pickPage(s, r.slots, token, 0, "その時間はもう空いていません。別の時間を選んでください。");
    return formPage(s, token, t, {}, null);
  }
  const weeks = Math.ceil(r.slots.length / 7);
  const w = Math.min(Math.max(0, Math.floor(Number(url.searchParams.get("w") ?? 0)) || 0), Math.max(0, weeks - 1));
  return pickPage(s, r.slots, token, w, null);
}

function pickPage(s: BookingSettings, slots: { day: Day; starts: number[] }[], token: string, w: number, msg: string | null): Response {
  const weeks = Math.max(1, Math.ceil(slots.length / 7));
  const part = slots.slice(w * 7, w * 7 + 7);
  const rows = part
    .map(({ day, starts }) => {
      const chips = starts.length ? `<div class="chips">${starts.map((t) => `<a class="chip" href="/b/${token}?slot=${t}">${hm(t, s)}</a>`).join("")}</div>` : `<div class="none">空きなし</div>`;
      return `<div class="day"><div class="dl">${dayLabel(day.at, s)}</div>${chips}</div>`;
    })
    .join("");
  const any = slots.some((d) => d.starts.length);
  const nav = `<div class="nav">${w > 0 ? `<a href="/b/${token}?w=${w - 1}">‹ 前の週</a>` : "<span></span>"}${w < weeks - 1 ? `<a href="/b/${token}?w=${w + 1}">次の週 ›</a>` : "<span></span>"}</div>`;
  return page(s.title, `${header(s)}${msg ? `<p class="err">${esc(msg)}</p>` : ""}${any ? "<p>ご都合のよい開始時刻を選んでください。</p>" : "<p>今は予約できる時間がありません。</p>"}${rows}${weeks > 1 ? nav : ""}`, msg ? 409 : 200);
}

function formPage(s: BookingSettings, token: string, t: number, v: { name?: string; email?: string; note?: string }, err: string | null, status = 200): Response {
  const when = `${dayLabel(t, s)} ${hm(t, s)}-${hm(t + s.durationMin * 60000, s)}`;
  return page(
    s.title,
    `${header(s)}<div class="box"><strong>${esc(when)}</strong> で予約します</div>${err ? `<p class="err">${esc(err)}</p>` : ""}
<form method="post" action="/b/${token}">
<input type="hidden" name="slot" value="${t}">
<label>お名前<input name="name" required maxlength="60" autocomplete="name" value="${esc(v.name ?? "")}"></label>
<label>メールアドレス（招待が届きます）<input name="email" type="email" required maxlength="254" autocomplete="email" value="${esc(v.email ?? "")}"></label>
<label>ご用件（任意）<textarea name="note" maxlength="500">${esc(v.note ?? "")}</textarea></label>
<div class="hp" aria-hidden="true"><label>空欄のまま<input name="website" tabindex="-1" autocomplete="off"></label></div>
<div class="actions"><a href="/b/${token}">戻る</a><button type="submit">予約する</button></div>
</form>`,
    status,
  );
}

/** Google の予定の ID（base32hex の小文字。a〜v・0〜9） */
function newEventId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let out = "";
  for (const x of b) out += "0123456789abcdefghijklmnopqrstuv"[x & 31] + "0123456789abcdefghijklmnopqrstuv"[x >> 3];
  return out;
}

/**
 * 予定を入れる。ID を先に決めておき、失敗に見えても実はできていた（通信が途中で切れた等）ならそれを使う（二重に入れない）。
 * Meet を付けられないカレンダー（管理者が止めている等）なら、Meet なしでもう 1 度入れる
 */
async function insertOnce(g: Google, uid: string, ev: Partial<GEvent>, meet: boolean, token: string): Promise<GEvent | null> {
  const tag = `booking ${token.slice(0, 6)}`;
  for (const addMeet of meet ? [true, false] : [false]) {
    const id = newEventId();
    try {
      return await g.save(uid, { ...ev, addMeet, newId: id }, "all");
    } catch (e) {
      console.error(`${tag}: 予定を入れられない（Meet ${addMeet ? "あり" : "なし"}）`, e instanceof Error ? e.message : e);
      const got = await g.get(uid, `${ev.calendarId}|${encodeURIComponent(id)}`).catch(() => null);
      if (got) return got;
      // 権限がない・カレンダーがないときは、Meet を外しても変わらない
      if (e instanceof HttpError && (e.status === 403 || e.status === 404)) return null;
    }
  }
  return null;
}

/** 同じリンクへの予約は 1 つずつ（空きを確かめてから予定を入れるまでに、別の予約が割り込まないよう） */
const inFlight = new Set<string>();

/** POST /b/<token>：名前・メール・ご用件で予約する */
export async function bookingSubmit(db: SqlDb, g: Google, token: string, form: URLSearchParams, ip: string, now: number, sameOrigin: boolean): Promise<Response> {
  const s = load(db, token);
  if (!s) return notFound();
  // ほかのサイトのページから送らせる（訪れた人の IP を借りる）のを断る
  if (!sameOrigin) return page("受け付けられません", `${header(s)}<p class="err">このページから予約してください。</p>`, 403);
  // 送られたものは（成功しなくても）すべて数える。Google への問い合わせを繰り返させないため
  if (hits(db, "post", ip, now - 10 * 60000) >= LIMITS.postsPerIp10m || hits(db, "post-link", token, now - 3600_000) >= LIMITS.postsPerLink1h) {
    return page("しばらくお待ちください", `${header(s)}<p>短い時間に多く送られたため、少し待ってからもう一度試してください。</p>`, 429);
  }
  hit(db, "post", ip, now);
  hit(db, "post-link", token, now);
  const t = Number(form.get("slot"));
  if (!Number.isSafeInteger(t)) return notFound();
  const v = { name: noUrl(clean(form.get("name") ?? "", 60)), email: (form.get("email") ?? "").trim().slice(0, 254), note: (form.get("note") ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, " ").trim().slice(0, 500) };
  v.note = noUrl(v.note);
  // 人には見えない欄が埋まっていたら機械とみなし、何もせず受け付けたように見せる
  if ((form.get("website") ?? "") !== "") return page("予約しました", `${header(s)}<h1>受け付けました</h1>`);
  if (!v.name) return formPage(s, token, t, v, "お名前を入れてください", 400);
  if (!EMAIL_RE.test(v.email)) return formPage(s, token, t, v, "メールアドレスが正しくありません", 400);
  if (hits(db, "book", ip, now - 3600_000) >= LIMITS.booksPerIp1h || hits(db, "book-link", token, now - 86400_000) >= LIMITS.booksPerLink1d) {
    return page("しばらくお待ちください", `${header(s)}<p>予約が多いため、今は受け付けられません。時間をおいてもう一度試してください。</p>`, 429);
  }
  if (inFlight.has(token)) return formPage(s, token, t, v, "ほかの予約を受け付けています。少し待ってからもう一度押してください", 409);
  inFlight.add(token);
  try {
    // 予約の直前は、使い回さず数え直す
    const r = await slotsFor(db, g, s, token, now, true);
    if (!r) return page("予約できませんでした", `${header(s)}<p class="err">今は予約を受け付けられません。時間をおいてもう一度試すか、相手の方に直接ご連絡ください。</p>`, 503);
    // 日付が変わる前に開いたページの枠も受け付ける（前の日から数え直した枠に入っていて、まだ先の時刻なら）
    // （日付が変わってから 1 時間まで。それより後は今の枠だけ）
    const todayAt = (r.slots[0]?.day.at ?? now) - 86400_000;
    const justAfterMidnight = now - todayAt < 3600_000;
    const wide = justAfterMidnight ? bookableSlots(r.events, r.hol, { ...s, days: s.days + 1 }, now - 86400_000) : [];
    const free = r.slots.some((d) => d.starts.includes(t)) || (t > now && wide.some((d) => d.starts.includes(t)));
    if (!free) return pickPage(s, r.slots, token, 0, "その時間はもう空いていません。別の時間を選んでください。");
    const notes = `${v.note ? `ご用件：${v.note}\n\n` : ""}myrec の日程調整リンクから予約されました。`;
    const ev = { calendarId: r.target, title: `${s.title}（${v.name}）`, start: new Date(t).toISOString(), end: new Date(t + s.durationMin * 60000).toISOString(), notes, attendees: [{ name: v.name, email: v.email }] };
    const made = await insertOnce(g, s.uid, ev, s.meet, token);
    if (!made) return page("予約できませんでした", `${header(s)}<p class="err">予約できませんでした。少し待ってからもう一度試してください。</p>`, 502);
    // 予約の回数は、入ったものだけ数える（失敗したあとのやり直しで断られないように）
    hit(db, "book", ip, now);
    hit(db, "book-link", token, now);
    cache.delete(token);
    const when = `${dayLabel(t, s)} ${hm(t, s)}-${hm(t + s.durationMin * 60000, s)}`;
    const meet = made.meet && /^https:\/\/meet\.google\.com\/[a-z-]+$/.test(made.meet) ? `<p>Google Meet：<a href="${esc(made.meet)}">${esc(made.meet)}</a></p>` : "";
    return page("予約しました", `${header(s)}<div class="box"><strong>${esc(when)}</strong> で予約しました。</div><p>${esc(v.email)} に招待を送りました。</p>${meet}`);
  } catch (e) {
    console.error(`booking ${token.slice(0, 6)}: 予約の途中で失敗`, e instanceof Error ? e.message : e);
    return page("予約できませんでした", `${header(s)}<p class="err">予約できませんでした。少し待ってからもう一度試してください。</p>`, 502);
  } finally {
    inFlight.delete(token);
  }
}
