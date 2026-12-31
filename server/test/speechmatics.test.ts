import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { issueToken } from "../src/db.ts";
import { setup, waitFor } from "./helpers.ts";

const path = "/v1/speechmatics";
const empty = { configured: false, updatedAt: null, verified: null };
const first = "mock-only-A", second = "mock-only-B";
const ephemeral = "short.mock.example";
const success = () => Response.json({ key_value: ephemeral });
const error = (status: number) => Response.json({ message: first + ephemeral + "upstream-error" }, { status });

async function fixture(t: TestContext, fetcher: typeof fetch = async () => assert.fail("不要な外部照会")) {
  let calls = 0;
  const c = await setup({ fakeClock: true, speechmaticsFetch: async (url, init) => { calls++; return fetcher(url, init); } });
  t.after(() => c.close());
  const mac = c.otherUserToken();
  const uid = (await c.req("GET", "/v1/me", undefined, mac)).json.user.id;
  const web = issueToken(c.app.db, "web", "web", uid).token;
  const read = async (tok = web) => {
    const r = await c.req("GET", path, undefined, tok);
    assert.equal(r.status, 200);
    assert.equal(r.res.headers.get("cache-control"), "no-store");
    return r.json;
  };
  return { ...c, uid, web, mac, read, calls: () => calls };
}

test("同じ一般利用者のブラウザ→Mac・Mac→ブラウザに保存・更新・削除を反映。長期キーは返さない", async t => {
  const sent: { url: string; method?: string; redirect?: string; authorized: boolean; body: string }[] = [];
  const c = await fixture(t, async (url, init) => {
    const expected = sent.length === 0 ? first : second;
    sent.push({ url: String(url), method: init?.method, redirect: init?.redirect,
      authorized: new Headers(init?.headers).get("Authorization") === "Bearer " + expected, body: String(init?.body) });
    return success();
  });
  assert.deepEqual(await c.read(), empty);
  assert.equal((await c.req("POST", path + "/test", {}, c.web)).json.ok, false);
  assert.equal((await c.req("POST", path + "/token", {}, c.mac)).status, 503);
  const saved = await c.req("PUT", path, { key: "  " + first + " " }, c.web);
  assert.equal(saved.status, 200);
  assert.equal(saved.res.headers.get("cache-control"), "no-store");
  assert.deepEqual(saved.json, { configured: true, updatedAt: new Date(c.clock.t).toISOString(), verified: null });
  assert.deepEqual(await c.read(c.mac), saved.json);
  assert.equal(c.calls(), 0);
  const checked = await c.req("POST", path + "/test", {}, c.web);
  assert.equal(checked.status, 200);
  assert.equal(checked.res.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(checked.json).sort(), ["message", "ok"]);
  assert.equal(checked.json.ok, true);
  assert.doesNotMatch(checked.json.message, /mock/);
  assert.deepEqual(await c.read(c.mac), { ...saved.json, verified: true });
  const updated = await c.req("PUT", path, { key: second }, c.mac);
  assert.equal(updated.status, 200);
  assert.ok(updated.json.updatedAt > saved.json.updatedAt);
  assert.deepEqual(await c.read(), { configured: true, updatedAt: updated.json.updatedAt, verified: null });
  const r = await c.req("POST", path + "/token", {}, c.mac);
  assert.equal(r.res.headers.get("cache-control"), "no-store");
  assert.deepEqual(r.json, { token: ephemeral });
  assert.equal((await c.read()).verified, true);
  assert.deepEqual(sent, [0, 1].map(() => ({
    url: "https://mp.speechmatics.com/v1/jwts?type=rt", method: "POST", redirect: "manual", authorized: true, body: '{"ttl":60}',
  })));
  assert.deepEqual((await c.req("PUT", path, { key: null }, c.mac)).json, empty);
  assert.deepEqual(await c.read(), empty);
  await c.req("PUT", path, { key: first }, c.mac);
  assert.deepEqual((await c.req("PUT", path, { key: null }, c.web)).json, empty);
  assert.deepEqual(await c.read(c.mac), empty);
  assert.equal(c.calls(), 2);
});

test("ユーザー間を分離し、管理者にも他人の設定を返さない。同期・設定・アカウント一覧に含めず、アカウント削除時に連動削除", async t => {
  const c = await fixture(t);
  await c.req("PUT", path, { key: first }, c.mac);
  assert.deepEqual(await c.read(c.token), empty);
  assert.deepEqual((await c.req("GET", path + "?userId=" + c.uid)).json, empty);
  await c.req("PUT", path, { key: second });
  const original = await c.read(c.mac);
  assert.equal((await c.req("PUT", path, { userId: c.uid, key: null })).status, 400);
  assert.deepEqual(await c.read(), original);
  for (const endpoint of ["/v1/me", "/v1/prefs", "/v1/config", "/v1/sync/pull?since=0", "/v1/users"]) {
    const r = await c.req("GET", endpoint, undefined, endpoint === "/v1/users" ? c.token : c.web);
    assert.equal(r.status, 200);
    assert.doesNotMatch(JSON.stringify(r.json), /mock-only|speechmatics/i);
  }
  const count = () => c.app.db.prepare("SELECT COUNT(*) AS n FROM speechmatics_keys").get()?.n;
  assert.equal(count(), 2);
  c.app.db.prepare("DELETE FROM users WHERE id = ?").run(c.uid);
  assert.equal(count(), 1);
  assert.equal((await c.req("GET", path, undefined, c.mac)).status, 401);
  assert.equal((await c.read(c.token)).configured, true);
  assert.equal(c.calls(), 0);
});

test("不正・失効・MCPトークンは禁止。ブラウザに一時キーを渡さず、入力は指定項目だけ", async t => {
  const c = await fixture(t);
  const mcp = issueToken(c.app.db, "mcp", "mcp", c.uid).token;
  const revoked = issueToken(c.app.db, "old", "device", c.uid);
  c.app.db.prepare("UPDATE tokens SET revoked_at = 'now' WHERE id = ?").run(revoked.id);
  await c.req("PUT", path, { key: first }, c.web);
  for (const [tok, expected] of [[null, 401], ["invalid", 401], [mcp, 403], [revoked.token, 401]] as const) {
    for (const [method, suffix, body] of [["GET", "", undefined], ["PUT", "", { key: null }], ["POST", "/test", {}], ["POST", "/token", {}]] as const) {
      const r = await c.req(method, path + suffix, body, tok);
      assert.equal(r.status, expected);
      assert.equal(r.res.headers.get("cache-control"), "no-store");
    }
  }
  assert.equal((await c.req("POST", path + "/token", {}, c.web)).status, 403);
  for (const body of [null, [], {}, { key: true }, { key: "" }, { key: " " }, { key: "あ" }, { key: "x y" }, { key: "A\nB" },
      { key: "x".repeat(2049) }, { key: null, onlyIfEmpty: true }, { key: first, onlyIfEmpty: 1 }, { key: first, uid: "bad" }]) {
    assert.equal((await c.req("PUT", path, body, c.mac)).status, 400);
  }
  assert.equal((await c.req("PUT", path, { key: "x".repeat(4096) }, c.web)).status, 413);
  assert.equal((await c.req("PUT", path, { key: "X".repeat(2048) }, c.mac)).status, 200);
  assert.equal((await c.req("POST", path + "/test", { key: first }, c.web)).status, 400);
  assert.equal((await c.req("POST", path + "/token", { ttl: 900 }, c.mac)).status, 400);
  assert.equal((await c.req("GET", path + "/token", undefined, c.mac)).status, 405);
  assert.equal(c.calls(), 0);
});

test("Mac専用キーの移行は空の場合だけ。競合しても1台だけ成功し、既存の設定と検証結果を維持", async t => {
  const c = await fixture(t, async () => success());
  const save = (key: string) => c.req("PUT", path, { key, onlyIfEmpty: true }, c.mac);
  const rs = await Promise.all([save(first), save(second)]);
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409]);
  await c.req("POST", path + "/test", {}, c.web);
  const state = await c.read();
  assert.equal(state.verified, true);
  assert.equal((await save(second)).status, 409);
  assert.deepEqual(await c.read(c.mac), state);
  await c.req("PUT", path, { key: null }, c.web);
  assert.equal((await save(first)).status, 200);
});

test("401/403だけを認証失敗にし、通信・混雑・形式不正・キーの反射は以前の判定を保つ。外部のメッセージや値を漏らさない", async t => {
  const results = [error(500), success(), error(429), error(400), new Error(first), Response.json({ key_value: first }),
    Response.json({ key_value: "bad token" }), error(401), error(502), success(), error(403), error(429)];
  const c = await fixture(t, async () => {
    const result = results.shift()!;
    if (result instanceof Error) throw result;
    return result;
  });
  await c.req("PUT", path, { key: first }, c.mac);
  for (const [ok, verified] of [[false, null], [true, true], [false, true], [false, true], [false, true]] as const) {
    const r = await c.req("POST", path + "/test", {}, c.web);
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, ok);
    assert.equal((await c.read(c.mac)).verified, verified);
    assert.doesNotMatch(JSON.stringify(r.json), /mock|upstream-error/);
  }
  for (const [expected, verified] of [[502, true], [502, true], [503, false], [502, false]] as const) {
    const r = await c.req("POST", path + "/token", {}, c.mac);
    assert.equal(r.status, expected);
    assert.equal(r.res.headers.get("cache-control"), "no-store");
    assert.equal((await c.read()).verified, verified);
    assert.doesNotMatch(JSON.stringify(r.json), /mock|upstream-error/);
  }
  assert.equal((await c.req("POST", path + "/test", {}, c.mac)).json.ok, true);
  const failed = await c.req("POST", path + "/test", {}, c.web);
  assert.equal(failed.json.ok, false);
  assert.match(failed.json.message, /認証に失敗/);
  assert.equal((await c.read()).verified, false);
  assert.equal((await c.req("POST", path + "/token", {}, c.mac)).status, 429);
  assert.equal(results.length, 0);
});

test("認証待ちにキー変更・削除・同じ値の再登録。以前の短期キーを返さず認証判定を書き戻さない", async t => {
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
  let i = 0;
  const c = await fixture(t, async () => gates[i++].promise);
  await c.req("PUT", path, { key: first }, c.web);
  for (const [index, newKey] of [second, null, second].entries()) {
    const pending = c.req("POST", path + (index === 1 ? "/test" : "/token"), {}, c.mac);
    await waitFor(() => i === index + 1);
    await c.req("PUT", path, { key: newKey }, c.web);
    gates[index].resolve(index === 1 ? error(401) : success());
    const r = await pending;
    assert.equal(r.status, 409);
    assert.doesNotMatch(JSON.stringify(r.json), /mock|upstream-error/);
    assert.equal((await c.read()).verified, null);
    if (index === 1) await c.req("PUT", path, { key: second }, c.web);
  }
});

test("同じキーの遅着判定は後発のテストを上書きせず、ログアウト後の短期キーは渡さない", async t => {
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<Response>());
  let i = 0;
  const c = await fixture(t, async () => gates[i++].promise);
  await c.req("PUT", path, { key: first }, c.web);
  const slow = c.req("POST", path + "/test", {}, c.web);
  await waitFor(() => i === 1);
  const fast = c.req("POST", path + "/test", {}, c.mac);
  await waitFor(() => i === 2);
  gates[1].resolve(success());
  assert.equal((await fast).json.ok, true);
  gates[0].resolve(error(401));
  assert.equal((await slow).status, 409);
  assert.equal((await c.read()).verified, true);
  const pending = c.req("POST", path + "/token", {}, c.mac);
  await waitFor(() => i === 3);
  c.app.db.prepare("UPDATE tokens SET revoked_at = 'now' WHERE kind = 'device' AND user_id = ?").run(c.uid);
  gates[2].resolve(success());
  const r = await pending;
  assert.equal(r.status, 401);
  assert.doesNotMatch(JSON.stringify(r.json), /mock/);
});

test("1分間の発行上限を同じ利用者のWeb・Macで共用する。別ユーザー・削除とは独立", async t => {
  const c = await fixture(t, async () => success());
  await c.req("PUT", path, { key: first }, c.mac);
  for (let i = 0; i < 20; i++) {
    assert.equal((await c.req("POST", path + (i % 2 ? "/test" : "/token"), {}, i % 2 ? c.web : c.mac)).status, 200);
  }
  assert.equal((await c.req("POST", path + "/token", {}, c.mac)).status, 429);
  assert.equal((await c.req("POST", path + "/test", {}, c.web)).status, 429);
  assert.equal(c.calls(), 20);
  await c.req("PUT", path, { key: second });
  assert.equal((await c.req("POST", path + "/token", {})).status, 200);
  assert.equal((await c.req("PUT", path, { key: null }, c.web)).status, 200);
  await c.req("PUT", path, { key: first }, c.mac);
  c.clock.t += 60_000;
  assert.equal((await c.req("POST", path + "/token", {}, c.mac)).status, 200);
});

test("マイクとブラウザ用の一時キーは同時に要求でき、別のキーを受け取る", async t => {
  const gate = Promise.withResolvers<void>();
  let issued = 0;
  const c = await fixture(t, async () => {
    const n = ++issued;
    await gate.promise;
    return Response.json({ key_value: ephemeral + n });
  });
  await c.req("PUT", path, { key: first }, c.mac);
  const streams = [c.req("POST", path + "/token", {}, c.mac), c.req("POST", path + "/token", {}, c.mac)];
  await waitFor(() => issued === 2);
  gate.resolve();
  assert.deepEqual((await Promise.all(streams)).map(r => r.json.token).sort(), [ephemeral + "1", ephemeral + "2"]);
  assert.equal((await c.read()).verified, true);
});
