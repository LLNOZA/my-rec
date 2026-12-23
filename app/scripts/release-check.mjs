// アプリが参照する本番 URL で確認する。社内 URL や署名の内容をログに含めない。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyUpdateSignature } from '../../server/scripts/stage-updates.mjs';

const root = resolve(import.meta.dirname, '../..');
function check(condition, message) {
  if (!condition) throw new Error(message);
}

function tuple(version) {
  check(typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    && version.split('.').map(Number).every(Number.isSafeInteger), '版番号が不正です');
  return version.split('.').map(Number);
}

export function plan(current, requested) {
  const target = tuple(requested);
  if (current === null) return 'deploy';
  const live = tuple(current);
  for (let i = 0; i < 3; i++) {
    check(live[i] <= target[i], '配信済みの版より古いリリースは拒否します');
    if (live[i] < target[i]) return 'deploy';
  }
  return 'verify';
}

function get(url, redirect = 'error') {
  return fetch(url, { redirect, cache: 'no-store', signal: AbortSignal.timeout(45_000) });
}

export async function verifyLive(base, requested, file, pubkey, request = get) {
  const res = await request(base + '/latest.json?t=' + Date.now());
  check(res.status === 200, '最新の更新情報が取得できません');
  const manifest = await res.json();
  check(manifest.version === requested, 'アプリ内更新が指定の版になっていません');
  const entry = manifest.platforms?.['darwin-aarch64'];
  const url = base + '/myrec-' + requested + '.app.tar.gz';
  check(entry?.url === url, '配布ファイルの URL が一致しません');
  const response = await request(url);
  check(response.status === 200, '配布ファイルが取得できません');
  const bytes = Buffer.from(await response.arrayBuffer());
  check(bytes.equals(file), '配布ファイルが手元と一致しません');
  verifyUpdateSignature(pubkey, entry.signature, bytes);
  return manifest;
}

export async function verifyGitHub(repo, version, sha, dist) {
  check(/^[\w.-]+\/[\w.-]+$/.test(repo), 'GitHub リポジトリが不正です');
  const api = path => JSON.parse(execFileSync('gh', ['api', 'repos/' + repo + '/' + path]));
  const release = api('releases/latest');
  const tag = 'v' + version;
  check(!release.draft && !release.prerelease && release.tag_name === tag, 'GitHub の最新版が一致しません');
  check(api('commits/' + tag).sha === sha, 'GitHub タグのコミットが一致しません');
  for (const ext of ['dmg', 'pkg']) {
    const name = 'myrec-' + version + '.' + ext;
    const url = 'https://github.com/' + repo + '/releases/download/' + tag + '/' + name;
    check(release.assets.some(a => a.browser_download_url === url && a.state === 'uploaded'), 'GitHub の添付が見つかりません');
    const response = await get(url, 'follow');
    check(response.status === 200 && Buffer.from(await response.arrayBuffer()).equals(readFileSync(resolve(dist, name))),
      'GitHub の ' + ext + ' が手元と一致しません');
  }
}

async function main([action, version, archive, repo, sha, dist]) {
  tuple(version);
  const env = parseEnv(readFileSync(resolve(root, '.env.local'), 'utf8'));
  const host = new URL(env.MYREC_SERVER_URL);
  check(host.protocol === 'https:' && !host.username && !host.password && !host.search && !host.hash, '配信先が不正です');
  const base = host.href.replace(/\/+$/, '') + '/updates';
  if (action === 'plan') {
    const res = await get(base + '/latest.json?t=' + Date.now());
    check(res.status === 404 || res.status === 200, '現在の配信先を確認できません');
    const current = res.status === 404 ? null : (await res.json()).version;
    if (res.status === 200) tuple(current);
    console.log(plan(current, version));
    return;
  }
  check(['update', 'github', 'all'].includes(action), '確認方法が不正です');
  const key = JSON.parse(readFileSync(resolve(root, 'app/src-tauri/tauri.conf.json'))).plugins.updater.pubkey;
  for (const wait of [0, 2, 5, 10, 15]) {
    await delay(wait * 1000);
    try {
      if (action !== 'github') await verifyLive(base, version, readFileSync(archive), key);
      if (action !== 'update') await verifyGitHub(repo, version, sha, dist);
      console.log('配信先を検証しました', action, version);
      return;
    } catch (err) {
      if (wait === 15) throw err;
    }
  }
}
if (import.meta.main) {
  main(process.argv.slice(2)).catch(err => {
    console.error('配布確認未完了。', err.constructor === Error && !err.code ? err.message : '通信・設定・ファイルを確認してください');
    process.exitCode = 1;
  });
}
