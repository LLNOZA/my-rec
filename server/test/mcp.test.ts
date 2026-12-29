import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.ts";
import { toEvent } from "../src/google.ts";

const doc = (id: string, title: string, startedAt: string, utts: { s: string; ms: number; t: string; hidden?: string; name?: string }[], extra: Record<string, unknown> = {}) => ({
  id, baseSeq: 0, deleted: false,
  data: {
    v: 1, meeting: { id, title, startedAt, endedAt: new Date(Date.parse(startedAt) + 30 * 60000).toISOString(), status: "ended" },
    utterances: utts.map((u, i) => ({ id: `${id}-u${i}`, speaker: u.s, startMs: u.ms, endMs: u.ms + 2000, text: u.t, engine: "mac", finalizedAt: startedAt, revision: 1, hiddenReason: u.hidden ?? null, ...(u.name ? { speakerName: u.name } : {}) })),
    ...extra,
  },
});

async function rpc(base: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
  const ct = r.headers.get("content-type") ?? "";
  return { status: r.status, json: ct.includes("json") ? await r.json() : null };
}

test("MCP：発行した URL で、自分の会議の一覧・詳細・字幕・検索を読める。ほかの人の会議は見えない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    await c.req("POST", "/v1/sync/push", { docs: [
      doc("m1", "週次定例", "2026-11-20T01:00:00Z", [
        { s: "browser", ms: 1000, t: "来週の締め切りは金曜日です。" },
        { s: "mic", ms: 65000, t: "了解です、見積もりを送ります。" },
        { s: "mic", ms: 70000, t: "消した発言", hidden: "deleted" },
      ], { notes: "見積もりを金曜までに", highlights: [{ ms: 65000, text: "見積もり" }], participants: [{ name: "佐藤" }] }),
      doc("m2", "顧客打ち合わせ", "2026-11-25T05:00:00Z", [{ s: "browser", ms: 0, t: "予算は三百万円です。", name: "田中" }], { summary: " \n\t" }),
    ] });
    const other = c.otherUserToken();
    await c.req("POST", "/v1/sync/push", { docs: [doc("x1", "ほかの人の会議", "2026-11-26T05:00:00Z", [{ s: "mic", ms: 0, t: "締め切り" }])] }, other);

    // 発行
    const issued = await c.req("POST", "/v1/mcp-tokens", { name: "Claude" });
    assert.equal(issued.status, 201);
    assert.match(issued.json.url, /\/mcp\/myrec_/);
    const path = new URL(issued.json.url).pathname;
    assert.equal((await c.req("GET", "/v1/mcp-tokens")).json.tokens.length, 1);
    // MCP 用のトークンはほかの API には使えない
    assert.equal((await c.req("GET", "/v1/sync/pull?since=0", undefined, issued.json.token)).status, 403);

    // 初期化
    const init = await rpc(c.base, path, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.protocolVersion, "2025-06-18");
    assert.equal(init.json.result.serverInfo.name, "myrec");
    assert.equal((await rpc(c.base, path, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const tools = await rpc(c.base, path, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(tools.json.result.tools.map((t: any) => t.name), ["list_meetings", "get_meeting", "get_transcript", "search_transcripts", "list_live_meetings", "get_live_transcript", "get_new_utterances", "get_recent_transcript", "get_capture", "get_event_links", "list_companies", "get_company", "list_people", "get_person", "list_unlinked_meetings", "get_meeting_links", "list_directory_changes"]);

    const call = async (name: string, args: Record<string, unknown>) => (await rpc(c.base, path, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name, arguments: args } })).json.result;
    // 一覧：新しい順、ほかの人の会議は出ない
    const list = await call("list_meetings", {});
    assert.deepEqual(list.structuredContent.meetings.map((m: any) => m.id), ["m2", "m1"]);
    assert.equal(list.structuredContent.meetings[0].hasSummary, false);
    assert.equal((await call("list_meetings", { query: "見積もり" })).structuredContent.meetings[0].id, "m1");
    assert.equal((await call("list_meetings", { from: "2026-11-21" })).structuredContent.total, 1);
    // 詳細
    const m1 = await call("get_meeting", { id: "m1" });
    assert.match(m1.content[0].text, /見積もりを金曜まで/);
    assert.equal(m1.structuredContent.highlights[0].at, "01:05");
    assert.deepEqual(m1.structuredContent.participants, ["佐藤"]);
    const m2 = await call("get_meeting", { id: "m2" });
    assert.equal(m2.structuredContent.hasSummary, false);
    assert.doesNotMatch(m2.content[0].text, /## 要約/);
    assert.deepEqual(m2.structuredContent.todos, []);
    // 字幕：消した発言は出ない。話者は自分・相手・名前
    const tr = await call("get_transcript", { id: "m1" });
    assert.match(tr.content[0].text, /\[00:01\] 相手: 来週の締め切りは金曜日です。/);
    assert.match(tr.content[0].text, /\[01:05\] 自分: 了解です/);
    assert.ok(!tr.content[0].text.includes("消した発言"));
    assert.deepEqual(tr.structuredContent, {
      total: 2, offset: 0, next_offset: null,
      lines: ["[00:01] 相手: 来週の締め切りは金曜日です。", "[01:05] 自分: 了解です、見積もりを送ります。"],
    });
    const named = await call("get_transcript", { id: "m2" });
    assert.match(named.content[0].text, /田中: 予算は三百万円/);
    assert.deepEqual(named.structuredContent.lines, ["[00:00] 田中: 予算は三百万円です。"]);
    // 検索
    const s = await call("search_transcripts", { query: "締め切り" });
    assert.deepEqual(s.structuredContent.hits.map((h: any) => h.meetingId), ["m1"]);
    // 言葉を並べると「どれも含む」。全角・半角とカタカナ・ひらがなをそろえる
    assert.deepEqual((await call("search_transcripts", { query: "締め切り　金曜" })).structuredContent.hits.map((h: any) => h.meetingId), ["m1"]);
    assert.equal((await call("search_transcripts", { query: "締め切り 三百万" })).structuredContent.hits.length, 0);
    assert.equal((await call("list_meetings", { query: "見積もり 佐藤" })).structuredContent.meetings[0].id, "m1");
    assert.equal((await call("list_meetings", { query: "見積もり 存在しない" })).structuredContent.meetings.length, 0);
    // ほかの人の会議は id を知っていても読めない
    assert.equal((await call("get_meeting", { id: "x1" })).isError, true);
    const denied = await call("get_transcript", { id: "x1" });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent, undefined);

    // ヘッダーでも使える。URL には MCP 用以外のトークンは使えない
    assert.equal((await rpc(c.base, "/mcp", { jsonrpc: "2.0", id: 9, method: "ping" }, { Authorization: `Bearer ${issued.json.token}` })).status, 200);
    assert.equal((await rpc(c.base, `/mcp/${c.token}`, { jsonrpc: "2.0", id: 9, method: "ping" })).status, 401);
    assert.equal((await rpc(c.base, "/mcp/myrec_wrongwrongwrongwrongwrong", { jsonrpc: "2.0", id: 9, method: "ping" })).status, 401);

    // 止めたら使えない
    assert.equal((await c.req("DELETE", `/v1/mcp-tokens/${issued.json.id}`)).status, 200);
    assert.equal((await rpc(c.base, path, { jsonrpc: "2.0", id: 9, method: "ping" })).status, 401);
    assert.equal((await c.req("GET", "/v1/mcp-tokens")).json.tokens.length, 0);
  } finally { await c.close(); }
});

test("MCP get_transcript：全956行を next_offset でたどると、本文と同じ行を漏れ・重複なく読める", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const startedAt = "2026-11-20T01:00:00Z";
    const utts = Array.from({ length: 956 }, (_, i) => ({ s: "mic", ms: i * 1000, t: `発言${i}の内容です。` }));
    await c.req("POST", "/v1/sync/push", { docs: [
      doc("long", "長い会議", startedAt, utts),
      doc("empty", "字幕なし", startedAt, [
        { s: "mic", ms: 0, t: "削除済み", hidden: "deleted" },
        { s: "browser", ms: 1000, t: "  " },
      ]),
    ] });
    const issued = await c.req("POST", "/v1/mcp-tokens", { name: "字幕" });
    const path = new URL(issued.json.url).pathname;
    const read = async (id: string, offset: number) => (await rpc(c.base, path, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_transcript", arguments: { id, offset } },
    })).json.result;

    const all: string[] = [];
    let offset = 0;
    for (;;) {
      const page = await read("long", offset);
      const { lines, total, next_offset } = page.structuredContent;
      assert.equal(total, utts.length);
      assert.equal(page.structuredContent.offset, offset);
      assert.ok(lines.length > 0 && lines.join("\n").length <= 10_000);
      assert.deepEqual(page.content[0].text.split("\n\n")[0].split("\n").slice(1), lines);
      all.push(...lines);
      if (next_offset === null) break;
      assert.equal(next_offset, all.length);
      assert.ok(next_offset < total);
      offset = next_offset;
    }
    assert.ok(offset > 0);
    assert.deepEqual(all, utts.map(u => `[${new Date(u.ms).toISOString().slice(14, 19)}] 自分: ${u.t}`));
    assert.deepEqual((await read("long", utts.length)).structuredContent, { total: 956, offset: 956, next_offset: null, lines: [] });
    const empty = await read("empty", 0);
    assert.deepEqual(empty.structuredContent, { total: 0, offset: 0, next_offset: null, lines: [] });
    assert.match(empty.content[0].text, /字幕がありません/);
  } finally { await c.close(); }
});

test("17.38 MCP の書き込み：「書き込みも許す」トークンだけがメモを足し、予定の議題・前提を書ける。記録が残る", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    await c.req("POST", "/v1/sync/push", { docs: [doc("m1", "週次定例", "2026-11-20T01:00:00Z", [{ s: "mic", ms: 0, t: "はい" }], { notes: "最初のメモ" })] });
    const other = c.otherUserToken();
    await c.req("POST", "/v1/sync/push", { docs: [doc("x1", "ほかの人の会議", "2026-11-26T05:00:00Z", [{ s: "mic", ms: 0, t: "x" }])] }, other);
    const call = (path: string, name: string, args: unknown, id = 1) => rpc(c.base, path, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const names = async (path: string) => (await rpc(c.base, path, { jsonrpc: "2.0", id: 9, method: "tools/list" })).json.result.tools.map((t: any) => t.name);

    // 読むだけの URL：書く道具は出ず、呼んでも断る
    const ro = new URL((await c.req("POST", "/v1/mcp-tokens", { name: "読むだけ" })).json.url).pathname;
    assert.ok(!(await names(ro)).includes("add_meeting_note"));
    const denied = await call(ro, "add_meeting_note", { id: "m1", text: "x" });
    assert.equal(denied.json.result.isError, true);
    assert.match(denied.json.result.content[0].text, /読むだけ/);

    // 書き込みも許す URL
    const issued = await c.req("POST", "/v1/mcp-tokens", { name: "Claude（書く）", write: true });
    assert.equal(issued.json.write, true);
    const rw = new URL(issued.json.url).pathname;
    assert.ok((await names(rw)).includes("add_meeting_note"));
    assert.ok((await names(rw)).includes("write_event_prep"));
    assert.equal((await c.req("GET", "/v1/mcp-tokens")).json.tokens.find((t: any) => t.name === "Claude（書く）").write, true);

    // メモを足す → 新しい版になり、端末が取り込める
    const seq0 = (await c.req("GET", "/v1/sync/pull?since=0")).json.docs.find((d: any) => d.id === "m1").seq;
    const r = await call(rw, "add_meeting_note", { id: "m1", text: "宿題：見積もりを送る" });
    assert.equal(r.json.result.isError, false);
    const pulled = (await c.req("GET", `/v1/sync/pull?since=${seq0}`)).json.docs.find((d: any) => d.id === "m1");
    assert.ok(pulled, "新しい版として取れる");
    assert.match(pulled.data.notes, /^最初のメモ\n\n（AI より \d{4}-\d\d-\d\d \d\d:\d\d）\n宿題：見積もりを送る$/);
    // ほかの人の会議には書けない
    assert.equal((await call(rw, "add_meeting_note", { id: "x1", text: "x" })).json.result.isError, true);

    // 予定の議題・前提（繰り返しの回は uid|開始の分）
    const w1 = await call(rw, "write_event_prep", { uid: "abc@google.com", start: "2026-12-05T10:00:00+09:00", recurring: true, agenda: "見積もり" });
    assert.equal(w1.json.result.structuredContent.key, "abc@google.com|2026-12-05T01:00");
    await call(rw, "write_event_prep", { uid: "abc@google.com", start: "2026-12-05T10:00:00+09:00", recurring: true, agenda: "導入時期", premises: "予算 300 万", append: true });
    const prep = (await c.req("GET", `/v1/event-prep?key=${encodeURIComponent("abc@google.com|2026-12-05T01:00")}`)).json;
    assert.equal(prep.agenda, "見積もり\n導入時期");
    assert.equal(prep.premises, "予算 300 万");

    // 記録
    const log = (await c.req("GET", "/v1/mcp-writes")).json.writes;
    assert.deepEqual(log.map((x: any) => x.tool).sort(), ["add_meeting_note", "write_event_prep", "write_event_prep"]);
    assert.equal(log[0].tokenName, "Claude（書く）");
    assert.equal((await c.req("GET", "/v1/mcp-writes", undefined, other)).json.writes.length, 0);

    // 一括は 10 件まで
    const many = await rpc(c.base, rw, Array.from({ length: 11 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" })));
    assert.equal(many.status, 400);

    // 不正な start は 500 にせずツールエラーを返し、同じ batch 内の要求を巻き込まない
    const badStart = await call(rw, "write_event_prep", { uid: "x", start: "garbage", recurring: true, agenda: "a" });
    assert.equal(badStart.status, 200);
    assert.equal(badStart.json.result.isError, true);

    for (const invalidIso of ["2026-02-30", "2026-02-29T10:00:00Z", "04/05/2026"]) {
      const rBad = await call(rw, "write_event_prep", { uid: "x", start: invalidIso, recurring: true, agenda: "a" });
      assert.equal(rBad.status, 200);
      assert.equal(rBad.json.result.isError, true, `expected tool error for ${invalidIso}`);
    }

    const okDateOnly = await call(rw, "write_event_prep", { uid: "all-day@google.com", start: "2024-02-29", recurring: true, agenda: "閏年" });
    assert.equal(okDateOnly.status, 200);
    assert.equal(okDateOnly.json.result.isError, false);
    assert.equal(okDateOnly.json.result.structuredContent.key, "all-day@google.com|2024-02-29T00:00");

    const allDay = toEvent("account", "calendar", {
      id: "event", iCalUID: "all-day@google.com", recurringEventId: "series",
      start: { date: "2026-12-05" }, end: { date: "2026-12-06" },
    }, true);
    assert.equal(allDay.start, "2026-12-05T00:00:00");
    const allDayPrep = await call(rw, "write_event_prep", { uid: allDay.uid, start: allDay.start, recurring: allDay.recurring, agenda: "予定" });
    assert.equal(allDayPrep.json.result.isError, false);
    assert.equal(allDayPrep.json.result.structuredContent.key, `${allDay.uid}|${new Date(allDay.start).toISOString().slice(0, 16)}`);

    const badBatch = await rpc(c.base, rw, [
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "write_event_prep", arguments: { uid: "x", start: "2026-99-99", recurring: true, agenda: "a" } } },
      { jsonrpc: "2.0", id: 11, method: "ping" },
    ]);
    assert.equal(badBatch.status, 200);
    assert.equal(badBatch.json[0].result.isError, true);
    assert.deepEqual(badBatch.json[1].result, {});
  } finally { await c.close(); }
});

test("17.67 それまでに発行した MCP 用の URL には、1 度だけ書き込み（消すことも含む）を許す", async () => {
  const { openDb } = await import("../src/db.ts");
  const { issueToken, migrateStore } = await import("../src/store.ts");
  const db = openDb(":memory:");
  const before = issueToken(db, "前からの AI", "mcp");
  const dev = issueToken(db, "Mac", "device");
  db.prepare("DELETE FROM app_config WHERE key = 'migr:mcp-write-all'").run();
  migrateStore(db);
  const w = (id: string) => Number((db.prepare("SELECT can_write FROM tokens WHERE id = ?").get(id) as { can_write: number }).can_write);
  assert.equal(w(before.id), 1);
  assert.equal(w(dev.id), 0, "MCP 用でないトークンは変えない");
  // 2 度目は動かない（このあと「読むだけ」で発行した URL は読むだけのまま）
  const after = issueToken(db, "あとの AI", "mcp");
  migrateStore(db);
  assert.equal(w(after.id), 0);
});
