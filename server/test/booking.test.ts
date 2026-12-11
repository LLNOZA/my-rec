import assert from "node:assert/strict";
import { test } from "node:test";
import { bookableSlots, type BookingSettings } from "../src/booking.ts";
import { ipKey } from "../src/router.ts";
import type { GEvent } from "../src/google.ts";
import { setup } from "./helpers.ts";

const S: BookingSettings = { title: "打ち合わせ", durationMin: 60, bufferMin: 0, meet: false, calendarId: "g:a|p", days: 7, dayStart: "10:00", dayEnd: "13:00", skipWeekend: true, skipHoliday: true, tzOffsetMin: 540 };
// 2026-11-10 (火) 09:00 JST
const NOW = Date.parse("2026-11-10T00:00:00Z");
let seq = 0;
const ev = (o: Partial<GEvent>): GEvent => ({ id: `e${seq++}`, calendarId: "g:a|p", title: "t", start: "", end: "", allDay: false, location: "", notes: "", url: null, attendees: [], organizerIsSelf: true, recurring: false, writable: true, source: "google", ...o });
const jst = (d: string, hm: string) => new Date(`${d}T${hm}:00+09:00`).toISOString();
const times = (r: ReturnType<typeof bookableSlots>, day: number) => r[day].starts.map((t) => new Date(t + 9 * 3600_000).toISOString().slice(11, 16));

test("予約できる時刻：明日から。土日・祝日を除く。予定・前後の余白をよける。「空き」・断った・24 時間以上・「予定あり」でない終日は数えない", () => {
  const evs = [
    ev({ title: "会議", start: jst("2026-11-11", "11:00"), end: jst("2026-11-11", "11:30") }),
    ev({ title: "空き", start: jst("2026-11-12", "10:00"), end: jst("2026-11-12", "13:00"), busy: false }),
    // 同じ予定の別のコピーが「空き」なら空き（17.62）
    ev({ title: "共有", uid: "u1", start: jst("2026-11-13", "10:00"), end: jst("2026-11-13", "13:00") }),
    ev({ title: "共有", uid: "u1", calendarId: "g:b|p", start: jst("2026-11-13", "10:00"), end: jst("2026-11-13", "13:00"), myResponse: "declined" }),
    ev({ title: "出張", start: jst("2026-11-15", "17:00"), end: jst("2026-11-17", "18:00") }),
    ev({ title: "メモ", allDay: true, start: "2026-11-16T00:00:00", end: "2026-11-17T00:00:00" }),
    ev({ title: "休み", allDay: true, busy: true, start: "2026-11-17T00:00:00", end: "2026-11-18T00:00:00" }),
    ev({ title: "勤労感謝の日", allDay: true, calendarId: "g:a|hol", start: "2026-11-11T00:00:00", end: "2026-11-12T00:00:00" }),
  ];
  // 題名と時刻が同じでも、共通の ID がなければ別の予定（断った方が、もう一方を空けない）
  evs.push(ev({ title: "会議", start: jst("2026-11-11", "11:00"), end: jst("2026-11-11", "11:30"), myResponse: "declined" }));
  const r = bookableSlots(evs, new Set(), S, NOW);
  assert.equal(r.length, 7);
  assert.equal(r[0].day.d, 11, "明日から");
  assert.deepEqual(times(r, 0), ["10:00", "11:30", "12:00"]);
  assert.deepEqual(times(r, 1), ["10:00", "10:30", "11:00", "11:30", "12:00"]);
  assert.deepEqual(times(r, 2), ["10:00", "10:30", "11:00", "11:30", "12:00"]);
  assert.deepEqual(times(r, 3), [], "土曜");
  assert.deepEqual(times(r, 5), ["10:00", "10:30", "11:00", "11:30", "12:00"], "複数日にまたがる予定・「予定あり」でない終日は数えない");
  assert.deepEqual(times(r, 6), [], "「予定あり」の終日はふさぐ");
  // 余白 30 分
  assert.deepEqual(times(bookableSlots(evs, new Set(), { ...S, bufferMin: 30 }, NOW), 0), ["12:00"]);
  // 祝日のカレンダー（祝日は休み）
  const h = bookableSlots(evs, new Set(["g:a|hol"]), S, NOW);
  assert.deepEqual(times(h, 0), [], "祝日");
  assert.deepEqual(times(bookableSlots(evs, new Set(["g:a|hol"]), { ...S, skipHoliday: false }, NOW), 0), ["10:00", "11:30", "12:00"]);
});

test("回数の制限の IP：IPv6 は /64 でまとめる", () => {
  assert.equal(ipKey("2001:db8:1:2:3:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:db8:1:2::9"), "2001:db8:1:2::/64");
  assert.equal(ipKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipKey(" 1.2.3.4 "), "1.2.3.4");
  assert.equal(ipKey("::ffff:1.2.3.4"), "1.2.3.4");
});

const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString("base64url")}.y`;

function fakeGoogle() {
  const calls: { method: string; url: string; body: any }[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url, body });
    const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
    if (url.startsWith("https://oauth2.googleapis.com/token")) return j({ access_token: "at1", refresh_token: "rt1", expires_in: 3600, scope: "openid email https://www.googleapis.com/auth/calendar", id_token: idToken("me@a.example") });
    if (url.includes("/users/me/calendarList")) return j({ items: [{ id: "primary@a", summary: "me@a.example", accessRole: "owner", primary: true }, { id: "boss@a", summary: "上司", accessRole: "reader" }, { id: "ja#holiday", summary: "日本の祝日", accessRole: "reader" }] });
    const m = /\/calendars\/([^/]+)\/events/.exec(url);
    if (m) {
      const cal = decodeURIComponent(m[1]);
      if (method === "GET") {
        if (cal === "boss@a") return j({ items: [{ id: "b1", summary: "極秘の人事面談", start: { dateTime: "2026-11-11T01:00:00Z" }, end: { dateTime: "2026-11-11T02:00:00Z" } }] });
        return j({ items: [] });
      }
      if (method === "POST") return j({ id: "new1", organizer: { self: true }, ...body, ...(body.conferenceData ? { hangoutLink: "https://meet.google.com/new-meet-xyz" } : {}) });
    }
    return j({ error: { message: "unknown" } }, 404);
  };
  return { f, calls };
}

const form = (base: string, path: string, o: Record<string, string>, ip = "1.1.1.1") =>
  // ブラウザと同じく、ページの Origin と Sec-Fetch-Site を付けて送る
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": ip, Origin: new URL(base).origin, "Sec-Fetch-Site": "same-origin" }, body: new URLSearchParams(o).toString() });

test("日程調整リンク：作る・相手のページ（予定の中身は出さない）・予約（招待は相手だけ）・制限・止める", async () => {
  const g = fakeGoogle();
  const c = await setup({ env: { RECALL_MODE: "mock" }, googleFetch: g.f, fakeClock: true });
  try {
    await c.req("PUT", "/v1/config", { googleClientId: "123-abc.apps.googleusercontent.com", googleClientSecret: "GOCSPX-abcdefghijklmnop" });
    const state = new URL((await c.req("POST", "/v1/google/connect", {})).json.url).searchParams.get("state")!;
    await fetch(`${c.base}/v1/google/callback?code=c1&state=${state}`);
    await form(c.base, "/v1/google/confirm", { state, code: "c1", action: "connect" });
    const cals = (await c.req("GET", "/v1/google/calendars")).json.calendars;
    const mine = cals.find((x: any) => x.default).id;
    const boss = cals.find((x: any) => x.title === "上司").id;

    assert.equal((await c.req("GET", "/v1/booking")).json.link, null);
    const base = { title: "営業との打ち合わせ", durationMin: 60, bufferMin: 0, meet: true, days: 14, dayStart: "10:00", dayEnd: "13:00", skipWeekend: true, skipHoliday: true, tzOffsetMin: 540 };
    // 書けないカレンダー・ほかの人のカレンダー・おかしな値は断る
    assert.equal((await c.req("POST", "/v1/booking", { ...base, calendarId: boss })).status, 400);
    assert.equal((await c.req("POST", "/v1/booking", { ...base, calendarId: "g:someone|x" })).status, 400);
    assert.equal((await c.req("POST", "/v1/booking", { ...base, calendarId: mine, durationMin: 7 })).status, 400);
    assert.equal((await c.req("POST", "/v1/booking", { ...base, calendarId: mine, dayStart: "13:00", dayEnd: "10:00" })).status, 400);
    assert.equal((await c.req("POST", "/v1/booking", { ...base, calendarId: mine, days: 400 })).status, 400);
    const made = await c.req("POST", "/v1/booking", { ...base, calendarId: mine, title: "<b>営業</b>との打ち合わせ" });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const u = new URL(made.json.link.url);
    assert.match(u.pathname, /^\/b\/[A-Za-z0-9_-]{24}$/);
    assert.match(await (await fetch(c.base + u.pathname)).text(), /<h1>&lt;b&gt;営業&lt;\/b&gt;との打ち合わせ<\/h1>/, "名前のタグは文字のまま");
    // 設定を変えてもリンクは同じ
    assert.equal((await c.req("POST", "/v1/booking", { ...base, calendarId: mine })).json.link.url, made.json.link.url);
    // ほかのユーザーには見えない
    assert.equal((await c.req("GET", "/v1/booking", undefined, c.otherUserToken())).json.link, null);

    // 相手のページ（ログインなし）
    const pg = await fetch(c.base + u.pathname);
    assert.equal(pg.status, 200);
    const html = await pg.text();
    assert.doesNotMatch(html, /極秘|人事面談|me@a\.example|上司/, "予定の中身・メール・カレンダー名は出さない");
    assert.match(pg.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.match(pg.headers.get("x-robots-tag") ?? "", /noindex/);
    // 11/11 (水) 10:00 は上司のカレンダーの予定でふさがる（空き枠はすべてのカレンダーを見る）
    const busyT = Date.parse("2026-11-11T01:00:00Z");
    const freeT = Date.parse("2026-11-11T03:00:00Z");
    assert.ok(!html.includes(`slot=${busyT}`));
    assert.ok(html.includes(`slot=${freeT}`));
    assert.match((await (await fetch(`${c.base}${u.pathname}?slot=${busyT}`)).text()), /もう空いていません/);
    assert.match((await (await fetch(`${c.base}${u.pathname}?slot=${freeT}`)).text()), /name="email"/);
    assert.equal((await fetch(`${c.base}/b/AAAAAAAAAAAAAAAAAAAAAAAA`)).status, 404);

    const posts = () => g.calls.filter((x) => x.method === "POST" && /\/calendars\/.*\/events/.test(x.url));
    // 機械（見えない欄が埋まっている）は予定を入れない
    assert.equal((await form(c.base, u.pathname, { slot: String(freeT), name: "bot", email: "b@x.example", website: "http://spam" })).status, 200);
    assert.equal(posts().length, 0);
    // おかしなメール・ふさがっている時間・JSON は断る
    assert.equal((await form(c.base, u.pathname, { slot: String(freeT), name: "山田", email: "bad" })).status, 400);
    const taken = await form(c.base, u.pathname, { slot: String(busyT), name: "山田", email: "y@x.example" });
    assert.equal(taken.status, 409);
    assert.match(await taken.text(), /もう空いていません/);
    assert.equal((await fetch(c.base + u.pathname, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 415);
    assert.equal(posts().length, 0);
    // ほかのサイトのページからの送信は断る
    const cross = await fetch(c.base + u.pathname, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" }, body: new URLSearchParams({ slot: String(freeT), name: "山田", email: "y@x.example" }).toString() });
    assert.equal(cross.status, 403);
    // 「Origin: null」は、同じサイトから（Sec-Fetch-Site: same-origin）のときだけ通す。ほかのサイト・不明は断る
    const nullFrom = (site: string | null) =>
      fetch(c.base + u.pathname, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "null", ...(site ? { "Sec-Fetch-Site": site } : {}) }, body: new URLSearchParams({ slot: String(busyT), name: "山田", email: "y@x.example" }).toString() });
    assert.equal((await nullFrom("cross-site")).status, 403);
    assert.equal((await nullFrom(null)).status, 403);
    assert.equal((await nullFrom("same-origin")).status, 409, "同じサイトからなら受け付けて、空きを確かめる");
    assert.equal(posts().length, 0);
    // ページは、ほかのサイトへリンクの URL を渡さず、フォームの送信には本当の Origin が付く設定
    assert.equal((await fetch(c.base + u.pathname)).headers.get("referrer-policy"), "same-origin");
    // 予約する：選んだカレンダーに、相手だけを招待して入れる。名前のタグは文字のまま
    const ok = await form(c.base, u.pathname, { slot: String(freeT), name: "<script>山田</script>\n太郎", email: "y@x.example", note: "見積もり\nの相談 https://spam.example/x と www.spam.example と spam.com/a" });
    assert.equal(ok.status, 200);
    const done = await ok.text();
    assert.match(done, /予約しました/);
    assert.doesNotMatch(done, /<script>山田/);
    assert.match(done, /meet\.google\.com\/new-meet-xyz/);
    assert.equal(posts().length, 1);
    const p = posts()[0];
    assert.match(p.url, /\/calendars\/primary%40a\/events/);
    assert.match(p.url, /sendUpdates=all/);
    assert.deepEqual(p.body.attendees, [{ email: "y@x.example", displayName: "<script>山田</script> 太郎" }]);
    assert.equal(p.body.start.dateTime, new Date(freeT).toISOString());
    assert.equal(p.body.summary, "営業との打ち合わせ（<script>山田</script> 太郎）");
    assert.match(p.body.description, /ご用件：見積もり\nの相談/);
    assert.doesNotMatch(p.body.description, /spam/, "招待に載る欄から URL を除く");
    assert.ok(p.body.conferenceData);

    // 1 つの IP からの予約は 1 時間に 5 回まで
    for (let i = 0; i < 4; i++) assert.equal((await form(c.base, u.pathname, { slot: String(freeT - 3600_000), name: "x", email: "x@x.example" }, "2.2.2.2")).status, 200);
    assert.equal((await form(c.base, u.pathname, { slot: String(freeT - 3600_000), name: "x", email: "x@x.example" }, "1.1.1.1")).status, 200);
    assert.equal((await form(c.base, u.pathname, { slot: String(freeT - 3600_000), name: "x", email: "x@x.example" }, "2.2.2.2")).status, 200);
    assert.equal((await form(c.base, u.pathname, { slot: String(freeT - 3600_000), name: "x", email: "x@x.example" }, "2.2.2.2")).status, 429);

    // ページを開くのも 1 つの IP から 10 分に 120 回まで
    let last = 0;
    for (let i = 0; i < 125; i++) last = (await fetch(c.base + u.pathname, { headers: { "X-Forwarded-For": "3.3.3.3" } })).status;
    assert.equal(last, 429);

    // 止めると開けない
    assert.equal((await c.req("DELETE", "/v1/booking")).json.link, null);
    assert.equal((await fetch(c.base + u.pathname)).status, 404);
    assert.equal((await form(c.base, u.pathname, { slot: String(freeT), name: "山田", email: "y@x.example" })).status, 404);
    // 作り直すと別のリンク
    const again = await c.req("POST", "/v1/booking", { ...base, calendarId: mine });
    assert.notEqual(again.json.link.url, made.json.link.url);
  } finally {
    await c.close();
  }
});
