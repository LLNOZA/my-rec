import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const { stageUpdates, verifyUpdateSignature } = await import(new URL("../scripts/stage-updates.mjs", import.meta.url).href);
const host = "https://example.invalid";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const keyId = randomBytes(8);
const key = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
const pubkey = Buffer.from(`untrusted comment: test\n${Buffer.concat([Buffer.from("Ed"), keyId, key]).toString("base64")}\n`).toString("base64");

function release(version: string, body = "signed archive") {
  const name = `myrec-${version}.app.tar.gz`;
  const archive = Buffer.from(body);
  const signed = sign(null, createHash("blake2b512").update(archive).digest(), privateKey);
  const packet = Buffer.concat([Buffer.from("ED"), keyId, signed]).toString("base64");
  const comment = `timestamp:1\tfile:${name}`;
  const proof = sign(null, Buffer.concat([signed, Buffer.from(comment)]), privateKey).toString("base64");
  const signature = Buffer.from(`untrusted comment: test\n${packet}\ntrusted comment: ${comment}\n${proof}\n`).toString("base64");
  const entry = { signature, url: `${host}/updates/${name}` };
  return { name, archive, entry, manifest: { version, platforms: { "darwin-aarch64": entry } } };
}

function setup(t: TestContext, local?: ReturnType<typeof release>) {
  const root = mkdtempSync(join(tmpdir(), "myrec-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "server/updates");
  const target = join(root, "server/public/updates");
  mkdirSync(join(root, "app/src-tauri"), { recursive: true });
  writeFileSync(join(root, "app/src-tauri/tauri.conf.json"), JSON.stringify({ plugins: { updater: { pubkey } } }));
  writeFileSync(join(root, ".env.local"), `MYREC_SERVER_URL="${host}/"\n`);
  if (local) {
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "latest.json"), JSON.stringify(local.manifest));
    writeFileSync(join(source, local.name), local.archive);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "previous"), "keep on failure");
  }
  const stage = (response: Response) => stageUpdates(root, (url: string, opts: RequestInit) => {
    assert.equal(new URL(url).origin, host);
    assert.equal(new URL(url).pathname, "/updates/latest.json");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.cache, "no-store");
    return response;
  });
  const preserved = () => assert.equal(readFileSync(join(target, "previous"), "utf8"), "keep on failure");
  return { root, source, target, stage, preserved };
}

test("初回構築と Mac 更新未配布のセルフホスト", async t => {
  const { root, stage } = setup(t);
  await stage(new Response(null, { status: 404 }));
  rmSync(join(root, ".env.local"));
  const saved = process.env.MYREC_SERVER_URL;
  delete process.env.MYREC_SERVER_URL;
  try {
    await stageUpdates(root, () => assert.fail("初回は通信しない"));
  } finally {
    if (saved !== undefined) process.env.MYREC_SERVER_URL = saved;
  }
});

test("本番より新しい版を数値で判定し、同一版の再配布では同じ署名だけを受け入れる", async t => {
  const local = release("0.1.100");
  const { source, target, stage } = setup(t, local);
  writeFileSync(join(source, "extra"), "private");
  await stage(new Response(null, { status: 404 }));
  await stage(Response.json(release("0.1.99").manifest));
  await stage(Response.json(local.manifest));
  assert.deepEqual(readdirSync(target).sort(), ["latest.json", local.name]);
  assert.deepEqual(JSON.parse(readFileSync(join(target, "latest.json"), "utf8")), local.manifest);
  assert.deepEqual(readFileSync(join(target, local.name)), local.archive);
});

test("本番の方が新しい、同じ版で署名が異なる、対象が消える場合は差し替えない", async t => {
  const { stage, preserved } = setup(t, release("0.1.9"));
  for (const version of ["0.1.10", "0.2.0", "1.0.0"]) {
    await assert.rejects(stage(Response.json(release(version).manifest)), /古い/);
  }
  await assert.rejects(stage(Response.json(release("0.1.9", "other").manifest)), /別の署名/);
  const old = release("0.1.8");
  await assert.rejects(stage(Response.json({ ...old.manifest, platforms: { "darwin-x86_64": old.entry } })), /更新対象/);
  preserved();
});

test("本番の応答が確認できないときも古い更新を消さない", async t => {
  const { root, stage, preserved } = setup(t, release("0.2.0"));
  for (const res of [new Response(null, { status: 503 }), new Response("HTML"), Response.json(null),
    Response.json(release("1.0").manifest), Response.json({ version: "0.1.0", platforms: {} })]) {
    await assert.rejects(stage(res));
  }
  await assert.rejects(stageUpdates(root, () => { throw new Error("offline"); }), /offline/);
  preserved();
});

test("手元に更新や実体がない、実体が壊れている場合は失敗", async t => {
  const live = release("0.1.0");
  const empty = setup(t);
  await assert.rejects(empty.stage(Response.json(live.manifest)), /ありません/);
  const { stage, source, preserved } = setup(t, live);
  writeFileSync(join(source, live.name), "broken");
  await assert.rejects(stage(Response.json(live.manifest)), /署名が一致しません/);
  rmSync(join(source, live.name));
  await assert.rejects(stage(Response.json(live.manifest)), /更新ファイルがありません/);
  writeFileSync(join(source, live.name), live.archive);
  rmSync(join(source, "latest.json"));
  await assert.rejects(stage(Response.json(live.manifest)), /latest.json がありません/);
  preserved();
});

test("配布先、ファイル名、署名が不正な場合は初回も中止", async t => {
  const local = release("0.1.0");
  const { stage, source, preserved } = setup(t, local);
  for (const changes of [{ url: "https://other.invalid/updates/" + local.name },
    { url: `${host}/updates/../unexpected` }, { signature: "" }, { signature: release("0.0.1").entry.signature }]) {
    const platforms = { "darwin-aarch64": { ...local.entry, ...changes } };
    writeFileSync(join(source, "latest.json"), JSON.stringify({ ...local.manifest, platforms }));
    await assert.rejects(stage(new Response(null, { status: 404 })));
  }
  preserved();
});

test("Tauri の署名でアーカイブと trusted comment の両方を検証する", () => {
  const { archive, entry } = release("0.1.0");
  verifyUpdateSignature(pubkey, entry.signature, archive);
  const altered = Buffer.from(entry.signature, "base64").toString().replace("0.1.0", "0.1.1");
  assert.throws(() => verifyUpdateSignature(pubkey, Buffer.from(altered).toString("base64"), archive), /付加情報/);
  assert.throws(() => verifyUpdateSignature(pubkey, entry.signature, Buffer.from("damaged")), /更新ファイル/);
});

const { plan, verifyLive } = await import(new URL("../../app/scripts/release-check.mjs", import.meta.url).href);

test("配信計画は新しい版だけを公開し、同一版では検証だけを行う", () => {
  assert.equal(plan(null, "0.1.1"), "deploy");
  assert.equal(plan("0.1.9", "0.1.10"), "deploy");
  assert.equal(plan("0.1.72", "0.1.72"), "verify");
  assert.throws(() => plan("0.2.1", "0.1.72"));
  assert.throws(() => plan("", "0.1.72"));
});

test("配信後は版・本体・署名の一致が必要", async () => {
  const r = release("0.1.72");
  const get = async (url: string) => url.includes("latest.json") ? Response.json(r.manifest) : new Response(r.archive);
  const verify = (version: string, archive: Buffer) => verifyLive(host + "/updates", version, archive, pubkey, get);
  await verify("0.1.72", r.archive);
  await assert.rejects(verify("0.1.71", r.archive));
  await assert.rejects(verify("0.1.72", Buffer.from("other")));
  r.entry.signature = release("0.1.72", "other").entry.signature;
  await assert.rejects(verify("0.1.72", r.archive));
});
