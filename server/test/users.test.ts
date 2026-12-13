import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.ts";
import { hashPassword, verifyPassword } from "../src/users.ts";

const doc = (id: string, title: string) => ({ id, baseSeq: 0, deleted: false, data: { v: 1, meeting: { id, title } } });

test("hashPassword / verifyPassword：正しいパスワードだけを受け付け、同じパスワードでも別のハッシュを作る", () => {
  const password = "test-pass";
  const stored = hashPassword(password);
  const other = hashPassword(password);
  assert.equal(verifyPassword(password, stored), true);
  assert.equal(verifyPassword("wrong-pass", stored), false);
  assert.notEqual(other, stored);
  assert.equal(verifyPassword(password, other), true);
});

test("ISSUE16_REGRESSION_MALFORMED_HASH：保存済みハッシュが壊れていても verifyPassword は false を返す", () => {
  const malformed = [
    "",
    "bcrypt$100000$c2FsdA$aGFzaA",
    "pbkdf2$abc$s$h",
    "pbkdf2$0$s$h",
    "pbkdf2$-1$s$h",
    "pbkdf2$1.5$s$h",
  ];
  for (const stored of malformed) {
    assert.equal(verifyPassword("test-pass", stored), false, `malformed stored hash: ${JSON.stringify(stored)}`);
  }
});

test("ユーザー管理：以前のパスワードは管理者として入る。管理者がユーザーを作り、各自はメールで入る", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", LOGIN_PASSWORD: "test-pass" } });
  try {
    // 以前のデータ（持ち主のないトークンで書いた会議）
    await c.req("POST", "/v1/sync/push", { docs: [doc("old1", "以前の会議")] });
    const legacy = await c.req("POST", "/v1/login", { password: "test-pass" }, null);
    assert.equal(legacy.status, 200);
    assert.equal(legacy.json.user.role, "admin");
    const admin = legacy.json.token as string;
    assert.equal((await c.req("GET", "/v1/me", undefined, admin)).json.user.email, "admin");
    // 以前の会議は管理者のもの
    assert.deepEqual((await c.req("GET", "/v1/sync/pull?since=0", undefined, admin)).json.docs.map((d: any) => d.id), ["old1"]);
    // メール欄に admin でも入れる
    assert.equal((await c.req("POST", "/v1/login", { email: "admin", password: "test-pass" }, null)).status, 200);

    // ユーザーを作る（管理者だけ）
    const bad = await c.req("POST", "/v1/users", { email: "x", password: "short" }, admin);
    assert.equal(bad.status, 400);
    const weak = await c.req("POST", "/v1/users", { email: "hana@example.com", password: "short" }, admin);
    assert.equal(weak.status, 400);
    const cr = await c.req("POST", "/v1/users", { email: "Hana@Example.com", name: "花子", password: "hana-pass-1" }, admin);
    assert.equal(cr.status, 201);
    assert.equal(cr.json.user.email, "hana@example.com");
    assert.equal(cr.json.user.role, "member");
    assert.equal((await c.req("POST", "/v1/users", { email: "hana@example.com", password: "hana-pass-1" }, admin)).status, 409);

    const wrong = await c.req("POST", "/v1/login", { email: "hana@example.com", password: "nope-nope" }, null);
    assert.equal(wrong.status, 401);
    assert.match(wrong.json.message, /メールアドレスかパスワード/);
    const hl = await c.req("POST", "/v1/login", { email: "HANA@example.com", password: "hana-pass-1", client: "mac" }, null);
    assert.equal(hl.status, 200);
    const hana = hl.json.token as string;
    assert.equal(hl.json.user.name, "花子");

    // 一般ユーザーはユーザー管理とキーの変更ができない
    assert.equal((await c.req("GET", "/v1/users", undefined, hana)).status, 403);
    assert.equal((await c.req("PUT", "/v1/config", { openaiApiKey: "sk-x" }, hana)).status, 403);
    assert.equal((await c.req("GET", "/v1/config", undefined, hana)).json.canEdit, false);
    assert.equal((await c.req("GET", "/v1/config", undefined, admin)).json.canEdit, true);
    // 17.35 チーム共通の OpenAI のキーはメンバーの端末に渡さない（文字にするときは /v1/transcribe の中継）
    assert.equal((await c.req("GET", "/v1/config/openai-key", undefined, hana)).status, 403);
    assert.equal((await c.req("GET", "/v1/config/openai", undefined, hana)).status, 200);

    // 会議は分かれる
    assert.equal((await c.req("GET", "/v1/sync/pull?since=0", undefined, hana)).json.docs.length, 0);
    await c.req("POST", "/v1/sync/push", { docs: [doc("h1", "花子の会議")] }, hana);
    assert.deepEqual((await c.req("GET", "/v1/sync/pull?since=0", undefined, hana)).json.docs.map((d: any) => d.id), ["h1"]);
    assert.deepEqual((await c.req("GET", "/v1/sync/pull?since=0", undefined, admin)).json.docs.map((d: any) => d.id), ["old1"]);
    assert.equal((await c.req("GET", "/v1/sync/stats", undefined, hana)).json.meetings, 1);
    // ほかのユーザーの会議は書き換えられない
    const steal = await c.req("POST", "/v1/sync/push", { docs: [{ id: "old1", baseSeq: 1, deleted: true }] }, hana);
    assert.deepEqual(steal.json.results, [{ id: "old1", ok: false, reason: "forbidden", seq: 0 }]);

    // 音声も分かれる
    const put = (tok: string, key: string) => fetch(`${c.base}/v1/files/${key}`, { method: "PUT", body: new Uint8Array([1, 2]), headers: { Authorization: `Bearer ${tok}` } });
    assert.equal((await put(admin, "meetings/old1/a.m4a")).status, 200);
    assert.equal((await put(hana, "meetings/old1/b.m4a")).status, 404);
    assert.equal((await fetch(`${c.base}/v1/files/meetings/old1/a.m4a`, { headers: { Authorization: `Bearer ${hana}` } })).status, 404);
    assert.equal((await c.req("POST", "/v1/files-sign", { key: "meetings/old1/a.m4a" }, hana)).status, 404);
    assert.equal((await c.req("POST", "/v1/files-sign", { key: "meetings/old1/a.m4a" }, admin)).status, 200);

    // 自分のパスワードを変える
    assert.equal((await c.req("POST", "/v1/me/password", { current: "x", next: "new-pass-123" }, hana)).status, 400);
    assert.equal((await c.req("POST", "/v1/me/password", { current: "hana-pass-1", next: "new-pass-123" }, hana)).status, 200);
    assert.equal((await c.req("POST", "/v1/login", { email: "hana@example.com", password: "new-pass-123" }, null)).status, 200);

    // 管理者を外す・止める
    const list = (await c.req("GET", "/v1/users", undefined, admin)).json.users;
    const adminId = list.find((u: any) => u.email === "admin").id;
    const hanaId = list.find((u: any) => u.email === "hana@example.com").id;
    assert.equal((await c.req("PATCH", `/v1/users/${adminId}`, { role: "member" }, admin)).status, 400);
    assert.equal((await c.req("PATCH", `/v1/users/${adminId}`, { disabled: true }, admin)).status, 400);
    // 止めたらトークンも使えなくなり、ログインもできない
    const off = await c.req("PATCH", `/v1/users/${hanaId}`, { disabled: true }, admin);
    assert.equal(off.json.user.disabled, true);
    assert.equal((await c.req("GET", "/v1/me", undefined, hana)).status, 401);
    assert.equal((await c.req("POST", "/v1/login", { email: "hana@example.com", password: "new-pass-123" }, null)).status, 401);
    // 戻して、管理者がパスワードを決め直す
    await c.req("PATCH", `/v1/users/${hanaId}`, { disabled: false, password: "reset-pass-9", role: "admin" }, admin);
    const back = await c.req("POST", "/v1/login", { email: "hana@example.com", password: "reset-pass-9" }, null);
    assert.equal(back.json.user.role, "admin");
    // 管理者が2人いれば、もう一方は外せる
    assert.equal((await c.req("PATCH", `/v1/users/${adminId}`, { role: "member" }, back.json.token)).status, 200);
  } finally { await c.close(); }
});

test("ADMIN_EMAIL：以前の管理者をそのメールのアカウントにする。データとパスワードはそのまま", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock", LOGIN_PASSWORD: "test-pass" } });
  try {
    await c.req("POST", "/v1/sync/push", { docs: [doc("old1", "以前の会議")] });
    // まず以前の管理者ができる（ADMIN_EMAIL なし）
    assert.equal((await c.req("POST", "/v1/login", { password: "test-pass" }, null)).status, 200);
  } finally { await c.close(); }
  const c2 = await setup({ env: { RECALL_MODE: "mock", LOGIN_PASSWORD: "test-pass", ADMIN_EMAIL: "Owner@Example.com" } });
  try {
    await c2.req("POST", "/v1/sync/push", { docs: [doc("old1", "以前の会議")] });
    const byEmail = await c2.req("POST", "/v1/login", { email: "owner@example.com", password: "test-pass" }, null);
    assert.equal(byEmail.status, 200, JSON.stringify(byEmail.json));
    assert.equal(byEmail.json.user.email, "owner@example.com");
    assert.equal(byEmail.json.user.role, "admin");
    assert.deepEqual((await c2.req("GET", "/v1/sync/pull?since=0", undefined, byEmail.json.token)).json.docs.map((d: any) => d.id), ["old1"]);
    // メールなし（古いアプリ）でも同じアカウントに入る。admin ではもう入れない
    const legacy = await c2.req("POST", "/v1/login", { password: "test-pass" }, null);
    assert.equal(legacy.json.user.email, "owner@example.com");
    assert.equal((await c2.req("POST", "/v1/login", { email: "admin", password: "test-pass" }, null)).status, 401);
  } finally { await c2.close(); }
});
