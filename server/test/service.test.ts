import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeAdapter, setup, statusPayload } from "./helpers.ts";
import { RecallError } from "../src/types.ts";

const URL = "https://teams.microsoft.com/l/meetup-join/abc";
const iso = (t: number) => new Date(t).toISOString();

test("入室待ちが15分続いたら退出させて failed（待ち時間切れ）", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake, fakeClock: true });
  try {
    const bot = (await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: URL, botName: "b", chatMessage: null })).json;
    assert.equal(fake.calls[0].opts!.waitingRoomTimeoutSec, 900);
    await c.webhook(statusPayload(bot.recallBotId, "in_waiting_room", iso(c.clock.t)));
    c.clock.t += 14 * 60000;
    await c.app.service.sweep();
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}`)).json.status, "waiting");
    assert.equal(fake.count("leaveCall"), 0);
    c.clock.t += 61000;
    await c.app.service.sweep();
    const b = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    assert.equal(b.status, "failed");
    assert.match(b.error, /待ち時間切れ/);
    assert.equal(fake.count("leaveCall"), 1);
    // その後に届く Recall の call_ended では変わらない
    await c.webhook(statusPayload(bot.recallBotId, "call_ended", iso(c.clock.t), "bot_received_leave_call"));
    assert.match((await c.req("GET", `/v1/bots/${bot.id}`)).json.error, /待ち時間切れ/);
  } finally { await c.close(); }
});

test("月の利用量を数え、上限を超えたら新しいボットを断る", async () => {
  const fake = new FakeAdapter();
  fake.audioUrl = "https://example.test/a.mp3";
  const c = await setup({ adapter: fake, fakeClock: true, env: { MONTHLY_LIMIT_MINUTES: "15" } });
  try {
    const t0 = c.clock.t;
    const bot = (await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: URL, botName: "b", chatMessage: null })).json;
    await c.webhook(statusPayload(bot.recallBotId, "in_waiting_room", iso(t0)));
    await c.webhook(statusPayload(bot.recallBotId, "in_call_recording", iso(t0 + 60000)));
    c.clock.t = t0 + 6 * 60000 + 1000; // 入室から 5分1秒（進行中）→ 6分
    let u = (await c.req("GET", "/v1/usage")).json;
    assert.deepEqual(u, { month: "2026-11", botMinutes: 6, limitMinutes: 15 });
    await c.webhook(statusPayload(bot.recallBotId, "call_ended", iso(t0 + 11 * 60000 + 30000), "call_ended_by_host")); // 10分30秒 → 11分
    c.clock.t = t0 + 60 * 60000;
    u = (await c.req("GET", "/v1/usage")).json;
    assert.equal(u.botMinutes, 11);

    const b2 = (await c.req("POST", "/v1/bots", { meetingId: "m2", meetingUrl: URL, botName: "b", chatMessage: null })).json;
    await c.webhook(statusPayload(b2.recallBotId, "in_call_not_recording", iso(c.clock.t)));
    await c.webhook(statusPayload(b2.recallBotId, "call_ended", iso(c.clock.t + 4 * 60000), "call_ended_by_host"));
    assert.equal((await c.req("GET", "/v1/usage")).json.botMinutes, 15);
    const refused = await c.req("POST", "/v1/bots", { meetingId: "m3", meetingUrl: URL, botName: "b", chatMessage: null });
    assert.equal(refused.status, 429);
    assert.equal(refused.json.error, "monthly_limit_exceeded");
    assert.equal(fake.count("createBot"), 2);
    // 翌月は 0 から
    c.clock.t = Date.parse("2026-12-01T00:00:00Z");
    assert.deepEqual((await c.req("GET", "/v1/usage")).json, { month: "2026-12", botMinutes: 0, limitMinutes: 15 });
  } finally { await c.close(); }
});

test("ack-download で Recall 側の録音削除を呼ぶ（完了前は 409、2回目は呼ばない）", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake });
  try {
    const bot = (await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: URL, botName: "b", chatMessage: "録音中です" })).json;
    assert.equal(fake.calls[0].opts!.chatMessage, "録音中です");
    const now = Date.now();
    await c.webhook(statusPayload(bot.recallBotId, "in_call_recording", iso(now)));
    assert.equal((await c.req("POST", `/v1/bots/${bot.id}/ack-download`)).status, 409);
    await c.webhook(statusPayload(bot.recallBotId, "call_ended", iso(now + 1000), "call_ended_by_host"));
    fake.audioUrl = "https://example.test/a.mp3";
    await c.webhook(statusPayload(bot.recallBotId, "done", iso(now + 2000)));
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}`)).json.status, "done");
    const audio = await c.req("GET", `/v1/bots/${bot.id}/audio`);
    assert.equal(audio.status, 200);
    assert.equal(audio.res.headers.get("content-type"), "audio/mpeg");
    assert.deepEqual((await c.req("POST", `/v1/bots/${bot.id}/ack-download`)).json, { ok: true });
    assert.deepEqual(fake.calls.filter((x) => x.method === "deleteMedia").map((x) => x.recallBotId), [bot.recallBotId]);
    assert.deepEqual((await c.req("POST", `/v1/bots/${bot.id}/ack-download`)).json, { ok: true });
    assert.equal(fake.count("deleteMedia"), 1);
  } finally { await c.close(); }
});

test("退出は Recall の leave_call を呼ぶ／作成失敗は failed のボットを返す", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake });
  try {
    const bot = (await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: URL, botName: "b", chatMessage: null })).json;
    const left = await c.req("POST", `/v1/bots/${bot.id}/leave`);
    assert.equal(left.status, 200);
    assert.equal(fake.count("leaveCall"), 1);
    assert.ok(left.json.events.some((e: any) => e.status === "leave_requested"));

    fake.failCreate = new RecallError("bad", 400, '{"meeting_url":["invalid"]}');
    const f = await c.req("POST", "/v1/bots", { meetingId: "m2", meetingUrl: URL, botName: "b", chatMessage: null });
    assert.equal(f.status, 201);
    assert.equal(f.json.status, "failed");
    assert.match(f.json.error, /URL無効/);
  } finally { await c.close(); }
});

test("17.35 Webhook が届かず止まったボットを、Recall の履歴と照らし合わせて進める", async () => {
  const fake = new FakeAdapter();
  fake.audioUrl = "https://example.test/a.mp3";
  const c = await setup({ adapter: fake, fakeClock: true });
  try {
    const t0 = c.clock.t;
    const bot = (await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: URL, botName: "b", chatMessage: null })).json;
    await c.webhook(statusPayload(bot.recallBotId, "in_call_recording", iso(t0 + 60000)));
    // 会議は終わったが、Webhook（call_ended・done）が届かなかった
    fake.statusChanges.set(bot.recallBotId, [
      { code: "in_call_recording", subCode: null, at: iso(t0 + 60000) },
      { code: "call_ended", subCode: "call_ended_by_host", at: iso(t0 + 30 * 60000) },
      { code: "done", subCode: null, at: iso(t0 + 31 * 60000) },
    ]);
    c.clock.t = t0 + 5 * 60000;
    await c.app.service.sweep();
    assert.equal(fake.count("getStatusChanges"), 0, "新しいうちは問い合わせない");
    c.clock.t = t0 + 45 * 60000;
    await c.app.service.sweep();
    await new Promise((r) => setTimeout(r, 20));
    const b = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    assert.equal(b.status, "done");
    assert.equal(b.audioReady, true);
    // 同じ会議にまた呼べる
    const again = await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: URL, botName: "b", chatMessage: null });
    assert.equal(again.json.created ?? again.status === 201, true);
    // 利用量は終わった時刻まで（今まで数え続けない）
    assert.equal((await c.req("GET", "/v1/usage")).json.botMinutes, 29);
  } finally { await c.close(); }
});

test("17.35 Recall にボットがない（404）なら終える。照合は同じボットに 5 分おき", async () => {
  const fake = new FakeAdapter();
  const c = await setup({ adapter: fake, fakeClock: true });
  try {
    const t0 = c.clock.t;
    const bot = (await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: URL, botName: "b", chatMessage: null })).json;
    await c.webhook(statusPayload(bot.recallBotId, "in_call_not_recording", iso(t0 + 60000)));
    c.clock.t = t0 + 20 * 60000;
    await c.app.service.sweep(); // 履歴は変わらない → そのまま
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}`)).json.status, "joined");
    await c.app.service.sweep(); // 5 分たっていない → 問い合わせない
    assert.equal(fake.count("getStatusChanges"), 1);
    fake.statusChanges.set(bot.recallBotId, null);
    c.clock.t += 5 * 60000 + 1000;
    await c.app.service.sweep();
    const b = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    assert.equal(b.status, "failed");
    assert.match(b.error, /状態が分からなくなった/);
  } finally { await c.close(); }
});

test("17.35 退出を頼んで Recall が 400 なら、履歴と照らし合わせて終わらせる", async () => {
  const fake = new FakeAdapter();
  fake.audioUrl = "https://example.test/a.mp3";
  const c = await setup({ adapter: fake, fakeClock: true });
  try {
    const t0 = c.clock.t;
    const bot = (await c.req("POST", "/v1/bots", { meetingId: "m", meetingUrl: URL, botName: "b", chatMessage: null })).json;
    await c.webhook(statusPayload(bot.recallBotId, "in_call_recording", iso(t0 + 60000)));
    fake.leaveCall = async () => { throw new RecallError("bad", 400, ""); };
    fake.statusChanges.set(bot.recallBotId, [
      { code: "call_ended", subCode: "call_ended_by_host", at: iso(t0 + 10 * 60000) },
      { code: "done", subCode: null, at: iso(t0 + 11 * 60000) },
    ]);
    c.clock.t = t0 + 12 * 60000;
    await c.req("POST", `/v1/bots/${bot.id}/leave`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}`)).json.status, "done");
  } finally { await c.close(); }
});
