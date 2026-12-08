import assert from "node:assert/strict";
import { test } from "node:test";

/** 17.35 Google から戻る → 確認の画面 →「つなぐ」 */
async function connectVia(base: string, code: string, state: string, action = "connect"): Promise<Response> {
  await fetch(`${base}/v1/google/callback?code=${code}&state=${state}`);
  return fetch(`${base}/v1/google/confirm`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ state, code, action }).toString() });
}
import { emailOfIdToken, toEvent } from "../src/google.ts";
import { setup } from "./helpers.ts";

const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString("base64url")}.y`;

/** Google の窓口の偽物：トークン・カレンダーの一覧・予定の一覧・作成・変更・削除を覚える */
function fakeGoogle() {
  const calls: { method: string; url: string; body: any }[] = [];
  let refreshFails = false;
  const events: Record<string, any> = {
    e1: { id: "e1", summary: "定例", start: { dateTime: "2026-12-03T01:00:00Z" }, end: { dateTime: "2026-12-03T02:00:00Z" }, organizer: { self: true }, hangoutLink: "https://meet.google.com/abc-defg-hij", attendees: [{ email: "a@x.example", responseStatus: "accepted" }, { email: "me@a.example", self: true, organizer: true }] },
    e2: { id: "e2", summary: "祝日", start: { date: "2026-12-04" }, end: { date: "2026-12-05" } },
  };
  const f: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url, body });
    const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      if (body.grant_type === "authorization_code") return j({ access_token: "at1", refresh_token: "rt1", expires_in: 3600, scope: "openid email https://www.googleapis.com/auth/calendar", id_token: idToken(body.code === "c2" ? "Other@B.example" : "me@a.example") });
      if (refreshFails) return j({ error: "invalid_grant" }, 400);
      return j({ access_token: "at2", expires_in: 3600 });
    }
    if (url.startsWith("https://oauth2.googleapis.com/revoke")) return new Response("", { status: 200 });
    if (url.includes("/users/me/calendarList")) return j({ items: [{ id: "primary@a", summary: "me@a.example", backgroundColor: "#7c5cff", accessRole: "owner", primary: true }, { id: "ja#holiday", summary: "日本の祝日", backgroundColor: "#34a853", accessRole: "reader" }] });
    const mv = /\/calendars\/([^/]+)\/events\/([^/?]+)\/move\?/.exec(url);
    if (mv && method === "POST") return j({ ...events[decodeURIComponent(mv[2])], movedTo: new URL(url).searchParams.get("destination") });
    const m = /\/calendars\/([^/]+)\/events(?:\/([^/?]+))?/.exec(url);
    if (m) {
      const cal = decodeURIComponent(m[1]);
      if (method === "GET" && !m[2]) return j({ items: cal === "primary@a" ? [events.e1] : [events.e2] });
      if (method === "GET") return j(events[decodeURIComponent(m[2])]);
      if (method === "POST") {
        const e = { id: "new1", organizer: { self: true }, ...body, ...(body.conferenceData ? { hangoutLink: "https://meet.google.com/new-meet-xyz" } : {}) };
        events.new1 = e;
        return j(e);
      }
      if (method === "PATCH") {
        const cur = events[decodeURIComponent(m[2])];
        // Google の PATCH と同じく、入れ子（reminders）は混ぜる
        events[decodeURIComponent(m[2])] = { ...cur, ...body, ...(body.reminders && cur?.reminders ? { reminders: { ...cur.reminders, ...body.reminders } } : {}) };
        return j(events[decodeURIComponent(m[2])]);
      }
      if (method === "DELETE") return new Response(null, { status: 204 });
    }
    return j({ error: { message: "unknown" } }, 404);
  };
  return { f, calls, setRefreshFails: (v: boolean) => (refreshFails = v) };
}

test("Google：設定がなければ 503。つなぐ URL・戻ってくる・アカウント・カレンダー・予定・作る（招待・Meet）・直す・消す・出欠・外す", async () => {
  const g = fakeGoogle();
  const c = await setup({ env: { RECALL_MODE: "mock" }, googleFetch: g.f, fakeClock: true });
  try {
    assert.equal((await c.req("POST", "/v1/google/connect", {})).status, 503);
    // 管理者が設定する
    assert.equal((await c.req("PUT", "/v1/config", { googleClientId: "bad" })).status, 400);
    assert.equal((await c.req("PUT", "/v1/config", { googleClientId: "123-abc.apps.googleusercontent.com", googleClientSecret: "GOCSPX-abcdefghijklmnop" })).status, 200);
    const cfg = await c.req("GET", "/v1/config");
    assert.equal(cfg.json.googleConfigured, true);
    assert.match(cfg.json.googleRedirectUri, /\/v1\/google\/callback$/);
    assert.ok(!JSON.stringify(cfg.json).includes("GOCSPX"), "シークレットは返さない");
    // つなぐ
    const r = await c.req("POST", "/v1/google/connect", { loginHint: "me@a.example" });
    const u = new URL(r.json.url);
    assert.equal(u.searchParams.get("access_type"), "offline");
    assert.match(u.searchParams.get("scope")!, /auth\/calendar/);
    const state = u.searchParams.get("state")!;
    // 戻ってくる（ブラウザ。トークンなし）→ まだつながず、どの myrec のアカウントにつなぐかを見せる（17.35）
    const cb = await fetch(`${c.base}/v1/google/callback?code=c1&state=${state}`);
    assert.equal(cb.status, 200);
    const page = await cb.text();
    assert.match(page, /Google カレンダーをつなぎますか/);
    assert.match(cb.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal((await c.req("GET", "/v1/google/accounts")).json.accounts.length, 0, "確認の前はつながない");
    // 「つなぐ」
    const ok = await fetch(`${c.base}/v1/google/confirm`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ state, code: "c1", action: "connect" }).toString() });
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /me@a\.example をつなぎました/);
    // 同じ state は二度使えない
    assert.equal((await fetch(`${c.base}/v1/google/callback?code=c1&state=${state}`)).status, 400);
    // 「つながない」を押すと、つながず手続きも捨てる
    const sx = new URL((await c.req("POST", "/v1/google/connect", {})).json.url).searchParams.get("state")!;
    assert.match(await (await connectVia(c.base, "c2", sx, "cancel")).text(), /つなぎませんでした/);
    assert.equal((await c.req("GET", "/v1/google/accounts")).json.accounts.length, 1);
    assert.equal((await fetch(`${c.base}/v1/google/callback?code=c2&state=${sx}`)).status, 400);
    // 二つ目のアカウント（ドメインちがい）
    const s2 = new URL((await c.req("POST", "/v1/google/connect", {})).json.url).searchParams.get("state")!;
    await connectVia(c.base, "c2", s2);
    const acc = await c.req("GET", "/v1/google/accounts");
    assert.deepEqual(acc.json.accounts.map((a: any) => a.email), ["me@a.example", "other@b.example"]);
    // ほかのユーザーには見えない
    assert.equal((await c.req("GET", "/v1/google/accounts", undefined, c.otherUserToken())).json.accounts.length, 0);
    // カレンダー
    const cals = await c.req("GET", "/v1/google/calendars");
    assert.equal(cals.json.calendars.length, 4);
    const primary = cals.json.calendars.find((x: any) => x.account === "me@a.example" && x.default);
    assert.equal(primary.writable, true);
    assert.equal(cals.json.calendars.find((x: any) => x.title === "日本の祝日").writable, false);
    // 予定
    const evs = await c.req("GET", `/v1/google/events?start=2026-12-01T00:00:00.000Z&end=2026-12-08T00:00:00.000Z&calendar=${encodeURIComponent(primary.id)}`);
    assert.equal(evs.status, 200, JSON.stringify(evs.json));
    const e1 = evs.json.events[0];
    assert.equal(e1.title, "定例");
    assert.equal(e1.url, "https://meet.google.com/abc-defg-hij");
    assert.equal(e1.myResponse, null);
    assert.equal(e1.organizerIsSelf, true);
    // 作る：参加者・Meet・招待を送る
    const made = await c.req("POST", "/v1/google/events", { event: { calendarId: primary.id, title: "新規", start: "2026-12-05T01:00:00.000Z", end: "2026-12-05T02:00:00.000Z", attendees: [{ email: "guest@x.example", name: "ゲスト" }, { email: "bad" }], addMeet: true }, sendUpdates: "all" });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    assert.equal(made.json.event.meet, "https://meet.google.com/new-meet-xyz");
    const post = g.calls.find((x) => x.method === "POST" && x.url.includes("/events"))!;
    assert.match(post.url, /sendUpdates=all/);
    assert.match(post.url, /conferenceDataVersion=1/);
    assert.deepEqual(post.body.attendees, [{ email: "guest@x.example", displayName: "ゲスト" }]);
    // 直す：送らない
    const ed = await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, title: "新規（改）" }, sendUpdates: "none" });
    assert.equal(ed.json.event.title, "新規（改）");
    assert.match(g.calls.filter((x) => x.method === "PATCH").at(-1)!.url, /sendUpdates=none/);
    assert.equal((await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id }, sendUpdates: "maybe" })).status, 400);
    // 17.25 同じアカウントの別のカレンダーへ移す
    const team = primary.id.replace(/\|[^|]*$/, "|team%40a");
    const mvd = await c.req("POST", "/v1/google/events", { event: { id: e1.id, calendarId: team, title: "定例（移動）" }, sendUpdates: "none" });
    assert.equal(mvd.status, 200, JSON.stringify(mvd.json));
    const mvCall = g.calls.find((x) => x.url.includes("/move?"))!;
    assert.match(mvCall.url, /\/calendars\/primary%40a\/events\/e1\/move\?destination=team%40a/);
    assert.match(g.calls.filter((x) => x.method === "PATCH").at(-1)!.url, /\/calendars\/team%40a\/events\/e1/);
    assert.equal(mvd.json.event.calendarId, team);
    // 別のアカウントへは、ここでは移せない（端末が作り直す）
    const other = (await c.req("POST", "/v1/google/events", { event: { id: e1.id, calendarId: "g:other|x" }, sendUpdates: "none" })).status;
    assert.equal(other, 400);
    // 17.23 予定あり／空き・リマインダー
    const av = await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, busy: false, reminder: 10 }, sendUpdates: "none" });
    assert.deepEqual(g.calls.filter((x) => x.method === "PATCH").at(-1)!.body, { transparency: "transparent", reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 10 }] } });
    assert.equal(av.json.event.busy, false);
    assert.equal(av.json.event.reminder, 10);
    await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, reminder: -1 }, sendUpdates: "none" });
    assert.deepEqual(g.calls.filter((x) => x.method === "PATCH").at(-1)!.body, { reminders: { useDefault: false, overrides: [] } });
    const dflt = await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, busy: true, reminder: null }, sendUpdates: "none" });
    assert.equal(dflt.json.event.busy, true);
    assert.equal(dflt.json.event.reminder, null);
    assert.deepEqual(g.calls.filter((x) => x.method === "PATCH").at(-1)!.body.reminders, { useDefault: true, overrides: [] });
    // 30分前 → 既定に戻す：前の overrides が残らない
    await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, reminder: 30 }, sendUpdates: "none" });
    const back = await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, reminder: null }, sendUpdates: "none" });
    assert.equal(back.json.event.reminder, null);
    // 17.53 予定の色：Google の 11 色を colorId で置く。null で戻す。ほかの色は断る
    const col = await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, color: "#D50000" }, sendUpdates: "none" });
    assert.deepEqual(g.calls.filter((x) => x.method === "PATCH").at(-1)!.body, { colorId: "11" });
    assert.equal(col.json.event.color, "#d50000");
    const unc = await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, color: null }, sendUpdates: "none" });
    assert.deepEqual(g.calls.filter((x) => x.method === "PATCH").at(-1)!.body, { colorId: null });
    assert.equal(unc.json.event.color, null);
    assert.equal((await c.req("POST", "/v1/google/events", { event: { id: made.json.event.id, color: "#123456" }, sendUpdates: "none" })).status, 400);
    // 消す：社外の人だけ知らせる
    assert.equal((await c.req("DELETE", `/v1/google/events?id=${encodeURIComponent(made.json.event.id)}&sendUpdates=externalOnly`)).status, 200);
    assert.match(g.calls.filter((x) => x.method === "DELETE").at(-1)!.url, /sendUpdates=externalOnly/);
    // 出欠
    const rs = await c.req("POST", "/v1/google/rsvp", { id: e1.id, response: "tentative" });
    assert.equal(rs.json.event.myResponse, "tentative");
    // 17.19 AI（MCP）からカレンダーを読む
    const mt = await c.req("POST", "/v1/mcp-tokens", { name: "AI" });
    const mcp = async (method: string, params: unknown) => (await (await fetch(`${c.base}/mcp/${mt.json.token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any;
    const tools = await mcp("tools/list", {});
    assert.ok(tools.result.tools.some((t: any) => t.name === "list_events"));
    const lc = await mcp("tools/call", { name: "list_calendars", arguments: {} });
    assert.match(lc.result.content[0].text, /## me@a\.example/);
    const le = await mcp("tools/call", { name: "list_events", arguments: { from: "2026-12-01", to: "2026-12-08", query: "定例" } });
    assert.match(le.result.content[0].text, /定例/);
    assert.match(le.result.content[0].text, /会議 URL: https:\/\/meet\.google\.com\/abc-defg-hij/);
    assert.equal((await mcp("tools/call", { name: "list_events", arguments: { from: "bad" } })).result.isError, true);
    // 17.67 予定を消す：読むだけの URL では消せない。書ける URL ではこの回だけ消し、既定は知らせない。消したものは記録に残る
    const delRo = await mcp("tools/call", { name: "delete_event", arguments: { id: e1.id } });
    assert.equal(delRo.result.isError, true);
    assert.equal(g.calls.filter((x) => x.method === "DELETE").length, 1, "読むだけでは消さない（前の 1 件は上の DELETE）");
    const wt = await c.req("POST", "/v1/mcp-tokens", { name: "AI（書く）", write: true });
    const mcpW = async (method: string, params: unknown) => (await (await fetch(`${c.base}/mcp/${wt.json.token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()) as any;
    const dt = (await mcpW("tools/list", {})).result.tools.find((t: any) => t.name === "delete_event");
    assert.equal(dt.annotations.destructiveHint, true);
    const del = await mcpW("tools/call", { name: "delete_event", arguments: { id: e1.id } });
    assert.equal(del.result.isError, false, JSON.stringify(del));
    assert.match(del.result.content[0].text, /定例/);
    const dcall = g.calls.filter((x) => x.method === "DELETE").at(-1)!;
    assert.match(dcall.url, /\/calendars\/primary%40a\/events\/e1\?sendUpdates=none/);
    const wlog = (await c.req("GET", "/v1/mcp-writes")).json.writes.find((x: any) => x.tool === "delete_event");
    assert.match(wlog.target, /定例/);
    assert.match(wlog.detail, /消した：2026-12-03T01:00:00\.000Z〜/);
    assert.match(wlog.detail, /参加者には知らせていない/);
    await mcpW("tools/call", { name: "delete_event", arguments: { id: e1.id, notify_attendees: true } });
    assert.match(g.calls.filter((x) => x.method === "DELETE").at(-1)!.url, /sendUpdates=all/);
    assert.equal((await mcpW("tools/call", { name: "delete_event", arguments: {} })).result.isError, true);
    // 許可が切れたら、そのアカウントは「つなぎ直す」
    g.setRefreshFails(true);
    c.clock.t += 2 * 3600_000;
    const bad = await c.req("GET", "/v1/google/calendars");
    assert.ok(bad.json.errors.some((x: any) => /もう一度つないで/.test(x.message)));
    assert.equal((await c.req("GET", "/v1/google/accounts")).json.accounts[0].broken, "reconnect");
    // 外す
    const id = acc.json.accounts[1].id;
    assert.equal((await c.req("DELETE", `/v1/google/accounts/${id}`)).status, 200);
    assert.equal((await c.req("GET", "/v1/google/accounts")).json.accounts.length, 1);
    assert.ok(g.calls.some((x) => x.url.startsWith("https://oauth2.googleapis.com/revoke")));
  } finally {
    await c.close();
  }
});

test("Google：予定の形・終日・id_token のメール", () => {
  const e = toEvent("acc", "cal@x", { id: "z", summary: "終日", start: { date: "2026-12-04" }, end: { date: "2026-12-05" }, description: "https://zoom.us/j/123 で" }, false);
  assert.equal(e.allDay, true);
  assert.equal(e.start, "2026-12-04T00:00:00");
  assert.equal(e.url, "https://zoom.us/j/123");
  assert.equal(e.writable, false);
  assert.equal(e.id, "g:acc|cal%40x|z");
  assert.equal(emailOfIdToken(idToken("A@B.c")), "a@b.c");
  assert.equal(emailOfIdToken("bad"), null);
});

test("Google：繰り返しの予定の「この予定」「これ以降」「すべて」（直す・消す）", async () => {
  const calls: { method: string; url: string; body: any }[] = [];
  const master = { id: "m1", summary: "週次", start: { dateTime: "2026-11-02T01:00:00Z", timeZone: "Asia/Tokyo" }, end: { dateTime: "2026-11-02T02:00:00Z", timeZone: "Asia/Tokyo" }, recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"], organizer: { self: true } };
  const inst = { id: "m1_20261130T010000Z", recurringEventId: "m1", summary: "週次", start: { dateTime: "2026-11-30T01:00:00Z" }, end: { dateTime: "2026-11-30T02:00:00Z" }, originalStartTime: { dateTime: "2026-11-30T01:00:00Z" }, organizer: { self: true } };
  const f: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ method, url, body });
    const j = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "Content-Type": "application/json" } });
    if (url.startsWith("https://oauth2.googleapis.com/token")) return j({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "openid email https://www.googleapis.com/auth/calendar", id_token: `x.${Buffer.from(JSON.stringify({ email: "me@a.example" })).toString("base64url")}.y` });
    if (url.includes("/instances")) return j({ items: [1, 2, 3, 4] });
    if (url.includes("/events/m1_20261130T010000Z") && method === "GET") return j(inst);
    if (url.includes("/events/m1") && method === "GET") return j(master);
    if (method === "DELETE") return new Response(null, { status: 204 });
    return j({ id: "x", summary: body?.summary ?? "週次", start: body?.start ?? inst.start, end: body?.end ?? inst.end });
  };
  const c = await setup({ env: { RECALL_MODE: "mock" }, googleFetch: f });
  try {
    await c.req("PUT", "/v1/config", { googleClientId: "123-abc.apps.googleusercontent.com", googleClientSecret: "GOCSPX-abcdefghijklmnop" });
    const st = new URL((await c.req("POST", "/v1/google/connect", {})).json.url).searchParams.get("state")!;
    await connectVia(c.base, "c", st);
    const acc = (await c.req("GET", "/v1/google/accounts")).json.accounts[0].id;
    const id = `g:${acc}|primary|m1_20261130T010000Z`;
    // すべて：元の予定を、この回と同じだけずらす（1 時間後ろへ）
    calls.length = 0;
    await c.req("POST", "/v1/google/events", { event: { id, start: "2026-11-30T02:00:00.000Z", end: "2026-11-30T03:00:00.000Z" }, sendUpdates: "none", scope: "all" });
    const pa = calls.find((x) => x.method === "PATCH")!;
    assert.match(pa.url, /events\/m1\?/);
    assert.equal(pa.body.start.dateTime, "2026-11-02T02:00:00.000Z");
    assert.equal(pa.body.start.timeZone, "Asia/Tokyo");
    // これ以降：元を区切り（COUNT は前の 4 回に）、この回から新しい繰り返し（残り 6 回）
    calls.length = 0;
    await c.req("POST", "/v1/google/events", { event: { id, title: "週次（新）" }, sendUpdates: "all", scope: "following" });
    const cut = calls.find((x) => x.method === "PATCH")!;
    assert.deepEqual(cut.body.recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20261130T005959Z"]);
    const made = calls.find((x) => x.method === "POST" && x.url.includes("/events?"))!;
    assert.deepEqual(made.body.recurrence, ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6"]);
    assert.equal(made.body.summary, "週次（新）");
    assert.equal(made.body.start.dateTime, "2026-11-30T01:00:00Z");
    // 消す：これ以降は区切るだけ、すべては元を消す、この予定はその回だけ
    calls.length = 0;
    await c.req("DELETE", `/v1/google/events?id=${encodeURIComponent(id)}&sendUpdates=none&scope=following`);
    assert.ok(calls.some((x) => x.method === "PATCH" && x.body.recurrence[0].includes("UNTIL=20261130T005959Z")));
    calls.length = 0;
    await c.req("DELETE", `/v1/google/events?id=${encodeURIComponent(id)}&sendUpdates=none&scope=all`);
    assert.match(calls.find((x) => x.method === "DELETE")!.url, /events\/m1\?/);
    calls.length = 0;
    await c.req("DELETE", `/v1/google/events?id=${encodeURIComponent(id)}&sendUpdates=none`);
    assert.match(calls.find((x) => x.method === "DELETE")!.url, /m1_20261130T010000Z/);
    assert.equal((await c.req("DELETE", `/v1/google/events?id=${encodeURIComponent(id)}&scope=bad`)).status, 400);
  } finally {
    await c.close();
  }
});

test("Google：予定を読むときは、カレンダーの一覧を 2 分使い回し、トークンの更新はカレンダーが何個あっても 1 回", async () => {
  const g = fakeGoogle();
  const c = await setup({ env: { RECALL_MODE: "mock" }, googleFetch: g.f, fakeClock: true });
  try {
    await c.req("PUT", "/v1/config", { googleClientId: "123-abc.apps.googleusercontent.com", googleClientSecret: "GOCSPX-abcdefghijklmnop" });
    const st = new URL((await c.req("POST", "/v1/google/connect", {})).json.url).searchParams.get("state")!;
    await connectVia(c.base, "c1", st);
    const q = "/v1/google/events?start=2026-12-01T00:00:00Z&end=2026-12-08T00:00:00Z";
    const lists = () => g.calls.filter((x) => x.url.includes("/users/me/calendarList")).length;
    const refreshes = () => g.calls.filter((x) => x.url.startsWith("https://oauth2.googleapis.com/token") && x.body?.grant_type === "refresh_token").length;
    // 一覧の画面で読む → 予定はその一覧を使う
    assert.equal((await c.req("GET", "/v1/google/calendars")).json.calendars.length, 2);
    const n0 = lists();
    const e1 = await c.req("GET", q);
    assert.equal(e1.json.events.length, 2);
    await c.req("GET", q);
    assert.equal(lists(), n0, "2 分以内は一覧を聞き直さない");
    // 2 分すぎたら聞き直す。トークンも切れているが、2 つのカレンダーを同時に読んでも更新は 1 回
    c.clock.t += 2 * 3600_000;
    const r0 = refreshes();
    assert.equal((await c.req("GET", q)).json.events.length, 2);
    assert.equal(lists(), n0 + 1);
    assert.equal(refreshes(), r0 + 1, "更新は 1 回にまとめる");
  } finally {
    await c.close();
  }
});
