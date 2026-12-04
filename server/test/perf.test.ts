import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.ts";

// 17.43 大きな会議が多くても、サーバーのメモリがあふれないこと
const big = (id: string, startedAt: string, chars: number, extra: Record<string, unknown> = {}) => ({
  id, baseSeq: 0, deleted: false,
  data: { v: 1, meeting: { id, title: `会議 ${id}`, startedAt, endedAt: null, status: "ended" }, utterances: [{ id: `${id}-u0`, speaker: "mic", startMs: 0, endMs: 1, text: "a".repeat(chars), engine: "mac", finalizedAt: startedAt, revision: 1, hiddenReason: null }], ...extra },
});

test("17.43 同期の pull は 1 回 約 4MB まで。少なくとも 1 件は返し、残りは more で次に回す", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    for (const id of ["a", "b", "c"]) assert.equal((await c.req("POST", "/v1/sync/push", { docs: [big(id, "2026-11-01T00:00:00Z", 1_500_000)] })).status, 200);
    const p1 = (await c.req("GET", "/v1/sync/pull?since=0&limit=200")).json;
    assert.deepEqual(p1.docs.map((d: any) => d.id), ["a", "b"]);
    assert.equal(p1.more, true);
    const p2 = (await c.req("GET", `/v1/sync/pull?since=${p1.last}&limit=200`)).json;
    assert.deepEqual(p2.docs.map((d: any) => d.id), ["c"]);
    assert.equal(p2.more, false);
    assert.equal((await c.req("GET", "/v1/sync/stats")).json.meetings, 3);
  } finally { await c.close(); }
});

test("17.43 MCP の一覧と検索は目録で動く。目録のない古い会議も、その場で作って出す", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    await c.req("POST", "/v1/sync/push", { docs: [
      big("old", "2026-10-01T00:00:00Z", 10, { notes: "旧い会議のメモ", participants: [{ name: "佐藤" }] }),
      big("new", "2026-11-01T00:00:00Z", 10, { summary: "Budget Review" }),
    ] });
    // 17.43 より前に置いた会議のつもり（目録なし）
    c.app.db.prepare("UPDATE sync_docs SET meta = NULL WHERE id = 'old'").run();
    const path = new URL((await c.req("POST", "/v1/mcp-tokens", { name: "t" })).json.url).pathname;
    const call = async (name: string, args: Record<string, unknown>) =>
      (await (await fetch(c.base + path, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result.structuredContent;
    const all = await call("list_meetings", {});
    assert.deepEqual(all.meetings.map((m: any) => m.id), ["new", "old"]);
    assert.deepEqual(all.meetings[1].participants, ["佐藤"]);
    assert.ok((c.app.db.prepare("SELECT meta FROM sync_docs WHERE id = 'old'").get() as any).meta);
    assert.deepEqual((await call("list_meetings", { query: "budget" })).meetings.map((m: any) => m.id), ["new"]);
    assert.deepEqual((await call("list_meetings", { query: "旧い" })).meetings.map((m: any) => m.id), ["old"]);
    // 字幕の検索：英字は大文字・小文字を問わない
    assert.equal((await call("search_transcripts", { query: "AAAA" })).hits.length, 2);
    assert.equal((await call("search_transcripts", { query: "zzz" })).hits.length, 0);
  } finally { await c.close(); }
});
