import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeWav } from "../../app/ui/src/capture/vad.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashToken } from "../src/db.ts";
import { connectEvents, setup } from "./helpers.ts";

test("/healthz は認証なし、/v1 は Bearer が必要", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.deepEqual((await c.req("GET", "/healthz", undefined, null)).json, { ok: true });
    assert.equal((await c.req("GET", "/v1/usage", undefined, null)).status, 401);
    assert.equal((await c.req("GET", "/v1/usage", undefined, "myrec_wrong")).status, 401);
    const ok = await c.req("GET", "/v1/usage");
    assert.equal(ok.status, 200);
    assert.match(ok.json.month, /^\d{4}-\d{2}$/);
    // WebSocket もトークンが要る
    await assert.rejects(connectEvents(c.base, "myrec_wrong"));
  } finally { await c.close(); }
});

test("ほかのユーザーのボットは見えない。同じユーザーなら別の端末からも見える", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", MOCK_STEP_MS: "1000" } });
  try {
    const created = await c.req("POST", "/v1/bots", { meetingId: "m1", meetingUrl: "https://meet.google.com/abc-defg-hij", botName: "x", chatMessage: null });
    assert.equal(created.status, 201);
    const other = c.otherUserToken();
    assert.equal((await c.req("GET", `/v1/bots/${created.json.id}`, undefined, other)).status, 404);
    assert.equal((await c.req("GET", `/v1/bots/${created.json.id}`, undefined, c.newToken())).status, 200);
  } finally { await c.close(); }
});

test("npm run issue-token はトークンを表示し、DB にはハッシュだけを保存する", () => {
  const dir = mkdtempSync(join(tmpdir(), "myrec-token-"));
  try {
    const dbPath = join(dir, "t.sqlite");
    const out = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning", "scripts/issue-token.ts", "テスト端末"],
      { env: { ...process.env, DATABASE_PATH: dbPath }, encoding: "utf8" }).trim();
    assert.match(out, /^myrec_[A-Za-z0-9_-]{40,}$/);
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("SELECT * FROM tokens").all() as any[];
    db.close();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, "テスト端末");
    assert.equal(rows[0].token_hash, hashToken(out));
    assert.ok(!JSON.stringify(rows).includes(out), "平文のトークンが保存されている");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ブラウザ版：パスワードでログインしてトークンを受け取る。違えば断り、続けて失敗すると止める。ログアウトでトークンが使えなくなる", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", LOGIN_PASSWORD: "test-pass" } });
  try {
    const bad = await c.req("POST", "/v1/login", { password: "nope" }, null);
    assert.equal(bad.status, 401);
    assert.match(bad.json.message, /パスワードが違います/);
    const ok = await c.req("POST", "/v1/login", { password: "test-pass" }, null);
    assert.equal(ok.status, 200);
    const t = ok.json.token as string;
    assert.match(t, /^myrec_/);
    assert.equal((await c.req("GET", "/v1/usage", undefined, t)).status, 200);
    // ログアウト
    assert.equal((await c.req("POST", "/v1/logout", undefined, t)).status, 200);
    assert.equal((await c.req("GET", "/v1/usage", undefined, t)).status, 401);
    // 同じ所から 5 回失敗すると、正しいパスワードでもしばらく入れない
    for (let i = 0; i < 4; i++) assert.equal((await c.req("POST", "/v1/login", { password: "x" + i }, null)).status, 401);
    const locked = await c.req("POST", "/v1/login", { password: "test-pass" }, null);
    assert.equal(locked.status, 429);
    // 15 分たてば戻る
    c.app.db.prepare("UPDATE login_failures SET at = '2000-01-01T00:00:00.000Z'").run();
    assert.equal((await c.req("POST", "/v1/login", { password: "test-pass" }, null)).status, 200);
  } finally { await c.close(); }
});

test("17.42 ログインの失敗は IP とアカウントごとに数える。ほかの人の失敗で、別のアカウントは締め出されない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", LOGIN_PASSWORD: "test-pass" } });
  try {
    const admin = (await c.req("POST", "/v1/login", { password: "test-pass" }, null)).json.token as string;
    assert.equal((await c.req("POST", "/v1/users", { email: "hana@example.com", name: "花子", password: "hana-pass-1" }, admin)).status, 201);
    const login = (ip: string, body: unknown) =>
      fetch(c.base + "/v1/login", { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": ip }, body: JSON.stringify(body) }).then((r) => r.status);
    // 40 の IP から、管理者に 1 回ずつ失敗（以前は全体で 30 回を超えると全員が入れなくなった）
    for (let i = 0; i < 40; i++) assert.ok([401, 429].includes(await login(`10.0.0.${i}`, { password: "bad" + i })));
    // 管理者は締め出される（アカウントごとに 10 回）
    assert.equal(await login("10.9.9.9", { password: "test-pass" }), 429);
    // ほかのアカウントは入れる
    assert.equal(await login("10.9.9.9", { email: "hana@example.com", password: "hana-pass-1" }), 200);
  } finally { await c.close(); }
});

test("パスワードを設定していなければ、パスワードだけでは入れない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.equal((await c.req("POST", "/v1/login", { password: "" }, null)).status, 401);
  } finally { await c.close(); }
});

test("画面から Recall の設定を保存する：値は返さず、入っているかだけ。形が違えば断る", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", RECALL_WEBHOOK_SECRET: "", RECALL_API_KEY: "" } });
  try {
    const v0 = (await c.req("GET", "/v1/config")).json;
    assert.equal(v0.recallKeySet, false);
    assert.equal(v0.region, "us-west-2");
    assert.match(v0.webhookUrl, /\/webhooks\/recall$/);
    assert.equal((await c.req("PUT", "/v1/config", { recallWebhookSecret: "abc" })).status, 400);
    assert.equal((await c.req("PUT", "/v1/config", { recallRegion: "mars-1" })).status, 400);
    assert.equal((await c.req("PUT", "/v1/config", { recallApiKey: "short" })).status, 400);
    const v1 = await c.req("PUT", "/v1/config", { recallApiKey: "0123456789abcdef0123456789abcdef", recallWebhookSecret: "whsec_ZGV2ZGV2ZGV2ZGV2", recallRegion: "ap-northeast-1" });
    assert.equal(v1.status, 200);
    assert.equal(v1.json.recallKeySet, true);
    assert.equal(v1.json.webhookSecretSet, true);
    assert.equal(v1.json.region, "ap-northeast-1");
    assert.ok(!JSON.stringify(v1.json).includes("0123456789abcdef"));
    // 画面で入れたシークレットで Webhook の署名を確かめる
    const r = await c.webhook({ event: "bot.done", data: { data: { code: "done" }, bot: { id: "x", metadata: {} } } }, { secret: "whsec_ZGV2ZGV2ZGV2ZGV2" });
    assert.equal(r.status, 200);
    // 消す
    const v2 = await c.req("PUT", "/v1/config", { recallApiKey: null });
    assert.equal(v2.json.recallKeySet, false);
    assert.equal((await c.req("GET", "/v1/config", undefined, null)).status, 401);
  } finally { await c.close(); }
});

test("OpenAI のキーをサーバーに置き、Mac アプリ（端末トークン）だけが受け取れる。ブラウザのログインでは取り出せない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", LOGIN_PASSWORD: "pw-for-test" } });
  try {
    assert.equal((await c.req("GET", "/v1/config")).json.openaiKeySet, false);
    assert.equal((await c.req("PUT", "/v1/config", { openaiApiKey: "not-a-key" })).status, 400);
    const key = "sk-test_abcdefghijklmnopqrstuvwxyz0123";
    const v = await c.req("PUT", "/v1/config", { openaiApiKey: key });
    assert.equal(v.json.openaiKeySet, true);
    assert.ok(!JSON.stringify(v.json).includes(key));
    // 端末トークン（Mac）は受け取れる
    const got = await c.req("GET", "/v1/config/openai-key");
    assert.equal(got.json.key, key);
    // ブラウザのログインのトークンは断る
    const web = (await c.req("POST", "/v1/login", { password: "pw-for-test" }, null)).json.token;
    assert.equal((await c.req("GET", "/v1/config/openai-key", undefined, web)).status, 403);
    // でも設定（入っているか）は見られる
    assert.equal((await c.req("GET", "/v1/config", undefined, web)).json.openaiKeySet, true);
    // 消せる
    assert.equal((await c.req("PUT", "/v1/config", { openaiApiKey: null })).json.openaiKeySet, false);
    assert.equal((await c.req("GET", "/v1/config/openai-key")).json.key, null);
  } finally { await c.close(); }
});

test("ブラウザ版の文字起こし：キーがなければ分かる言葉で 503、WAV でなければ 400", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const wav = new Uint8Array(44 + 3200);
    const noKey = await fetch(c.base + "/v1/transcribe", { method: "POST", body: wav, headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(noKey.status, 503);
    assert.match((await noKey.json()).message, /OpenAI の API キー/);
    await c.req("PUT", "/v1/config", { openaiApiKey: "sk-test_abcdefghijklmnopqrstuvwxyz0123" });
    const tiny = await fetch(c.base + "/v1/transcribe", { method: "POST", body: new Uint8Array(10), headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(tiny.status, 400);
    const fakeWav = await fetch(c.base + "/v1/transcribe", { method: "POST", body: new Uint8Array(100), headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(fakeWav.status, 400);
    const badChunk = new Uint8Array(100);
    badChunk.set([0x52, 0x49, 0x46, 0x46], 0);
    badChunk.set([0x41, 0x56, 0x49, 0x20], 8); // RIFF....AVI (not WAVE)
    assert.equal((await fetch(c.base + "/v1/transcribe", { method: "POST", body: badChunk, headers: { Authorization: `Bearer ${c.token}` } })).status, 400);
    const waveNoChunks = new Uint8Array(100);
    waveNoChunks.set([0x52, 0x49, 0x46, 0x46], 0);
    waveNoChunks.set([0x57, 0x41, 0x56, 0x45], 8); // RIFF....WAVE without fmt / data chunks
    assert.equal((await fetch(c.base + "/v1/transcribe", { method: "POST", body: waveNoChunks, headers: { Authorization: `Bearer ${c.token}` } })).status, 400);
    const validWav = new Uint8Array(44 + 100);
    const wv = new DataView(validWav.buffer);
    validWav.set([0x52, 0x49, 0x46, 0x46], 0);
    wv.setUint32(4, 36 + 100, true);
    validWav.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
    wv.setUint32(16, 16, true);
    wv.setUint16(20, 1, true);
    wv.setUint16(22, 1, true);
    wv.setUint32(24, 16000, true);
    wv.setUint32(28, 32000, true);
    wv.setUint16(32, 2, true);
    wv.setUint16(34, 16, true);
    validWav.set([0x64, 0x61, 0x74, 0x61], 36);
    wv.setUint32(40, 100, true);
    assert.equal((await fetch(c.base + "/v1/transcribe?language=invalid", { method: "POST", body: validWav, headers: { Authorization: `Bearer ${c.token}` } })).status, 400);
    assert.equal((await fetch(c.base + "/v1/transcribe", { method: "POST", body: wav })).status, 401);
  } finally { await c.close(); }
});

test("transcribe accepts browser WAV and rejects inconsistent RIFF lengths", async () => {
  let calls = 0;
  const c = await setup({ transcribe: async () => { calls++; return { ok: true as const, text: "ok" }; } });
  try {
    const post = (body: Uint8Array) => fetch(c.base + "/v1/transcribe", { method: "POST", body: new Uint8Array(body), headers: { Authorization: `Bearer ${c.token}` } });
    const wav = encodeWav(new Int16Array([1, -1]));
    assert.equal((await post(wav)).status, 200);
    const withExtraChunk = new Uint8Array(wav.length + 10);
    withExtraChunk.set(wav.subarray(0, 12));
    withExtraChunk.set([0x4a, 0x55, 0x4e, 0x4b, 1, 0, 0, 0, 42, 0], 12);
    withExtraChunk.set(wav.subarray(12), 22);
    new DataView(withExtraChunk.buffer).setUint32(4, withExtraChunk.length - 8, true);
    assert.equal((await post(withExtraChunk)).status, 200);
    assert.equal(calls, 2);
    const tooShort = wav.slice();
    new DataView(tooShort.buffer).setUint32(4, 4, true);
    assert.equal((await post(tooShort)).status, 400);
    const tooLong = wav.slice();
    new DataView(tooLong.buffer).setUint32(4, wav.length, true);
    assert.equal((await post(tooLong)).status, 400);
    assert.equal(calls, 2);
  } finally { await c.close(); }
});

test("Mac アプリのパスワードログインは端末トークン（OpenAI のキーを受け取れる）、ブラウザは受け取れない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", LOGIN_PASSWORD: "pw-mac" } });
  try {
    await c.req("PUT", "/v1/config", { openaiApiKey: "sk-test_abcdefghijklmnopqrstuvwxyz0123" });
    const mac = (await c.req("POST", "/v1/login", { password: "pw-mac", client: "mac", name: "MacBook" }, null)).json.token;
    const web = (await c.req("POST", "/v1/login", { password: "pw-mac" }, null)).json.token;
    assert.equal((await c.req("GET", "/v1/config/openai-key", undefined, mac)).status, 200);
    assert.equal((await c.req("GET", "/v1/config/openai-key", undefined, web)).status, 403);
  } finally { await c.close(); }
});

test("17.35 OpenAI のキーは端末に渡さない：メンバーの端末トークンは 403、入っているかだけ見られる", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", LOGIN_PASSWORD: "pw-admin" } });
  try {
    const key = "sk-test_abcdefghijklmnopqrstuvwxyz0123";
    const admin = (await c.req("POST", "/v1/login", { password: "pw-admin", client: "mac", name: "Admin Mac" }, null)).json.token;
    await c.req("PUT", "/v1/config", { openaiApiKey: key }, admin);
    assert.equal((await c.req("POST", "/v1/users", { email: "member@example.com", name: "メンバー", password: "member-pass-1" }, admin)).status, 201);
    const member = (await c.req("POST", "/v1/login", { email: "member@example.com", password: "member-pass-1", client: "mac", name: "MacBook" }, null)).json.token;
    const got = await c.req("GET", "/v1/config/openai-key", undefined, member);
    assert.equal(got.status, 403);
    assert.ok(!JSON.stringify(got.json).includes(key));
    const st = await c.req("GET", "/v1/config/openai", undefined, member);
    assert.equal(st.status, 200);
    assert.equal(st.json.configured, true);
    assert.ok(!JSON.stringify(st.json).includes(key));
    // 古い Mac の管理者はまだ受け取れる（0.1.41 まで）
    assert.equal((await c.req("GET", "/v1/config/openai-key", undefined, admin)).json.key, key);
  } finally { await c.close(); }
});
