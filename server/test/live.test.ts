import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { setup } from "./helpers.ts";

test("会議中の同期：POST /v1/live/:id を、同じユーザーの端末（ブラウザのサブプロトコル認証も）に流す。ほかのユーザーには流さない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const wsUrl = c.base.replace(/^http/, "ws") + "/v1/events";
    const mine = new WebSocket(wsUrl, ["myrec", c.token]);
    const other = new WebSocket(wsUrl, ["myrec", c.otherUserToken()]);
    await Promise.all([mine, other].map((w) => new Promise((ok, ng) => (w.once("open", ok), w.once("error", ng)))));
    assert.equal(mine.protocol, "myrec");
    const got: any[] = [];
    const otherGot: any[] = [];
    mine.on("message", (m) => got.push(JSON.parse(String(m))));
    other.on("message", (m) => otherGot.push(JSON.parse(String(m))));
    assert.equal((await c.req("POST", "/v1/live/m1", { kind: "nope" })).status, 400);
    const r = await c.req("POST", "/v1/live/m1", { kind: "utterance", data: { id: "u1", text: "こんにちは" }, device: "mac-1" });
    assert.equal(r.status, 200);
    await new Promise((ok) => setTimeout(ok, 200));
    assert.equal(got.length, 1);
    assert.deepEqual([got[0].type, got[0].meetingId, got[0].kind, got[0].data.text, got[0].device], ["live", "m1", "utterance", "こんにちは", "mac-1"]);
    assert.equal(otherGot.length, 0);
    // 届かなかった端末の取り直し：同じユーザーだけが、隠していない字幕を、もとの形で読める
    const u2 = { id: "u2", speaker: "me", startMs: 1000, endMs: 2000, text: "続き", engine: "mac", finalizedAt: "2026-11-01T12:00:02Z", revision: 1, hidden: false };
    await c.req("POST", "/v1/live/m1", { kind: "utterance", data: u2 });
    await c.req("POST", "/v1/live/m1", { kind: "utterance", data: { ...u2, id: "u3", text: "隠した文", hidden: true } });
    const again = await c.req("GET", "/v1/live/m1");
    assert.equal(again.status, 200);
    assert.deepEqual(again.json.utterances.filter((u: any) => u.id !== "u1"), [{ ...u2, meetingId: "m1", speakerName: null }]);
    const others = await fetch(`${c.base}/v1/live/m1`, { headers: { Authorization: `Bearer ${c.otherUserToken()}` } });
    assert.deepEqual(await others.json(), { utterances: [] });
    assert.equal((await fetch(`${c.base}/v1/live/m1`)).status, 401);
    const bad = new WebSocket(wsUrl, ["myrec", "x".repeat(40)]);
    await new Promise((ok) => (bad.once("error", ok), bad.once("unexpected-response", ok)));
    mine.close();
    other.close();
  } finally { await c.close(); }
});
