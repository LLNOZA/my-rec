// 17.65 日程調整リンク：本番で予約が止まらないための守り（つなぎ直し・読めないカレンダー・Google の失敗・日付の変わり目）
import assert from "node:assert/strict";
import { test } from "node:test";
import { setup, type TestCtx } from "./helpers.ts";

const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString("base64url")}.y`;

/** 失敗のしかたを切り替えられる偽の Google */
function fakeGoogle() {
  const knobs = { teamFails: false, primaryFails: false, insert: "ok" as "ok" | "lost-reply" | "meet-refused" | "fail" };
  const made = new Map<string, any>();
  let inserts = 0;
  const f: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init?.body ? JSON.parse(String(init.body)) : null;
    const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
    if (url.startsWith("https://oauth2.googleapis.com/token")) return j({ access_token: "at1", refresh_token: "rt1", expires_in: 3600, scope: "openid email https://www.googleapis.com/auth/calendar", id_token: idToken("me@a.example") });
    if (url.includes("/users/me/calendarList")) return j({ items: [{ id: "primary@a", summary: "me@a.example", accessRole: "owner", primary: true }, { id: "team@a", summary: "チーム", accessRole: "reader" }, { id: "ja#holiday", summary: "祝日", accessRole: "reader" }] });
    const one = /\/calendars\/([^/]+)\/events\/([^/?]+)/.exec(url);
    if (one && method === "GET") {
      const e = made.get(decodeURIComponent(one[2]));
      return e ? j(e) : j({ error: { message: "Not Found" } }, 404);
    }
    const m = /\/calendars\/([^/]+)\/events/.exec(url);
    if (m) {
      const cal = decodeURIComponent(m[1]);
      if (method === "GET") {
        if (cal === "team@a" && knobs.teamFails) return j({ error: { message: "Forbidden" } }, 403);
        if (cal === "primary@a" && knobs.primaryFails) return j({ error: { message: "Backend Error" } }, 500);
        return j({ items: [] });
      }
      if (method === "POST") {
        inserts++;
        const ev = { ...body, organizer: { self: true }, ...(body.conferenceData ? { hangoutLink: "https://meet.google.com/abc-defg-hij" } : {}) };
        if (knobs.insert === "fail") return j({ error: { message: "Backend Error" } }, 500);
        if (knobs.insert === "meet-refused" && body.conferenceData) return j({ error: { message: "Invalid conference type value." } }, 400);
        made.set(body.id, ev);
        // できたのに、返事が届かない（通信が切れた）
        if (knobs.insert === "lost-reply") return j({ error: { message: "Backend Error" } }, 503);
        return j(ev);
      }
    }
    return j({ error: { message: "unknown" } }, 404);
  };
  return { f, knobs, made, inserts: () => inserts };
}

const BASE = { title: "打ち合わせ", durationMin: 30, bufferMin: 0, meet: true, days: 7, dayStart: "10:00", dayEnd: "13:00", skipWeekend: true, skipHoliday: true, tzOffsetMin: 540 };
// 11/11 (水) 10:00 JST
const T = Date.parse("2026-11-11T01:00:00Z");

async function connect(c: TestCtx) {
  const state = new URL((await c.req("POST", "/v1/google/connect", {})).json.url).searchParams.get("state")!;
  await fetch(`${c.base}/v1/google/callback?code=c1&state=${state}`);
  await fetch(`${c.base}/v1/google/confirm`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: c.base, "Sec-Fetch-Site": "same-origin" }, body: new URLSearchParams({ state, code: "c1", action: "connect" }).toString() });
}

async function start() {
  const g = fakeGoogle();
  const c = await setup({ env: { RECALL_MODE: "mock" }, googleFetch: g.f, fakeClock: true });
  await c.req("PUT", "/v1/config", { googleClientId: "123-abc.apps.googleusercontent.com", googleClientSecret: "GOCSPX-abcdefghijklmnop" });
  await connect(c);
  const mine = (await c.req("GET", "/v1/google/calendars")).json.calendars.find((x: any) => x.default).id;
  const made = await c.req("POST", "/v1/booking", { ...BASE, calendarId: mine });
  assert.equal(made.status, 200);
  const path = new URL(made.json.link.url).pathname;
  const book = (slot: number, ip = "1.1.1.1", email = "y@x.example") =>
    fetch(c.base + path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Forwarded-For": ip, Origin: c.base, "Sec-Fetch-Site": "same-origin" }, body: new URLSearchParams({ slot: String(slot), name: "山田", email }).toString() });
  return { g, c, path, book, mine };
}

test("Google をつなぎ直して ID が変わっても、リンクはそのまま予約でき、画面にも問題は出ない", async () => {
  const { g, c, path, book, mine } = await start();
  try {
    const acc = (await c.req("GET", "/v1/google/accounts")).json.accounts[0].id;
    assert.equal((await c.req("DELETE", `/v1/google/accounts/${acc}`)).status, 200);
    await connect(c);
    const now = (await c.req("GET", "/v1/google/calendars")).json.calendars.find((x: any) => x.default).id;
    assert.notEqual(now, mine, "つなぎ直すと ID が変わる");
    assert.equal((await c.req("GET", "/v1/booking")).json.problem, null);
    const r = await book(T);
    assert.equal(r.status, 200, await r.clone().text());
    assert.match(await r.text(), /予約しました/);
    assert.equal(g.made.size, 1);
    // 読み替えた ID を覚える
    assert.equal((await c.req("GET", "/v1/booking")).json.link.calendarId, now);
  } finally {
    await c.close();
  }
});

test("読むだけのカレンダーが読めなくても枠を出す。自分のカレンダーが読めなければ出さず、画面に理由が出る", async () => {
  const { g, c, path, book } = await start();
  try {
    g.knobs.teamFails = true;
    assert.match(await (await fetch(c.base + path)).text(), new RegExp(`slot=${T}`));
    assert.equal((await book(T)).status, 200);
    g.knobs.primaryFails = true;
    c.clock.t += 60_000;
    assert.equal((await fetch(c.base + path)).status, 503);
    const r = await book(T + 1800_000);
    assert.equal(r.status, 503);
    assert.match(await r.text(), /今は予約を受け付けられません/);
    assert.match((await c.req("GET", "/v1/booking")).json.problem, /読めない/);
  } finally {
    await c.close();
  }
});

test("返事が届かなくても、できていれば予約できたと出す（二重に入れない）。Meet を断られたら Meet なしで入れる", async () => {
  const { g, c, book } = await start();
  try {
    g.knobs.insert = "lost-reply";
    const a = await book(T);
    assert.equal(a.status, 200);
    assert.match(await a.text(), /予約しました/);
    assert.equal(g.inserts(), 1, "入れ直さない");
    g.knobs.insert = "meet-refused";
    const b = await book(T + 1800_000);
    assert.equal(b.status, 200);
    const html = await b.text();
    assert.match(html, /予約しました/);
    assert.doesNotMatch(html, /meet\.google\.com/);
    assert.equal(g.made.size, 2);
  } finally {
    await c.close();
  }
});

test("失敗した予約は回数に数えない。HEAD はリンクがあれば 200", async () => {
  const { g, c, path, book } = await start();
  try {
    g.knobs.insert = "fail";
    for (let i = 0; i < 6; i++) assert.equal((await book(T, "9.9.9.9")).status, 502);
    g.knobs.insert = "ok";
    assert.equal((await book(T, "9.9.9.9")).status, 200, "失敗のあとでも予約できる");
    assert.equal((await fetch(c.base + path, { method: "HEAD" })).status, 200);
    assert.equal((await fetch(c.base + "/b/AAAAAAAAAAAAAAAAAAAAAAAA", { method: "HEAD" })).status, 404);
  } finally {
    await c.close();
  }
});

test("日付が変わる前に開いたページの枠は、変わってから 1 時間まで受け付ける。それより後に今日の枠は受け付けない", async () => {
  const { c, path, book } = await start();
  try {
    c.clock.t = Date.parse("2026-11-10T14:59:00Z"); // 11/10 23:59 JST
    assert.match(await (await fetch(c.base + path)).text(), new RegExp(`slot=${T}`));
    c.clock.t = Date.parse("2026-11-10T15:05:00Z"); // 11/11 0:05 JST
    assert.equal((await book(T)).status, 200);
    c.clock.t = Date.parse("2026-11-10T16:30:00Z"); // 11/11 1:30 JST
    assert.equal((await book(T + 1800_000)).status, 409, "今日の枠は出していない");
  } finally {
    await c.close();
  }
});
