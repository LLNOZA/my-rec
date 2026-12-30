import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
const source = readFileSync(new URL("../src/speechmaticsKey.ts", import.meta.url), "utf8");
const exports = {};
runInNewContext(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
}).outputText, { exports });
const { canImportKey, keyLocation, keyRevision, verificationLabel } = exports;
const empty = { scope: "account", configured: false, updatedAt: null, verified: null, hasLocal: true, syncError: null };

test("本人のアカウントが未登録で、Mac 専用キーがある場合にだけコピーを出す", () => {
  assert.equal(canImportKey(empty), true);
  for (const patch of [{ scope: "local" }, { hasLocal: false }, { configured: true }, { syncError: "offline" }]) {
    assert.equal(canImportKey({ ...empty, ...patch }), false);
  }
  assert.match(keyLocation(empty), /同じ myrec アカウント/);
  assert.match(keyLocation({ scope: "local" }), /キーチェーンだけ/);
});

test("他端末での登録・変更・削除と、認証テストだけの変化を区別する", () => {
  const configured = { ...empty, configured: true, updatedAt: "1" };
  assert.notEqual(keyRevision(empty), keyRevision(configured));
  assert.notEqual(keyRevision(configured), keyRevision({ ...configured, updatedAt: "2" }));
  assert.notEqual(keyRevision(configured), keyRevision({ ...configured, scope: "local" }));
  assert.equal(keyRevision(configured), keyRevision({ ...configured, verified: true }));
  assert.equal(new Set([null, true, false].map(verificationLabel)).size, 3);
  assert.equal(verificationLabel(null), "認証未確認");
});
