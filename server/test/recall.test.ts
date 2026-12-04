import { test } from "node:test";
import assert from "node:assert/strict";
import { LiveRecallAdapter, parseRecallWebhook } from "../src/recall.ts";

function fakeFetch(routes: Record<string, (init: RequestInit) => Response>) {
  const seen: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    seen.push({ url: u, init });
    const key = `${init.method ?? "GET"} ${u}`;
    const h = routes[key];
    if (!h) return new Response("not found: " + key, { status: 404 });
    return h(init);
  }) as typeof fetch;
  return { f, seen };
}
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const B = "https://us-west-2.recall.ai";

test("LiveRecallAdapter：作成は録音と録画（音声・画面のミックス）を依頼し、文字起こしを付けない", async () => {
  const { f, seen } = fakeFetch({ [`POST ${B}/api/v1/bot/`]: () => json({ id: "rb1" }, 201) });
  const a = new LiveRecallAdapter({ region: "us-west-2", apiKey: "KEY", fetchImpl: f });
  const r = await a.createBot({ myrecBotId: "my1", meetingUrl: "https://zoom.us/j/1", botName: "myrec 録音", chatMessage: "録音しています", waitingRoomTimeoutSec: 900 });
  assert.equal(r.recallBotId, "rb1");
  const body = JSON.parse(String(seen[0].init.body));
  assert.deepEqual(body, {
    meeting_url: "https://zoom.us/j/1",
    bot_name: "myrec 録音",
    recording_config: { video_mixed_mp4: {}, audio_mixed_mp3: {}, retention: { type: "timed", hours: 168 } },
    automatic_leave: { waiting_room_timeout: 900 },
    metadata: { myrec_bot_id: "my1" },
    chat: { on_bot_join: { send_to: "everyone", message: "録音しています" } },
  });
  assert.equal((seen[0].init.headers as any).Authorization, "Token KEY");
  // チャットなし
  await a.createBot({ myrecBotId: "my2", meetingUrl: "https://zoom.us/j/1", botName: "b", chatMessage: null, waitingRoomTimeoutSec: 900 });
  assert.equal(JSON.parse(String(seen[1].init.body)).chat, undefined);
});

test("LiveRecallAdapter：退出・音声 URL（近道 → audio_mixed 一覧）・削除", async () => {
  const { f, seen } = fakeFetch({
    [`POST ${B}/api/v1/bot/rb1/leave_call/`]: () => json({ id: "rb1" }),
    [`GET ${B}/api/v1/bot/rb1/`]: () => json({ id: "rb1", recordings: [{ id: "rec1", media_shortcuts: { audio_mixed: { data: { download_url: "https://s3/x.mp3" } } } }] }),
    [`GET ${B}/api/v1/bot/rb2/`]: () => json({ id: "rb2", recordings: [{ id: "rec2", media_shortcuts: {} }] }),
    [`GET ${B}/api/v1/audio_mixed/?recording_id=rec2`]: () => json({ results: [{ id: "am", data: { download_url: "https://s3/y.mp3" } }] }),
    [`GET ${B}/api/v1/bot/rb3/`]: () => json({ id: "rb3", recordings: [] }),
    [`POST ${B}/api/v1/bot/rb1/delete_media/`]: () => json({ id: "rb1" }),
    [`POST ${B}/api/v1/bot/rb2/delete_media/`]: () => json({ detail: "in progress" }, 409),
    [`POST ${B}/api/v1/bot/rb3/delete_media/`]: () => json({ detail: "in-progress bot" }, 400),
  });
  const a = new LiveRecallAdapter({ region: "us-west-2", apiKey: "KEY", fetchImpl: f });
  await a.leaveCall("rb1");
  assert.equal(seen[0].url, `${B}/api/v1/bot/rb1/leave_call/`);
  assert.equal(await a.getAudioUrl("rb1"), "https://s3/x.mp3");
  assert.equal(await a.getAudioUrl("rb2"), "https://s3/y.mp3");
  assert.equal(await a.getAudioUrl("rb3"), null);
  await a.deleteMedia("rb1");
  await a.deleteMedia("rb2"); // 409 は成功扱い
  await assert.rejects(a.deleteMedia("rb3"));
});

test("LiveRecallAdapter：録画 URL（近道 → video_mixed 一覧）、作っている途中、頼んでいない", async () => {
  const { f } = fakeFetch({
    [`GET ${B}/api/v1/bot/v1/`]: () => json({ id: "v1", recordings: [{ id: "r1", media_shortcuts: { video_mixed: { status: { code: "done" }, data: { download_url: "https://s3/v.mp4" } } } }] }),
    [`GET ${B}/api/v1/bot/v2/`]: () => json({ id: "v2", recordings: [{ id: "r2", media_shortcuts: { video_mixed: { status: { code: "processing" }, data: {} } } }] }),
    [`GET ${B}/api/v1/video_mixed/?recording_id=r2`]: () => json({ results: [] }),
    [`GET ${B}/api/v1/bot/v3/`]: () => json({ id: "v3", recordings: [{ id: "r3", media_shortcuts: { audio_mixed: {} } }] }),
    [`GET ${B}/api/v1/video_mixed/?recording_id=r3`]: () => json({ results: [] }),
    [`GET ${B}/api/v1/bot/v4/`]: () => json({ id: "v4", recordings: [{ id: "r4", media_shortcuts: {} }] }),
    [`GET ${B}/api/v1/video_mixed/?recording_id=r4`]: () => json({ results: [{ data: { download_url: "https://s3/w.mp4" } }] }),
    ["GET https://s3/v.mp4"]: () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "video/mp4", "content-length": "3" } }),
  });
  const a = new LiveRecallAdapter({ region: "us-west-2", apiKey: "KEY", fetchImpl: f });
  assert.equal(await a.getVideoUrl("v1"), "https://s3/v.mp4");
  assert.equal(await a.getVideoUrl("v2"), "pending");
  assert.equal(await a.getVideoUrl("v3"), null);
  assert.equal(await a.getVideoUrl("v4"), "https://s3/w.mp4");
  const v = await a.fetchVideo("v1");
  assert.ok(v && v !== "pending" && v.contentLength === 3 && v.contentType === "video/mp4");
  assert.equal(await a.fetchVideo("v2"), "pending");
});

test("parseRecallWebhook：状態変化とそれ以外", () => {
  const s = parseRecallWebhook({ event: "bot.in_call_recording", data: { data: { code: "in_call_recording", sub_code: null, updated_at: "2026-11-10T10:00:00.123456Z" }, bot: { id: "rb1", metadata: { myrec_bot_id: "my1" } } } });
  assert.deepEqual(s.status, { recallBotId: "rb1", myrecBotId: "my1", code: "in_call_recording", subCode: null, at: "2026-11-10T10:00:00.123456Z" });
  const m = parseRecallWebhook({ event: "audio_mixed.done", data: { bot: { id: "rb1" } } });
  assert.equal(m.media?.event, "audio_mixed.done");
  assert.deepEqual(parseRecallWebhook({}), {});
});
