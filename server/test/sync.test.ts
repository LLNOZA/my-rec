import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.ts";

const doc = (title: string) => ({ v: 1, meeting: { id: "m1", title }, utterances: [] });

test("同期：書いた文書を別の端末が取り出せる。版が古い書き込みは衝突", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const other = c.newToken("Mac B");
    const p1 = await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 0, deleted: false, data: doc("A") }] });
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.json.results, [{ id: "m1", ok: true, seq: 1 }]);
    const pull = await c.req("GET", "/v1/sync/pull?since=0", undefined, other);
    assert.equal(pull.json.docs.length, 1);
    assert.equal(pull.json.docs[0].data.meeting.title, "A");
    assert.equal(pull.json.last, 1);
    assert.equal(pull.json.more, false);
    // B が版 1 を元に直す → 受け付け。A が古い版 0 のまま直す → 衝突
    const p2 = await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 1, deleted: false, data: doc("B") }] }, other);
    assert.deepEqual(p2.json.results, [{ id: "m1", ok: true, seq: 2 }]);
    const p3 = await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 0, deleted: false, data: doc("A2") }] });
    assert.deepEqual(p3.json.results, [{ id: "m1", ok: false, reason: "conflict", seq: 2 }]);
    // since より新しいものだけ
    assert.equal((await c.req("GET", "/v1/sync/pull?since=2")).json.docs.length, 0);
    const s = await c.req("GET", "/v1/sync/stats");
    assert.equal(s.json.meetings, 1);
    assert.equal(s.json.files, true);
  } finally { await c.close(); }
});

test("同期：削除は墓標として伝わり、音声ファイルも消える", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 0, deleted: false, data: doc("A") }] });
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const put = await fetch(c.base + "/v1/files/meetings/m1/mic-r1.m4a", { method: "PUT", body: bytes, headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(put.status, 200);
    const get = await fetch(c.base + "/v1/files/meetings/m1/mic-r1.m4a", { headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(get.status, 200);
    assert.equal(get.headers.get("content-type"), "audio/mp4");
    assert.deepEqual(new Uint8Array(await get.arrayBuffer()), bytes);
    assert.equal(get.headers.get("accept-ranges"), "bytes");
    // 再生位置を移すときの途中からの取り出し（Range）
    const part = await fetch(c.base + "/v1/files/meetings/m1/mic-r1.m4a", { headers: { Authorization: `Bearer ${c.token}`, Range: "bytes=1-3" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 1-3/5");
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), new Uint8Array([2, 3, 4]));
    const tail = await fetch(c.base + "/v1/files/meetings/m1/mic-r1.m4a", { headers: { Authorization: `Bearer ${c.token}`, Range: "bytes=3-" } });
    assert.equal(tail.status, 206);
    assert.deepEqual(new Uint8Array(await tail.arrayBuffer()), new Uint8Array([4, 5]));
    const bad = await fetch(c.base + "/v1/files/meetings/m1/mic-r1.m4a", { headers: { Authorization: `Bearer ${c.token}`, Range: "bytes=9-" } });
    assert.equal(bad.status, 416);
    await bad.arrayBuffer().catch(() => {});
    const head = await fetch(c.base + "/v1/files/meetings/m1/mic-r1.m4a", { method: "HEAD", headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(head.status, 200);
    const del = await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 1, deleted: true }] });
    assert.equal(del.json.results[0].ok, true);
    const pulled = (await c.req("GET", "/v1/sync/pull?since=1")).json.docs;
    assert.deepEqual(pulled.map((d: any) => [d.id, d.deleted, d.data]), [["m1", true, null]]);
    const gone = await fetch(c.base + "/v1/files/meetings/m1/mic-r1.m4a", { headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(gone.status, 404);
  } finally { await c.close(); }
});

test("同期：入力の確認（トークン・形・ファイル名・大きさ）", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.equal((await c.req("GET", "/v1/sync/pull", undefined, null)).status, 401);
    assert.equal((await c.req("POST", "/v1/sync/push", { docs: [{ id: "../x", baseSeq: 0, data: {} }] })).status, 400);
    assert.equal((await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 0 }] })).status, 400);
    assert.equal((await c.req("POST", "/v1/sync/push", {})).status, 400);
    const big = { id: "m1", baseSeq: 0, data: { s: "あ".repeat(700_000) } };
    const r = await c.req("POST", "/v1/sync/push", { docs: [big] });
    assert.equal(r.status, 413);
    assert.match(r.json.message, /大きすぎ/);
    const bad = await fetch(c.base + "/v1/files/meetings/m1/..%2Fsecret", { headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(bad.status, 400);
    // ページ分け
    for (let i = 0; i < 5; i++) await c.req("POST", "/v1/sync/push", { docs: [{ id: `p${i}`, baseSeq: 0, data: doc(String(i)) }] });
    const page = (await c.req("GET", "/v1/sync/pull?since=0&limit=2")).json;
    assert.equal(page.docs.length, 2);
    assert.equal(page.more, true);
    const rest = (await c.req("GET", `/v1/sync/pull?since=${page.last}&limit=10`)).json;
    assert.equal(rest.docs.length, 3);
    assert.equal(rest.more, false);
  } finally { await c.close(); }
});

test("音声の置き場がなければ 503 で分かる言葉を返す", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", FILES_DIR: "off" } });
  try {
    const r = await fetch(c.base + "/v1/files/meetings/m1/a.m4a", { headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(r.status, 503);
    assert.equal((await c.req("GET", "/v1/sync/stats")).json.files, false);
  } finally { await c.close(); }
});

test("ブラウザ版：署名つき URL で音声を取り出せる（トークンなし）。期限切れ・改ざんは 403", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const key = "meetings/m9/mic-r1.m4a";
    await c.req("POST", "/v1/sync/push", { docs: [{ id: "m9", baseSeq: 0, deleted: false, data: { v: 1, meeting: { id: "m9", title: "x" } } }] });
    await fetch(`${c.base}/v1/files/${key}`, { method: "PUT", body: new Uint8Array([9, 8, 7]), headers: { Authorization: `Bearer ${c.token}` } });
    const s = await c.req("POST", "/v1/files-sign", { key });
    assert.equal(s.status, 200);
    assert.match(s.json.url, /^\/v1\/files\/meetings\/m9\/mic-r1\.m4a\?tid=/);
    const ok = await fetch(c.base + s.json.url);
    assert.equal(ok.status, 200);
    assert.deepEqual(new Uint8Array(await ok.arrayBuffer()), new Uint8Array([9, 8, 7]));
    assert.equal((await fetch(c.base + s.json.url.replace(/sig=[0-9a-f]{4}/, "sig=0000"))).status, 403);
    assert.equal((await fetch(c.base + s.json.url.replace("mic-r1", "browser-r1"))).status, 403);
    const past = s.json.url.replace(/exp=\d+/, "exp=1000");
    assert.equal((await fetch(c.base + past)).status, 403);
    assert.equal((await c.req("POST", "/v1/files-sign", { key: "../etc" })).status, 400);
  } finally { await c.close(); }
});

test("ブラウザ版：終わったボットの録音を置き場に移し、Recall 側を消す", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", MOCK_STEP_MS: "100", MOCK_AUTO_END_SEC: "1" } });
  try {
    const b = await c.req("POST", "/v1/bots", { meetingId: "web1", meetingUrl: "https://meet.google.com/abc-defg-hij" });
    assert.equal(b.status, 201);
    let bot = b.json;
    for (let i = 0; i < 100 && bot.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      bot = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    }
    assert.equal(bot.status, "done");
    const a = await c.req("POST", `/v1/bots/${bot.id}/archive`);
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(a.json.key, `meetings/web1/bot-${bot.id}.wav`);
    // 録画も置き場に入る
    assert.equal(a.json.video, `bot-${bot.id}.mp4`);
    const vf = await fetch(`${c.base}/v1/files/meetings/web1/${a.json.video}`, { headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(vf.status, 200);
    assert.equal(vf.headers.get("content-type"), "video/mp4");
    // もう一度呼んでも（Recall 側は消えたあと）、置いたものを返す
    const again = await c.req("POST", `/v1/bots/${bot.id}/archive`);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.json.video, `bot-${bot.id}.mp4`);
    const f = await fetch(`${c.base}/v1/files/${a.json.key}`, { headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(f.status, 200);
    assert.ok((await f.arrayBuffer()).byteLength > 44);
    // Recall 側は消えた
    assert.equal((await c.req("GET", `/v1/bots/${bot.id}/audio`)).status, 410);
  } finally { await c.close(); }
});

test("Mac アプリ：音声を取ったあと、録画だけ置き場に移してから Recall 側を消す", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", MOCK_STEP_MS: "100", MOCK_AUTO_END_SEC: "1" } });
  try {
    const b = await c.req("POST", "/v1/bots", { meetingId: "mac1", meetingUrl: "https://meet.google.com/abc-defg-hij" });
    let bot = b.json;
    for (let i = 0; i < 100 && bot.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      bot = (await c.req("GET", `/v1/bots/${bot.id}`)).json;
    }
    assert.equal((await fetch(`${c.base}/v1/bots/${bot.id}/audio`, { headers: { Authorization: `Bearer ${c.token}` } })).status, 200);
    const v = await c.req("POST", `/v1/bots/${bot.id}/archive-video`);
    assert.equal(v.status, 200, JSON.stringify(v.json));
    assert.equal(v.json.video, `bot-${bot.id}.mp4`);
    assert.equal((await c.req("POST", `/v1/bots/${bot.id}/ack-download`)).status, 200);
    // 消したあとでも、置いた録画は返る
    assert.equal((await c.req("POST", `/v1/bots/${bot.id}/archive-video`)).json.video, `bot-${bot.id}.mp4`);
  } finally { await c.close(); }
});
