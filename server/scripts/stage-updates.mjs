// Wrangler の [build]。ブラウザ版だけを出すときも Mac の更新を巻き戻さない。
import { createHash, createPublicKey, verify } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseEnv } from "node:util";

class UpdateError extends Error {}

function check(ok, reason) {
  if (!ok) throw new UpdateError(reason);
}

function decode(value) {
  check(typeof value === "string" && value.length > 0, "更新用の鍵または署名がありません");
  const bytes = Buffer.from(value, "base64");
  check(bytes.toString("base64") === value, "更新用の鍵または署名の形式が不正です");
  return bytes;
}

// Tauri signer の Minisign 形式。ED は BLAKE2b-512 を取ってから Ed25519 で署名する。
// 本番のメタデータだけを調べる際も、署名と trusted comment の組み合わせを検証する。
function readSignature(publicKeyB64, signatureB64) {
  const key = decode(decode(publicKeyB64).toString().split(/\r?\n/)[1]);
  const lines = decode(signatureB64).toString().trimEnd().split(/\r?\n/);
  const packet = decode(lines[1]);
  const prefix = "trusted comment: ";
  check(key.length === 42 && key.toString("latin1", 0, 2) === "Ed" &&
    packet.length === 74 && packet.toString("latin1", 0, 2) === "ED" &&
    key.subarray(2, 10).equals(packet.subarray(2, 10)) &&
    lines.length === 4 && lines[0].startsWith("untrusted comment: ") && lines[2].startsWith(prefix),
    "更新用の公開鍵と署名が一致しません");
  const publicKey = createPublicKey({
    format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: key.subarray(10).toString("base64url") },
  });
  const signature = packet.subarray(10);
  const comment = lines[2].slice(prefix.length);
  check(verify(null, Buffer.concat([signature, Buffer.from(comment)]), publicKey, decode(lines[3])),
    "更新用の署名の付加情報が不正です");
  return { publicKey, signature, comment };
}

export function verifyUpdateSignature(publicKeyB64, signatureB64, bytes) {
  const { publicKey, signature } = readSignature(publicKeyB64, signatureB64);
  check(bytes.length && verify(null, createHash("blake2b512").update(bytes).digest(), publicKey, signature),
    "更新ファイルと署名が一致しません");
}

function validateManifest(manifest, base, pubkey) {
  const { version, platforms } = manifest ?? {};
  check(typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
    version.split(".").map(Number).every(Number.isSafeInteger), "latest.json の版が不正です");
  const name = `myrec-${version}.app.tar.gz`;
  check(platforms && typeof platforms === "object" && Object.keys(platforms).length, "更新対象がありません");
  for (const [arch, entry] of Object.entries(platforms)) {
    check(["darwin-aarch64", "darwin-x86_64"].includes(arch) && entry?.url === `${base}/${name}`,
      "latest.json の更新対象または配布先が不正です");
    const { comment } = readSignature(pubkey, entry.signature);
    check(comment.endsWith(`file:${name}`), "更新用の署名にあるファイル名が版と一致しません");
  }
  return name;
}

function compareVersions(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

async function getLive(base, request) {
  const response = await request(`${base}/latest.json?t=${Date.now()}`, {
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  // まだ一度も Mac 版を配っていない Worker。通信失敗や不正な応答は初回扱いしない。
  if (response.status === 404) return;
  check(response.status === 200, `配布中の版を確認できません（HTTP ${response.status}）`);
  return response.json();
}

function exists(path) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function install(publicDir, name, archive, manifest) {
  mkdirSync(publicDir, { recursive: true });
  const target = join(publicDir, "updates");
  const temp = mkdtempSync(join(publicDir, ".updates-"));
  const previous = join(temp, "previous");
  const next = join(temp, "next");
  let installed = false;
  try {
    mkdirSync(next);
    writeFileSync(join(next, name), archive);
    writeFileSync(join(next, "latest.json"), manifest);
    if (exists(target)) renameSync(target, previous);
    try {
      renameSync(next, target);
      installed = true;
    } catch (err) {
      if (exists(previous)) renameSync(previous, target);
      throw err;
    }
  } finally {
    // 退避したものを戻せなかった場合だけは、復旧できるように残す。
    if (installed || !exists(previous)) rmSync(temp, { recursive: true });
  }
}

export async function stageUpdates(root, request = fetch) {
  const source = join(root, "server/updates");
  const publicDir = join(root, "server/public");
  const envPath = join(root, ".env.local");
  const env = exists(envPath) ? parseEnv(readFileSync(envPath, "utf8")) : {};
  const host = (env.MYREC_SERVER_URL || process.env.MYREC_SERVER_URL || "").replace(/\/+$/, "");
  const hasFiles = exists(source) && readdirSync(source).some(name => !name.startsWith("."));
  const base = `${host}/updates`;
  let live;
  if (host) {
    const url = new URL(host);
    check(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash,
      "MYREC_SERVER_URL が不正です");
    live = await getLive(base, request);
  }
  if (!hasFiles) {
    check(live === undefined && !exists(join(publicDir, "updates/latest.json")),
      "配布中の更新が server/updates にありません。最新の署名済みファイルを復元してください");
    // 初回構築や Mac の自動更新を使わないセルフホスト。
    mkdirSync(publicDir, { recursive: true });
    return;
  }
  check(host, "更新の配布先を確認できません。.env.local に MYREC_SERVER_URL を設定してください");
  const pubkey = JSON.parse(readFileSync(join(root, "app/src-tauri/tauri.conf.json"), "utf8")).plugins.updater.pubkey;
  check(exists(join(source, "latest.json")), "server/updates に latest.json がありません");
  const raw = readFileSync(join(source, "latest.json"));
  const local = JSON.parse(raw.toString());
  const name = validateManifest(local, base, pubkey);
  if (live !== undefined) {
    validateManifest(live, base, pubkey);
    const order = compareVersions(local.version, live.version);
    check(order >= 0, `手元の更新 ${local.version} は配布中の ${live.version} より古いため中止します`);
    for (const [arch, entry] of Object.entries(live.platforms)) {
      check(local.platforms[arch], "配布中の更新対象が手元にありません");
      check(order > 0 || local.platforms[arch].signature === entry.signature, "同じ版に別の署名が使われています");
    }
  }
  check(exists(join(source, name)), "server/updates に更新ファイルがありません");
  const archive = readFileSync(join(source, name));
  for (const entry of Object.values(local.platforms)) verifyUpdateSignature(pubkey, entry.signature, archive);
  install(publicDir, name, archive, raw);
  return local.version;
}

if (import.meta.main) {
  try {
    const version = await stageUpdates(resolve(import.meta.dirname, "../.."));
    console.log(version ? `Mac 更新 ${version} を確認しました` : "Mac 更新は未配布です");
  } catch (err) {
    // ネットワークやファイル操作の例外には個別の URL・パスが含まれ得る。
    console.error("Mac 更新の確認に失敗しました。", err instanceof UpdateError
      ? err.message : "配布先への接続、latest.json、更新ファイルを確認してください");
    process.exitCode = 1;
  }
}
