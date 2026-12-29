// 17.80 会議中のキャプチャを MCP で見る。
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { handleMcp } from "../src/mcp.ts";
import type { FileStore } from "../src/files.ts";
import { openDb } from "../src/db.ts";
import { cacheLive } from "../src/liveCache.ts";
import { setup, type TestCtx } from "./helpers.ts";

const id = "01K9XJZAN1R4HY7JX6QMABC123";
const NOT_FOUND = "キャプチャが見つかりません。会議の id と capture_id を確認してください。";
const shot = (cid: string, ms: number, uploaded = false, changes = {}) =>
  ({ id: cid, ms, file: `cap-${cid}.jpg`, width: 1600, height: 900, source: "Zoom：会議", uploaded, ...changes });
const utt = (uid: string, startMs: number, text: string) =>
  ({ id: uid, startMs, endMs: startMs + 1000, text, speaker: "me", revision: 1, hiddenReason: null });

async function start(t: TestContext, env = {}) {
  const c = await setup({ env: { RECALL_MODE: "mock", ...env }, fakeClock: true });
  t.after(() => c.close());
  const { url } = (await c.req("POST", "/v1/mcp-tokens", { name: "試験" })).json;
  async function call(name: string, args = {}) {
    const r = await c.req("POST", new URL(url).pathname, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, null);
    assert.equal(r.status, 200);
    assert.equal(r.json.error, undefined);
    return r.json.result;
  }
  async function read(name: string, args = {}) {
    const r = await call(name, { id, ...args });
    assert.ok(!r.isError, r.content[0].text);
    return { ...r.structuredContent, text: r.content[0].text };
  }
  async function refused(args: object, message: string | RegExp = NOT_FOUND) {
    const r = await call("get_capture", { id, ...args });
    assert.equal(r.isError, true);
    assert.equal(r.content.length, 1);
    if (typeof message === "string") assert.equal(r.content[0].text, message);
    else assert.match(r.content[0].text, message);
  }
  return { c, url, call, read, refused };
}

async function live(c: TestCtx, kind: string, data: unknown, mid = id, token?: string) {
  assert.equal((await c.req("POST", `/v1/live/${mid}`, { kind, data, device: "mac" }, token)).status, 200);
}
const captures = (c: TestCtx, value: unknown, mid = id, token?: string) => live(c, "extra", { key: "captures", value }, mid, token);

async function push(c: TestCtx, data: object, baseSeq = 0, mid = id, token?: string) {
  const doc = { v: 1, meeting: { id: mid, title: "定例", startedAt: "2026-11-10T00:00:00Z", status: "active" }, utterances: [], ...data };
  const r = await c.req("POST", "/v1/sync/push", { docs: [{ id: mid, baseSeq, deleted: false, data: doc }] }, token);
  assert.equal(r.json.results[0].ok, true);
  return r.json.results[0].seq as number;
}

async function put(c: TestCtx, file: string, body: Uint8Array, mid = id, token = c.token) {
  const r = await fetch(`${c.base}/v1/files/meetings/${mid}/${file}`, { method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: body as BodyInit });
  assert.equal(r.status, 200);
}
const ids = (rows: { id: string }[]) => rows.map(r => r.id);

test("撮った直後に一覧へ出て、送り終えると読み取り専用のキーで同じ画像が返る", async t => {
  const { c, url, call, read, refused } = await start(t);
  await captures(c, [shot("a", 62_000)]);
  const first = await read("get_live_transcript");
  assert.deepEqual(first.captures, [{ id: "a", ms: 62_000, source: "Zoom：会議", ready: false }]);
  assert.match(first.text, /^\[00:01:02\] キャプチャ  Zoom：会議（capture_id=a）$/m);
  assert.deepEqual([first.total, first.lines, first.utterances], [0, [], []]);
  await refused({ capture_id: "a" }, /送信中.*数秒おいて/);

  // 大きめのバイト列でも base64 が壊れない
  const bytes = new Uint8Array(300_001).map((_, i) => (i * 31) % 256);
  await put(c, "cap-a.jpg", bytes);
  // 持ち主が決まる（初回の同期）までは、ID を知っている人にも画像を返さない
  await refused({ capture_id: "a" }, /送信中.*数秒おいて/);
  await push(c, {});
  const early = await call("get_capture", { id, capture_id: "a" });
  assert.equal(early.content[1].type, "image");
  await captures(c, [shot("a", 62_000, true)]);
  const delta = await read("get_new_utterances", { cursor: first.cursor });
  assert.deepEqual(delta.captures, [{ id: "a", ms: 62_000, source: "Zoom：会議", ready: true }]);
  const r = await call("get_capture", { id, capture_id: "a" });
  assert.equal(r.isError, undefined);
  assert.equal(r.structuredContent, undefined);
  assert.match(r.content[0].text, /00:01:02.*Zoom：会議/);
  assert.equal(r.content[1].mimeType, "image/jpeg");
  assert.deepEqual(new Uint8Array(Buffer.from(r.content[1].data, "base64")), bytes);

  const key = new URL(url).pathname.split("/").at(-1)!;
  assert.equal((await c.req("GET", `/v1/files/meetings/${id}/cap-a.jpg`, undefined, key)).status, 403);
  // 17.91 消せるのは、自分の会議の画像だけ
  assert.equal((await c.req("DELETE", `/v1/files/meetings/${id}/cap-a.jpg`, undefined, key)).status, 403);
  assert.equal((await c.req("DELETE", `/v1/files/meetings/${id}/rec-a.m4a`)).status, 403);
  const batch = Array.from({ length: 3 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "get_capture", arguments: { id, capture_id: "a" } } }));
  assert.equal((await c.req("POST", new URL(url).pathname, batch, null)).status, 400);
  assert.equal((await c.req("POST", new URL(url).pathname, batch.slice(1), null)).json.length, 2);
  assert.equal((await c.req("DELETE", `/v1/files/meetings/${id}/cap-a.jpg`)).status, 200);
  assert.equal((await c.req("GET", `/v1/files/meetings/${id}/cap-a.jpg`)).status, 404);
});

test("再送や失効後の一覧で差分を増やさず、新しい 1 枚だけを返す", async t => {
  const { c, read } = await start(t);
  const a = shot("a", 1000, true);
  await captures(c, [a]);
  let cursor = (await read("get_live_transcript")).cursor;
  const next = async () => {
    const r = await read("get_new_utterances", { cursor });
    cursor = r.cursor;
    return r;
  };
  await captures(c, [a]);
  await captures(c, [{ ...a, uploaded: false }]);
  assert.deepEqual((await next()).captures, []);
  await captures(c, [a, shot("b", 2000)]);
  assert.deepEqual(ids((await next()).captures), ["b"]);
  assert.deepEqual((await next()).captures, []);
  const seq = await push(c, { captures: [a, shot("b", 2000, true)] });
  // 送信済みの印は、保存文書とライブのどちらかにあれば使う
  const all = await read("get_live_transcript");
  assert.deepEqual(all.captures.map((v: { ready: boolean }) => v.ready), [true, true]);
  c.clock.t += 16 * 60_000;
  cursor = (await read("get_live_transcript")).cursor;
  await captures(c, [a, shot("b", 2000, true), shot("c", 3000)]);
  assert.deepEqual(ids((await next()).captures), ["c"]);
  // 新しい 1 枚は、読む前に通常同期が追いついても差分に出る
  await captures(c, [a, shot("b", 2000, true), shot("c", 3000), shot("d", 4000)]);
  await push(c, { captures: [a, shot("b", 2000, true), shot("c", 3000), shot("d", 4000)] }, seq);
  assert.deepEqual(ids((await next()).captures), ["d"]);
});

test("差分が複数ページでも、字幕とキャプチャを 1 度ずつ返して終わる", async t => {
  const { c, read } = await start(t);
  await push(c, {});
  let { cursor } = await read("get_live_transcript");
  const list: ReturnType<typeof shot>[] = [];
  const add = async (cid: string) => { list.push(shot(cid, list.length)); await captures(c, list); };
  await add("c0");
  for (let i = 0; i < 5; i++) {
    await live(c, "utterance", utt(`u${i}`, i * 1000, "あ".repeat(4500)));
    await add(`c${i + 1}`);
  }
  const pages: { utterances: { id: string }[]; captures: { id: string }[]; has_more: boolean; total: number }[] = [];
  do {
    const r = await read("get_new_utterances", { cursor });
    assert.notEqual(r.cursor, cursor);
    cursor = r.cursor;
    pages.push(r);
    // ページの途中で送信が終わったものは、変わった分としてもう一度だけ出る
    if (pages.length === 1) { list[0] = { ...list[0], uploaded: true }; await captures(c, list); }
  } while (pages.at(-1)!.has_more && pages.length < 10);
  assert.deepEqual(pages.map(p => ids(p.utterances)), [["u0", "u1"], ["u2", "u3"], ["u4"]]);
  assert.deepEqual(pages.map(p => p.total), [5, 3, 1]);
  assert.deepEqual(pages.map(p => ids(p.captures)), [["c0", "c1", "c2"], ["c3", "c4"], ["c0", "c5"]]);
  const end = await read("get_new_utterances", { cursor });
  assert.deepEqual([end.utterances, end.captures, end.has_more], [[], [], false]);
});

test("minutes は字幕と同じ範囲に絞り、offset の続きでは一覧を繰り返さない。終わった会議も読める", async t => {
  const { c, call, read } = await start(t);
  await push(c, {
    meeting: { id, title: "定例", startedAt: "2026-11-10T00:00:00Z", endedAt: "2026-11-10T01:00:00Z", status: "ended" },
    utterances: [0, 1, 2].map(i => utt(`u${i}`, i * 300_000, "あ".repeat(6000))),
    captures: [shot("old", 1000, true), shot("new", 590_000, true, { file: "cap-new.png" })],
  });
  await put(c, "cap-new.png", new Uint8Array([1, 2, 3]));
  const page = await read("get_live_transcript");
  assert.deepEqual(ids(page.captures), ["old", "new"]);
  assert.equal(page.next_offset, 1);
  assert.deepEqual((await read("get_live_transcript", { offset: 1 })).captures, []);
  assert.deepEqual(ids((await read("get_recent_transcript")).captures), ["new"]);
  // 最後の字幕の終わりは 601 秒。6 秒前からなら 590 秒のキャプチャは入らない
  assert.deepEqual((await read("get_live_transcript", { minutes: 0.1 })).captures, []);
  const r = await call("get_capture", { id, capture_id: "new" });
  assert.deepEqual(r.content[1], { type: "image", data: "AQID", mimeType: "image/png" });
});

test("他人の会議・消した会議・未知の id・勝手なファイル名は、同じ「見つかりません」", async t => {
  const { c, refused } = await start(t);
  const other = c.otherUserToken();
  await push(c, { captures: [shot("x", 0, true)] }, 0, "foreign", other);
  await put(c, "cap-x.jpg", new Uint8Array([9]), "foreign", other);
  await captures(c, [shot("x", 0, true)], "foreign");
  await refused({ id: "foreign", capture_id: "x" });
  // まだ同期していない他人の会議を、自分の一覧として送っても画像は読めない
  await put(c, "cap-y.jpg", new Uint8Array([9]), "unsynced", other);
  await captures(c, [shot("y", 0, true)], "unsynced");
  await refused({ id: "unsynced", capture_id: "y" }, /送信中/);

  const seq = await push(c, { captures: [shot("a", 0, true), shot("bad", 0, true, { file: "bot-1.mp4" }), shot("up", 0, true, { file: "../foreign/cap-x.jpg" })] });
  await put(c, "cap-a.jpg", new Uint8Array([1]));
  await put(c, "bot-1.mp4", new Uint8Array([1]));
  for (const capture_id of ["bad", "up", "none", "cap-a.jpg", "../foreign/cap-x.jpg", "", 1, null]) await refused({ capture_id });
  for (const mid of ["", "none", "../foreign", 1]) await refused({ id: mid, capture_id: "a" });
  assert.equal((await c.req("POST", "/v1/sync/push", { docs: [{ id, baseSeq: seq, deleted: true }] })).json.results[0].ok, true);
  await captures(c, [shot("a", 0, true)]);
  await refused({ capture_id: "a" });
});

test("4MB を超える画像は読み込まずに断り、置き場の不足や失敗も文で返す", async t => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const now = Date.now();
  db.prepare("INSERT INTO sync_docs (id, seq, data, updated_at, user_id) VALUES (?, 1, ?, '2026-11-10T00:00:00Z', 'u')")
    .run(id, JSON.stringify({ v: 1, meeting: { id, title: "定例", startedAt: "2026-11-10T00:00:00Z", status: "active" }, utterances: [] }));
  cacheLive(db, "u", id, "extra", { key: "captures", value: [shot("a", 0, true)] }, now);
  const max = 4 * 1024 * 1024;
  async function get(files: Partial<FileStore> | null) {
    const req = new Request("http://mcp.test/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_capture", arguments: { id, capture_id: "a" } } }) });
    return (await (await handleMcp(req, db, "u", null, null, null, now, files as FileStore | null)).json()).result;
  }
  const store = (size: number, seen = size) => ({
    head: async () => seen,
    get: async () => ({ body: new Response(new Uint8Array(size)).body!, size, contentType: "image/jpeg" }),
  });
  let opened = false;
  const large = await get({ head: async () => max + 1, get: async () => { opened = true; return null; } });
  assert.match(large.content[0].text, /大きすぎます/);
  assert.equal(large.isError, true);
  assert.equal(opened, false);
  assert.match((await get(store(max + 1, 1))).content[0].text, /大きすぎます/);
  assert.equal(Buffer.from((await get(store(max))).content[1].data, "base64").length, max);
  assert.match((await get(null)).content[0].text, /置き場が設定されていない/);
  assert.match((await get({ head: async () => null })).content[0].text, /置き場にありません/);
  t.mock.method(console, "error", () => {});
  const failed = await get({ head: async () => { throw new Error("内部の詳細"); } });
  assert.equal(failed.isError, true);
  assert.doesNotMatch(failed.content[0].text, /内部の詳細/);
});
