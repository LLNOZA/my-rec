import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { connectEvents, FakeAdapter, SECRET, setup, statusPayload, waitFor } from "./helpers.ts";
import { signWebhook, verifyWebhook } from "../src/webhook.ts";

const URL = "https://zoom.us/j/123?pwd=456";
const T = (min: number, sec = 0) => new Date(Date.parse("2026-11-10T10:00:00Z") + min * 60000 + sec * 1000).toISOString();

async function createBot(c: Awaited<ReturnType<typeof setup>>, meetingId = "m1") {
  const r = await c.req("POST", "/v1/bots", { meetingId, meetingUrl: URL, botName: "myrec 録音", chatMessage: null });
  assert.equal(r.status, 201);
  return r.json;
}

test("署名の検証（Svix 方式）：正しい・誤り・古い・複数署名", () => {
  const body = '{"a":1}';
  const now = 1_700_000_000_000;
  const ts = String(now / 1000);
  const sig = signWebhook(SECRET, "msg_1", ts, body);
  assert.deepEqual(verifyWebhook(SECRET, { id: "msg_1", timestamp: ts, signature: sig }, body, now), { ok: true });
  assert.equal(verifyWebhook(SECRET, { id: "msg_1", timestamp: ts, signature: sig }, '{"a":2}', now).ok, false);
  assert.equal(verifyWebhook(SECRET, { id: "msg_2", timestamp: ts, signature: sig }, body, now).ok, false);
  assert.equal(verifyWebhook(SECRET, { id: "msg_1", timestamp: ts, signature: sig }, body, now + 10 * 60000).ok, false);
  const other = "whsec_" + randomBytes(24).toString("base64");
  assert.equal(verifyWebhook(other, { id: "msg_1", timestamp: ts, signature: sig }, body, now).ok, false);
  // 鍵の切り替え中は複数の署名が空白区切りで届く
  const multi = `${signWebhook(other, "msg_1", ts, body)} ${sig}`;
  assert.equal(verifyWebhook(SECRET, { id: "msg_1", timestamp: ts, signature: multi }, body, now).ok, true);
  assert.equal(verifyWebhook(SECRET, { id: null, timestamp: ts, signature: sig }, body, now).ok, false);
});

test("Webhook：正しい署名は処理し、誤った署名は 401 で状態を変えない", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake });
  try {
    const bot = await createBot(c);
    const bad = await c.webhook(statusPayload(bot.recallBotId, "in_waiting_room", T(0)), { secret: "whsec_" + randomBytes(24).toString("base64") });
    assert.equal(bad.status, 401);
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}`)).json.status, "preparing");
    // 署名ヘッダーなし
    const res = await fetch(c.base + "/webhooks/recall", { method: "POST", body: "{}" });
    assert.equal(res.status, 401);
    const ok = await c.webhook(statusPayload(bot.recallBotId, "in_waiting_room", T(0)));
    assert.equal(ok.status, 200);
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}`)).json.status, "waiting");
  } finally { await c.close(); }
});

test("Webhook：同じ webhook-id は二度処理しない", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake });
  try {
    const bot = await createBot(c);
    const p = statusPayload(bot.recallBotId, "in_call_recording", T(1));
    assert.equal((await c.webhook(p, { id: "msg_dup" })).json.duplicate, false);
    const n = (await c.req("GET", `/v1/bots/${bot.id}`)).json.events.length;
    // 同じ ID で中身を変えても処理しない
    const second = await c.webhook(statusPayload(bot.recallBotId, "fatal", T(2), "bot_errored"), { id: "msg_dup" });
    assert.equal(second.status, 200);
    assert.equal(second.json.duplicate, true);
    const after = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    assert.equal(after.status, "recording");
    assert.equal(after.events.length, n);
    const rows = c.app.db.prepare("SELECT COUNT(*) AS n FROM webhook_events").get() as any;
    assert.equal(rows.n, 1);
  } finally { await c.close(); }
});

test("状態の対応づけと、順番の前後・重複の扱い", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake });
  try {
    const bot = await createBot(c);
    const { ws, messages } = await connectEvents(c.base, c.token);
    const send = (code: string, at: string, sub: string | null = null) => c.webhook(statusPayload(bot.recallBotId, code, at, sub));
    const get = async () => (await c.req("GET", `/v1/bots/${bot.id}`)).json;

    await send("joining_call", T(0));
    assert.equal((await get()).status, "preparing");
    await send("in_waiting_room", T(1));
    assert.equal((await get()).status, "waiting");
    await send("in_call_not_recording", T(2));
    assert.equal((await get()).status, "joined");
    // 録音中が先に届き、古い「入室待ち」があとから届いても戻らない
    await send("in_call_recording", T(3));
    await send("in_waiting_room", T(1, 30));
    let b = await get();
    assert.equal(b.status, "recording");
    assert.equal(b.recordingStartedAt, T(3));
    // 同じ通知の繰り返しは何も変えず、配信もしない
    const before = messages.length;
    await send("in_call_recording", T(3));
    assert.equal((await get()).events.length, b.events.length);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(messages.length, before);
    // 録音の一時停止 → 再開。開始時刻は最初のまま
    await send("in_call_not_recording", T(5));
    assert.equal((await get()).status, "joined");
    await send("in_call_recording", T(6));
    b = await get();
    assert.equal(b.status, "recording");
    assert.equal(b.recordingStartedAt, T(3));
    // 終了 → 取り込み中。遅れて届いた古い状態では戻らない
    await send("call_ended", T(30), "bot_received_leave_call");
    assert.equal((await get()).status, "ingesting");
    await send("in_call_recording", T(29));
    assert.equal((await get()).status, "ingesting");
    // done：音声 URL がまだ無ければ取り込み中のまま、取れたら done + audioReady
    await send("done", T(31));
    assert.equal((await get()).status, "ingesting");
    fake.audioUrl = "https://example.test/audio.mp3";
    b = await waitFor(async () => { const j = await get(); return j.status === "done" && j; }, 2000, "done");
    assert.equal(b.audioReady, true);
    // 完了後の fatal では変わらない
    await send("fatal", T(32), "bot_errored");
    assert.equal((await get()).status, "done");
    assert.ok(b.events.some((e: any) => e.status === "in_waiting_room" && e.at === T(1, 30)), "古い通知も記録はする");
    ws.close();
  } finally { await c.close(); }
});

test("録音の通知より先に call_ended が届いても、あとから開始時刻を埋める", async () => {
  const fake = new FakeAdapter();
  fake.audioUrl = "https://example.test/a.mp3";
  const c = await setup({ adapter: fake });
  try {
    const bot = await createBot(c);
    await c.webhook(statusPayload(bot.recallBotId, "call_ended", T(10), "call_ended_by_host"));
    await c.webhook(statusPayload(bot.recallBotId, "in_call_recording", T(2)));
    const b = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    assert.equal(b.status, "ingesting");
    assert.equal(b.recordingStartedAt, T(2));
  } finally { await c.close(); }
});

test("失敗の文言（fatal・入室拒否・録音前の退出・録音なしの done）", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake });
  try {
    const cases: [string, string | null, RegExp][] = [
      ["fatal", "meeting_link_invalid", /URL無効/],
      ["fatal", "meeting_not_found", /URL無効/],
      ["fatal", "google_meet_bot_blocked", /入室拒否/],
      ["fatal", "something_new", /ボットでエラー.*something_new/],
      ["call_ended", "bot_kicked_from_waiting_room", /入室拒否/],
      ["call_ended", "timeout_exceeded_waiting_room", /待ち時間切れ/],
      ["call_ended", "bot_received_leave_call", /録音を始める前に退出/],
      // 対処まで書く：主催者に頼むこと、またはボットなしで録る
      ["fatal", "zoom_obf_or_zak_missing_or_invalid", /社外の Zoom.*ボットなし/],
      ["fatal", "google_meet_knocking_disabled", /参加リクエストを有効に.*ボットなし/],
      ["call_ended", "timeout_exceeded_recording_permission_denied", /ローカル録画を許可/],
    ];
    for (const [i, [code, sub, re]] of cases.entries()) {
      const bot = await createBot(c, `f${i}`);
      await c.webhook(statusPayload(bot.recallBotId, code, T(1), sub));
      const b = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
      assert.equal(b.status, "failed", `${code}/${sub}`);
      assert.match(b.error, re);
    }
    // 入室済みで録音しないまま会議が終わり、done になっても音声が無い → failed
    const bot = await createBot(c, "norec");
    await c.webhook(statusPayload(bot.recallBotId, "in_call_not_recording", T(1)));
    await c.webhook(statusPayload(bot.recallBotId, "call_ended", T(2), "call_ended_by_host"));
    await c.webhook(statusPayload(bot.recallBotId, "done", T(3)));
    const b = await waitFor(async () => { const j = (await c.req("GET", `/v1/bots/${bot.id}`)).json; return j.status === "failed" && j; }, 2000, "failed");
    assert.match(b.error, /録音はありません/);
  } finally { await c.close(); }
});

test("作成の応答より先に Webhook が届いても metadata で結びつく／知らないボットは無視", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake });
  try {
    const bot = await createBot(c);
    const p = statusPayload("rb-unknown", "in_waiting_room", T(1));
    assert.equal((await c.webhook(p)).status, 200);
    // recall_bot_id が未記録の状態を作って metadata だけで結びつける
    c.app.db.prepare("UPDATE bots SET recall_bot_id = NULL WHERE id = ?").run(bot.id);
    const p2 = statusPayload("rb-new", "in_waiting_room", T(1));
    (p2.data.bot as any).metadata = { myrec_bot_id: bot.id };
    await c.webhook(p2);
    const b = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    assert.equal(b.status, "waiting");
    assert.equal(b.recallBotId, "rb-new");
  } finally { await c.close(); }
});

test("WebSocket：そのユーザーの接続にだけ配信する", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake });
  try {
    const mine = await connectEvents(c.base, c.token);
    const otherTok = c.otherUserToken();
    const other = await connectEvents(c.base, otherTok);
    const bot = await createBot(c);
    await c.webhook(statusPayload(bot.recallBotId, "in_waiting_room", T(1)));
    await waitFor(() => mine.messages.some((m) => m.bot.status === "waiting"), 2000, "配信");
    const m = mine.messages.find((x) => x.bot.status === "waiting");
    assert.equal(m.type, "bot");
    assert.equal(m.bot.id, bot.id);
    assert.deepEqual(Object.keys(m.bot).sort(), ["audioReady", "error", "events", "id", "meetingId", "recallBotId", "recordingStartedAt", "status"]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(other.messages.length, 0);
    mine.ws.close(); other.ws.close();
  } finally { await c.close(); }
});
