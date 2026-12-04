import { test } from "node:test";
import assert from "node:assert/strict";
import { connectEvents, setup, waitFor } from "./helpers.ts";
import type { MockRecallAdapter } from "../src/mock.ts";

const URL = "https://meet.google.com/abc-defg-hij";

test("模擬モード：作成 → 録音中 → 退出 → 取り込み → 完了 → 音声 → ack", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", MOCK_STEP_MS: "40", MOCK_AUTO_END_SEC: "0" } });
  try {
    const { ws, messages } = await connectEvents(c.base, c.token);
    const created = await c.req("POST", "/v1/bots", { meetingId: "m1", meetingUrl: URL, botName: "myrec 録音", chatMessage: "録音しています" });
    assert.equal(created.status, 201);
    const bot = created.json;
    assert.equal(bot.status, "preparing");
    assert.equal(bot.meetingId, "m1");
    assert.match(bot.recallBotId, /^mock-/);
    assert.equal(bot.audioReady, false);

    // 同じ会議への再送は同じボットを返す
    const again = await c.req("POST", "/v1/bots", { meetingId: "m1", meetingUrl: URL, botName: "x", chatMessage: null });
    assert.equal(again.status, 200);
    assert.equal(again.json.id, bot.id);

    await waitFor(async () => (await c.req("GET", `/v1/bots/${bot.id}`)).json.status === "recording", 3000, "録音中");
    const rec = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    assert.ok(rec.recordingStartedAt);
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}/audio`)).status, 409);
    assert.equal((await c.req("POST", `/v1/bots/${bot.id}/ack-download`)).status, 409);

    const left = await c.req("POST", `/v1/bots/${bot.id}/leave`);
    assert.equal(left.status, 200);
    await waitFor(async () => (await c.req("GET", `/v1/bots/${bot.id}`)).json.status === "done", 3000, "完了");
    const done = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    assert.equal(done.audioReady, true);

    const states = messages.filter((m) => m.type === "bot" && m.bot.id === bot.id).map((m) => m.bot.status);
    const seq = states.filter((s, i) => s !== states[i - 1]);
    assert.deepEqual(seq, ["preparing", "waiting", "joined", "recording", "ingesting", "done"]);

    const audio = await fetch(`${c.base}/v1/bots/${bot.id}/audio`, { headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get("content-type"), "audio/wav");
    const buf = Buffer.from(await audio.arrayBuffer());
    assert.equal(buf.toString("ascii", 0, 4), "RIFF");

    assert.deepEqual((await c.req("POST", `/v1/bots/${bot.id}/ack-download`)).json, { ok: true });
    assert.equal((c.app.adapter as MockRecallAdapter).calls.filter((x) => x.method === "deleteMedia").length, 1);
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}/audio`)).status, 410);
    ws.close();
  } finally { await c.close(); }
});

test("模擬モード：自動終了と、失敗の再現（URL無効・入室拒否）", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", MOCK_STEP_MS: "30", MOCK_AUTO_END_SEC: "0.05" } });
  try {
    const a = (await c.req("POST", "/v1/bots", { meetingId: "a", meetingUrl: URL, botName: "x", chatMessage: null })).json;
    const b = (await c.req("POST", "/v1/bots", { meetingId: "b", meetingUrl: URL + "?mock-invalid", botName: "x", chatMessage: null })).json;
    const d = (await c.req("POST", "/v1/bots", { meetingId: "d", meetingUrl: URL + "?mock-denied", botName: "x", chatMessage: null })).json;
    await waitFor(async () => (await c.req("GET", `/v1/bots/${a.id}`)).json.status === "done", 3000, "自動終了");
    const bb = await waitFor(async () => { const j = (await c.req("GET", `/v1/bots/${b.id}`)).json; return j.status === "failed" && j; });
    assert.match(bb.error, /URL無効/);
    const dd = await waitFor(async () => { const j = (await c.req("GET", `/v1/bots/${d.id}`)).json; return j.status === "failed" && j; });
    assert.match(dd.error, /入室拒否/);
  } finally { await c.close(); }
});

test("入力の検証", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.equal((await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: "not a url" })).status, 400);
    assert.equal((await c.req("POST", "/v1/bots", { meetingUrl: "https://x.test/" })).status, 400);
    assert.equal((await c.req("GET", "/v1/bots/nope")).status, 404);
  } finally { await c.close(); }
});
