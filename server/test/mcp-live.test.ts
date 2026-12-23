import assert from "node:assert/strict";
import { test } from "node:test";
import { setup, type TestCtx } from "./helpers.ts";

const id = "01K9XJZAN1R4HY7JX6QMABC123";
const title = "週次定例";
const startedAt = "2026-11-20T01:00:00.000Z";

function utterance(id: string, startMs: number, text: string) {
  return { id, startMs, endMs: startMs + 1000, text, speaker: "mic", revision: 1, engine: "mac", finalizedAt: startedAt, hiddenReason: null };
}

function doc(mid: string, utterances: unknown[] = [], start = startedAt, status = "active", name = "佐藤") {
  return {
    id: mid, baseSeq: 0, deleted: false,
    data: {
      v: 1, meeting: { id: mid, title, startedAt: start, status, endedAt: status === "active" ? null : startedAt },
      participants: [{ name }], utterances,
    },
  };
}

async function push(c: TestCtx, docs: unknown[], token?: string) {
  const r = await c.req("POST", "/v1/sync/push", { docs }, token);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.results.map((v: { ok: boolean }) => v.ok), docs.map(() => true));
  return r.json.results[0].seq as number;
}

function live(u: ReturnType<typeof utterance>, meetingId = id) {
  return { kind: "utterance", device: "mac-test", data: { ...u, meetingId, speaker: "me", hidden: false } };
}

async function publish(c: TestCtx, event: ReturnType<typeof live>, changes: Record<string, unknown> = {}, token?: string) {
  const r = await c.req("POST", `/v1/live/${event.data.meetingId}`, { ...event, data: { ...event.data, ...changes } }, token);
  assert.equal(r.status, 200);
}

async function issue(c: TestCtx, write = false) {
  const r = await c.req("POST", "/v1/mcp-tokens", { name: "字幕試験", write });
  assert.equal(r.status, 201);
  assert.equal(r.json.write, write);
  return r.json as { token: string; id: string; url: string };
}

function reader(c: TestCtx, key: Awaited<ReturnType<typeof issue>>, header = false) {
  const rpc = (method: string, params = {}) => c.req("POST", header ? "/mcp" : new URL(key.url).pathname,
    { jsonrpc: "2.0", id: 1, method, params }, header ? key.token : null);
  async function call(name: string, args = {}) {
    const r = await rpc("tools/call", { name, arguments: args });
    assert.equal(r.status, 200);
    assert.equal(r.json.error, undefined);
    return r.json.result;
  }
  async function read(name: string, args = {}) {
    const result = await call(name, args);
    assert.ok(!result.isError, result.content[0].text);
    return result.structuredContent;
  }
  return { rpc, call, read };
}

const ids = (rows: { id: string }[]) => rows.map(v => v.id);

test("MCP：既存の読み取り専用 URL・Bearer で、会議中の同名会議を番号・参加者・開始日時で区別できる", async t => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  t.after(() => c.close());
  const key = await issue(c);
  const second = doc("01K9XJZAN1R4HY7JX6QMXYZ456", [], "2026-11-20T00:30:00.000Z", "active", "田中");
  await push(c, [doc(id), second, doc("past", [], "2026-11-19T00:00:00Z", "ended"), doc("stop", [], "2026-11-18T00:00:00Z", "interrupted")]);
  for (const header of [false, true]) {
    const { rpc, call, read } = reader(c, key, header);
    const names = (await rpc("tools/list")).json.result.tools.map((v: { name: string }) => v.name);
    for (const name of ["list_live_meetings", "get_live_transcript", "get_recent_transcript", "get_new_utterances"]) assert.ok(names.includes(name), name);
    assert.ok(!names.includes("add_meeting_note"));
    const meetings = (await read("list_live_meetings")).meetings;
    assert.deepEqual(ids(meetings).sort(), [id, second.id].sort());
    for (const { data } of [doc(id), second]) {
      const mid = data.meeting.id;
      const m = meetings.find((v: { id: string }) => v.id === mid);
      assert.partialDeepStrictEqual(m, { id: mid, title, code: mid.slice(-6), status: "active", startedAt: data.meeting.startedAt });
      assert.deepEqual(m.participants, [data.participants[0].name]);
      assert.equal(typeof m.recording, "boolean");
    }
    const snapshot = await read("get_live_transcript", { id });
    assert.deepEqual(snapshot.utterances, []);
    assert.equal(snapshot.status, "active");
    assert.equal(snapshot.title, title);
    assert.equal(typeof snapshot.cursor, "string");
    assert.deepEqual((await read("get_new_utterances", { id, cursor: snapshot.cursor })).utterances, []);
    assert.equal((await call("get_new_utterances", { id: second.id, cursor: snapshot.cursor })).isError, true);
    assert.equal((await call("get_new_utterances", { id, cursor: "invalid" })).isError, true);
    assert.deepEqual((await read("get_recent_transcript", { id, minutes: 1 })).utterances, []);
    assert.equal((await call("add_meeting_note", { id, text: "不許可" })).isError, true);
  }
  assert.equal((await c.req("POST", `/v1/live/${id}`, live(utterance("x", 0, "不許可")), key.token)).status, 403);
  assert.equal((await c.req("DELETE", `/v1/mcp-tokens/${key.id}`)).status, 200);
  for (const header of [false, true]) {
    const r = await reader(c, key, header).rpc("tools/call", { name: "get_live_transcript", arguments: { id } });
    assert.equal(r.status, 401);
  }
});

test("MCP：同期済みの字幕にライブの追加・遅着・訂正・非表示を反映し、同期が追いついても差分が重複しない", async t => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  t.after(() => c.close());
  const { read } = reader(c, await issue(c), true);
  const first = utterance("first", 0, "冒頭");
  const seq = await push(c, [doc(id, [first, { ...utterance("deleted", 400000, "削除済み"), hiddenReason: "deleted" }])]);
  const initial = await read("get_live_transcript", { id });
  assert.deepEqual(ids(initial.utterances), ["first"]);
  assert.equal(typeof initial.cursor, "string");
  const delta = (cursor: string) => read("get_new_utterances", { id, cursor });
  const latest = utterance("latest", 180000, "仮の金額");
  await publish(c, live(latest), { speaker: "browser", speakerName: "田中" });
  const added = await delta(initial.cursor);
  assert.deepEqual(ids(added.utterances), ["latest"]);
  assert.partialDeepStrictEqual(added.utterances[0], { startMs: 180000, endMs: 181000, text: latest.text });
  assert.equal(added.utterances[0].speaker, "田中");
  assert.notEqual(added.cursor, initial.cursor);
  const late = utterance("late", 60000, "遅れて到着");
  await publish(c, live(late));
  const arrived = await delta(added.cursor);
  assert.deepEqual(ids(arrived.utterances), ["late"]);
  const fixed = { ...latest, revision: 2, speaker: "browser", speakerName: "田中", text: "確定金額" };
  await publish(c, live(fixed), { speaker: "browser" });
  const corrected = await delta(arrived.cursor);
  assert.deepEqual(ids(corrected.utterances), ["latest"]);
  assert.equal(corrected.utterances[0].text, fixed.text);
  for (const name of ["get_recent_transcript", "get_live_transcript"]) {
    assert.deepEqual(ids((await read(name, { id, minutes: 1 })).utterances), ["latest"]);
  }
  assert.deepEqual((await read("get_transcript", { id })).lines, [
    "[00:00] 自分: 冒頭", "[01:00] 自分: 遅れて到着", "[03:00] 田中: 確定金額",
  ]);
  const synced = await push(c, [{ ...doc(id, [first, late, fixed]), baseSeq: seq }]);
  const unchanged = await delta(corrected.cursor);
  assert.deepEqual(unchanged.utterances, []);
  assert.deepEqual(unchanged.removed, []);
  await publish(c, live(late), { hidden: true, revision: 2 });
  const hidden = await delta(unchanged.cursor);
  assert.deepEqual(hidden.removed, ["late"]);
  assert.deepEqual(hidden.utterances, []);
  assert.doesNotMatch(JSON.stringify(hidden), /遅れて到着/);
  assert.deepEqual(ids((await read("get_live_transcript", { id })).utterances), ["first", "latest"]);
  assert.deepEqual((await read("get_transcript", { id })).lines, ["[00:00] 自分: 冒頭", "[03:00] 田中: 確定金額"]);
  const syncedOnly = utterance("synced", 30000, "同期で届いた発言");
  await push(c, [{ ...doc(id, [first, syncedOnly, { ...late, revision: 2, hiddenReason: "deleted" }, fixed]), baseSeq: synced }]);
  const changed = await delta(hidden.cursor);
  assert.equal(changed.resync_required, true);
  const reloaded = await read("get_live_transcript", { id });
  assert.deepEqual(ids(reloaded.utterances), ["first", "synced", "latest"]);
  assert.deepEqual((await delta(reloaded.cursor)).utterances, []);
  // 既に通常同期で表示した発言のライブ通知が遅れて到着した場合。
  await publish(c, live(first));
  assert.deepEqual((await delta(reloaded.cursor)).utterances, []);
});

test("MCP：別ユーザーと削除後の会議は、ID とカーソルが分かっても字幕を読めない", async t => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  t.after(() => c.close());
  const other = c.otherUserToken();
  const { call, read } = reader(c, await issue(c, true));
  const foreign = "someoneElse";
  await push(c, [doc(foreign, [utterance("a", 0, "他人の同期データ")])], other);
  await publish(c, live(utterance("b", 1000, "他人のライブ"), foreign), {}, other);
  const seq = await push(c, [doc(id)]);
  await publish(c, live(utterance("b", 0, "本人のライブ")));
  const snapshot = await read("get_live_transcript", { id });
  assert.deepEqual(snapshot.utterances.map((u: { text: string }) => u.text), ["本人のライブ"]);
  assert.deepEqual(ids((await read("list_live_meetings")).meetings), [id]);
  async function denied(mid: string) {
    for (const name of ["get_transcript", "get_live_transcript", "get_recent_transcript", "get_new_utterances"]) {
      const args = name === "get_new_utterances" ? { id: mid, cursor: snapshot.cursor } : name === "get_recent_transcript" ? { id: mid, minutes: 1 } : { id: mid };
      const result = await call(name, args);
      assert.equal(result.isError, true, name);
      assert.equal(result.structuredContent, undefined);
      assert.doesNotMatch(JSON.stringify(result), /他人の|本人のライブ/);
    }
  }
  await denied(foreign);
  await push(c, [{ id, baseSeq: seq, deleted: true }]);
  assert.deepEqual((await read("list_live_meetings")).meetings, []);
  await denied(id);
});

test("MCP：通常の会議一覧と長いライブ字幕を next_offset で重複・漏れなくたどれる", async t => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  t.after(() => c.close());
  const { read } = reader(c, await issue(c));
  const rows = Array.from({ length: 956 }, (_, i) => utterance(`u${i}`, i * 1000, `発言${i}の内容です。`));
  await push(c, [doc(id, rows), doc("older", [], "2026-11-18T00:00:00Z", "ended"), doc("middle", [], "2026-11-19T00:00:00Z", "ended")]);
  const first = await read("list_meetings", { limit: 2 });
  assert.deepEqual(ids(first.meetings), [id, "middle"]);
  assert.equal(first.next_offset, 2);
  const last = await read("list_meetings", { limit: 2, offset: first.next_offset });
  assert.deepEqual(ids(last.meetings), ["older"]);
  assert.equal(last.total, 3);
  assert.equal(last.next_offset, null);
  const seen: string[] = [];
  let pages = 0;
  for (;;) {
    const page = await read("get_live_transcript", { id, offset: seen.length });
    pages++;
    assert.ok(page.utterances.length > 0);
    seen.push(...ids(page.utterances));
    if (page.next_offset === null) break;
    assert.equal(page.next_offset, seen.length);
    assert.ok(seen.length < rows.length);
  }
  assert.ok(pages > 1);
  assert.deepEqual(seen, ids(rows));
});

test("MCP：初回同期前も録音中の会議と字幕を取得でき、終了時に一覧から外れ、一時保存の期限後は残らない", async t => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, fakeClock: true });
  t.after(() => c.close());
  const { read, call } = reader(c, await issue(c));
  const post = async (kind: string, data: unknown) => {
    assert.equal((await c.req("POST", `/v1/live/${id}`, { kind, data, device: "web-test" })).status, 200);
  };
  await post("title", { title });
  await post("run", { state: "running", startedMs: 0 });
  await publish(c, live(utterance("early", 1000, "初回同期前")));
  const current = await read("list_live_meetings");
  assert.deepEqual(ids(current.meetings), [id]);
  assert.partialDeepStrictEqual(current.meetings[0], { id, title, status: "active", recording: true });
  assert.deepEqual(ids((await read("get_live_transcript", { id })).utterances), ["early"]);
  assert.deepEqual((await read("get_transcript", { id })).lines, ["[00:01] 自分: 初回同期前"]);
  assert.deepEqual((await c.req("GET", "/v1/sync/pull?since=0")).json.docs, []);
  await post("status", { status: "ended", endedAt: new Date(c.clock.t).toISOString() });
  assert.deepEqual((await read("list_live_meetings")).meetings, []);
  c.clock.t += 16 * 60_000;
  assert.equal((await call("get_live_transcript", { id })).isError, true);
  assert.deepEqual((await read("list_meetings")).meetings, []);
});

test("MCP：差分の続きは受信順で取得し、同時刻に届いた古い発言や非表示通知を飛ばさない", async t => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, fakeClock: true });
  t.after(() => c.close());
  const { read } = reader(c, await issue(c));
  const old = utterance("old", 0, "隠す発言");
  await push(c, [doc(id, [old])]);
  const initial = await read("get_live_transcript", { id });
  const delta = (cursor: string) => read("get_new_utterances", { id, cursor });
  await publish(c, live(utterance("a", 3000, "あ".repeat(4500))));
  await publish(c, live(utterance("b", 2000, "い".repeat(4500))));
  await publish(c, live(old), { hidden: true });
  await publish(c, live(utterance("c", 1000, "う".repeat(4500))));
  const page = await delta(initial.cursor);
  assert.equal(page.has_more, true);
  assert.deepEqual(ids(page.utterances), ["a", "b"]);
  assert.deepEqual(page.removed, ["old"]);
  const last = await delta(page.cursor);
  assert.equal(last.has_more, false);
  assert.deepEqual(ids(last.utterances), ["c"]);
  assert.deepEqual(last.removed, []);
  assert.deepEqual((await delta(last.cursor)).utterances, []);
  c.clock.t += 16 * 60_000;
  assert.equal((await delta(last.cursor)).resync_required, true);
});

test("Mac の me を同期後に再送しても重複せず、通常同期が止まっても非表示の発言を再掲しない", async t => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, fakeClock: true });
  t.after(() => c.close());
  const { read } = reader(c, await issue(c));
  const u = { ...utterance("self", 0, "旧字幕"), speaker: "me" };
  await push(c, [doc(id, [u])]);
  const initial = await read("get_live_transcript", { id });
  await publish(c, live(u));
  assert.deepEqual((await read("get_new_utterances", { id, cursor: initial.cursor })).utterances, []);
  await publish(c, live(u), { hidden: true });
  c.clock.t += 16 * 60_000;
  assert.deepEqual((await read("get_live_transcript", { id })).utterances, []);
  assert.deepEqual((await read("search_transcripts", { query: "旧字幕" })).hits, []);
});
