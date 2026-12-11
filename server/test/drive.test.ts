import assert from "node:assert/strict";
import { test } from "node:test";
import { chunksOf, folderIdOf, UPLOAD_CHUNK } from "../src/drive.ts";
import { setup } from "./helpers.ts";

const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString("base64url")}.y`;
const DRIVE = "https://www.googleapis.com/auth/drive";
const F1 = "folder1aaaaaaaaaaaa";

const doc = (id: string, title: string, startedAt: string, deleted = false) => ({
  id, baseSeq: 0, deleted,
  data: deleted ? null : { v: 1, meeting: { id, title, startedAt, endedAt: null, status: "ended" }, utterances: [] },
});

/** Google ドライブの偽物：フォルダ・再開できるアップロード・Range つきの取り出し・ゴミ箱 */
function fakeDrive() {
  const files = new Map<string, { id: string; name: string; mimeType: string; parents: string[]; trashed: boolean; bytes?: Uint8Array; appProperties?: Record<string, string> }>();
  files.set(F1, { id: F1, name: "録画", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false });
  files.set("ro-folder-aaaaaaaa", { id: "ro-folder-aaaaaaaa", name: "見るだけ", mimeType: "application/vnd.google-apps.folder", parents: ["root"], trashed: false });
  const sessions = new Map<string, { name: string; parents: string[]; appProperties?: Record<string, string>; got?: Uint8Array }>();
  const parts: number[] = [];
  let n = 0;
  let failName: string | null = null;
  const calls: string[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url.pathname}`);
    const j = (o: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", ...headers } });
    if (url.href.startsWith("https://oauth2.googleapis.com/token")) {
      const body = Object.fromEntries(init!.body as URLSearchParams);
      if (body.grant_type === "authorization_code") return j({ access_token: "at1", refresh_token: "rt1", expires_in: 3600, scope: body.code === "nodrive" ? "openid email https://www.googleapis.com/auth/calendar" : `openid email https://www.googleapis.com/auth/calendar ${DRIVE}`, id_token: idToken("me@a.example") });
      return j({ access_token: "at2", expires_in: 3600 });
    }
    if (url.href.startsWith("https://oauth2.googleapis.com/revoke")) return new Response("", { status: 200 });
    const p = url.pathname;
    if (p === "/drive/v3/drives") return j({ drives: [{ id: "shared1", name: "共有ドライブ A" }] });
    if (p === "/drive/v3/files" && method === "GET") {
      const parent = /'([^']+)' in parents/.exec(url.searchParams.get("q") ?? "")![1];
      return j({ files: [...files.values()].filter((x) => x.parents.includes(parent) && x.mimeType.endsWith("folder") && !x.trashed).map(({ id, name }) => ({ id, name })) });
    }
    if (p === "/drive/v3/files" && method === "POST") {
      const b = JSON.parse(String(init!.body));
      const id = `fold${++n}xxxxxxxxxx`;
      files.set(id, { id, name: b.name, mimeType: b.mimeType, parents: b.parents, trashed: false, appProperties: b.appProperties });
      return j({ id });
    }
    if (p === "/upload/drive/v3/files" && method === "POST") {
      const b = JSON.parse(String(init!.body));
      const sid = `s${++n}`;
      sessions.set(sid, b);
      return j({}, 200, { Location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${sid}` });
    }
    if (p === "/upload/drive/v3/files" && method === "PUT") {
      const s = sessions.get(url.searchParams.get("upload_id")!)!;
      const part = new Uint8Array(await new Response(init!.body as BodyInit).arrayBuffer());
      if (s.name === failName) return j({ error: { message: "backend error" } }, 500);
      // 本物と同じく、大きすぎる 1 回分は断る。Content-Range で分けて受け、途中は 308 を返す
      if (part.length > UPLOAD_CHUNK) return new Response("Request Entity Too Large", { status: 413 });
      const cr = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+)$/.exec(new Headers(init?.headers).get("content-range") ?? "")!;
      const total = Number(cr[3]);
      const have = s.got ?? new Uint8Array(0);
      if (cr[1] !== undefined && Number(cr[1]) !== have.length) return j({ error: { message: "bad offset" } }, 400);
      const bytes = new Uint8Array(have.length + part.length);
      bytes.set(have);
      bytes.set(part, have.length);
      s.got = bytes;
      parts.push(part.length);
      if (bytes.length < total) return new Response("", { status: 308, headers: { Range: `bytes=0-${bytes.length - 1}` } });
      const id = `file${++n}xxxxxxxxxx`;
      files.set(id, { id, name: s.name, mimeType: "x", parents: s.parents, trashed: false, bytes, appProperties: s.appProperties });
      return j({ id, size: String(bytes.length) });
    }
    const m = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if (m) {
      const x = files.get(decodeURIComponent(m[1]));
      if (!x) return j({ error: { message: "File not found" } }, 404);
      if (method === "PATCH") {
        Object.assign(x, JSON.parse(String(init!.body)));
        return j({ id: x.id });
      }
      if (url.searchParams.get("alt") === "media") {
        const range = new Headers(init?.headers).get("range");
        if (range) {
          const [a, b] = range.replace("bytes=", "").split("-").map(Number);
          return new Response(x.bytes!.slice(a, b + 1), { status: 206 });
        }
        return new Response(x.bytes! as BodyInit, { status: 200 });
      }
      return j({ id: x.id, name: x.name, mimeType: x.mimeType, trashed: x.trashed, capabilities: { canAddChildren: x.id !== "ro-folder-aaaaaaaa" } });
    }
    return j({ error: { message: "unknown " + p } }, 404);
  };
  return { f, files, calls, parts, failOn: (name: string | null) => (failName = name) };
}

async function connectDrive(c: Awaited<ReturnType<typeof setup>>, code = "d1") {
  const r = await c.req("POST", "/v1/storage/connect", {});
  const u = new URL(r.json.url);
  assert.match(u.searchParams.get("scope")!, /auth\/drive/);
  const state = u.searchParams.get("state")!;
  await fetch(`${c.base}/v1/google/callback?code=${code}&state=${state}`);
  return fetch(`${c.base}/v1/google/confirm`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ state, code, action: "connect" }).toString() });
}

const put = (c: Awaited<ReturnType<typeof setup>>, key: string, bytes: Uint8Array) =>
  fetch(`${c.base}/v1/files/${key}`, { method: "PUT", headers: { Authorization: `Bearer ${c.token}`, "Content-Length": String(bytes.length) }, body: bytes as BodyInit });
const get = async (c: Awaited<ReturnType<typeof setup>>, key: string, range?: string) => {
  const r = await fetch(`${c.base}/v1/files/${key}`, { headers: { Authorization: `Bearer ${c.token}`, ...(range ? { Range: range } : {}) } });
  return { status: r.status, bytes: new Uint8Array(await r.arrayBuffer()) };
};
const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * seed) % 251);

test("17.70 フォルダの URL から ID を取り出す", () => {
  assert.equal(folderIdOf("https://drive.google.com/drive/folders/1AbC_def-GHIjkl?usp=sharing"), "1AbC_def-GHIjkl");
  assert.equal(folderIdOf("https://drive.google.com/drive/u/1/folders/1AbC_def-GHIjkl"), "1AbC_def-GHIjkl");
  assert.equal(folderIdOf("https://drive.google.com/open?id=1AbC_def-GHIjkl"), "1AbC_def-GHIjkl");
  assert.equal(folderIdOf("1AbC_def-GHIjkl"), "1AbC_def-GHIjkl");
  assert.equal(folderIdOf("https://example.com/x"), null);
});

test("17.70 録画の保存先を Drive のフォルダにする：選ぶ・過去の分を移す・新しいファイルは直接・読む（Range）・消す・やめる", async () => {
  const g = fakeDrive();
  const c = await setup({ env: { RECALL_MODE: "mock" }, googleFetch: g.f });
  try {
    await c.req("PUT", "/v1/config", { googleClientId: "123-abc.apps.googleusercontent.com", googleClientSecret: "GOCSPX-abcdefghijklmnop" });
    const pushed = await c.req("POST", "/v1/sync/push", { docs: [doc("m1", "週次 定例", "2026-12-01T01:00:00Z"), doc("m2", "キックオフ", "2026-12-02T01:00:00Z")] });
    const seqOf = (id: string) => pushed.json.results.find((r: any) => r.id === id).seq;
    // 選ぶ前：元の置き場に入る
    const a = bytes(5000), b = bytes(3000, 7);
    assert.equal((await put(c, "meetings/m1/rec-a.m4a", a)).status, 200);
    assert.equal((await put(c, "meetings/m2/bot-x.mp4", b)).status, 200);
    let st = await c.req("GET", "/v1/storage");
    assert.equal(st.json.drive, null);
    assert.deepEqual(st.json.left, { files: 2, bytes: 8000 });
    assert.deepEqual(st.json.accounts, []);

    // カレンダーだけ許した Google アカウントは、保存先には使えない
    await connectDrive(c, "nodrive");
    assert.deepEqual((await c.req("GET", "/v1/storage")).json.accounts, []);
    // ドライブを許してつなぐ
    const cf = await connectDrive(c);
    assert.match(await cf.text(), /つなぎました/);
    st = await c.req("GET", "/v1/storage");
    assert.equal(st.json.accounts.length, 1);
    const acc = st.json.accounts[0].id;

    // フォルダを選ぶ画面
    const top = await c.req("GET", `/v1/storage/folders?account=${acc}`);
    assert.deepEqual(top.json.folders.map((x: any) => x.name), ["マイドライブ", "共有ドライブ A"]);
    const inRoot = await c.req("GET", `/v1/storage/folders?account=${acc}&parent=root`);
    assert.deepEqual(inRoot.json.folders.map((x: any) => x.name).sort(), ["見るだけ", "録画"]);
    // 書けないフォルダ・フォルダでない URL は断る
    assert.equal((await c.req("PUT", "/v1/storage/drive", { accountId: acc, folder: "https://drive.google.com/drive/folders/ro-folder-aaaaaaaa" })).json.error, "drive_readonly");
    assert.equal((await c.req("PUT", "/v1/storage/drive", { accountId: acc, folder: "https://example.com" })).status, 400);

    // 選ぶ → 過去の分を移し始める
    st = await c.req("PUT", "/v1/storage/drive", { accountId: acc, folder: `https://drive.google.com/drive/folders/${F1}?usp=sharing` });
    assert.equal(st.status, 200);
    assert.equal(st.json.drive.folderName, "録画");
    assert.equal(st.json.drive.moving, true);
    // 失敗するファイルがあっても、ほかは進める
    g.failOn("bot-x.mp4");
    assert.equal(await c.app.moveStep(), true);
    assert.equal(await c.app.moveStep(), true);
    assert.equal(await c.app.moveStep(), false);
    st = await c.req("GET", "/v1/storage");
    assert.deepEqual(st.json.left, { files: 1, bytes: 3000 });
    assert.equal(st.json.failed.length, 1);
    assert.match(st.json.drive.lastError, /backend error/);
    assert.equal(st.json.drive.moving, false);
    // やり直す
    g.failOn(null);
    await c.req("POST", "/v1/storage/move", { on: true });
    while (await c.app.moveStep());
    st = await c.req("GET", "/v1/storage");
    assert.deepEqual(st.json.left, { files: 0, bytes: 0 });
    assert.deepEqual(st.json.inDrive, { files: 2, bytes: 8000 });
    assert.equal(st.json.drive.movedFiles, 2);

    // Drive の中：会議ごとのフォルダ（日本時間と会議名）にファイル
    const folders = [...g.files.values()].filter((x) => x.parents.includes(F1)).map((x) => x.name).sort();
    assert.deepEqual(folders, ["2026-12-01 10:00 週次 定例", "2026-12-02 10:00 キックオフ"]);
    // 元の置き場からは消え、読むと Drive から同じ中身
    assert.deepEqual((await get(c, "meetings/m1/rec-a.m4a")).bytes, a);
    const part = await get(c, "meetings/m2/bot-x.mp4", "bytes=100-199");
    assert.equal(part.status, 206);
    assert.deepEqual(part.bytes, b.slice(100, 200));

    // 新しいファイルは、直接 Drive に（会議のフォルダは作り直さない）
    const nb = bytes(1234, 3);
    assert.equal((await put(c, "meetings/m1/rec-b.m4a", nb)).status, 200);
    assert.deepEqual((await get(c, "meetings/m1/rec-b.m4a")).bytes, nb);
    assert.equal([...g.files.values()].filter((x) => x.parents.includes(F1)).length, 2);
    assert.deepEqual((await c.req("GET", "/v1/storage")).json.left, { files: 0, bytes: 0 });
    // 同じ名前で入れ直すと、前のは Drive のゴミ箱へ
    await put(c, "meetings/m1/rec-b.m4a", bytes(10));
    assert.equal([...g.files.values()].filter((x) => x.name === "rec-b.m4a" && x.trashed).length, 1);

    // 保存先に使っているアカウントは外せない
    assert.equal((await c.req("DELETE", `/v1/google/accounts/${acc}`)).status, 409);

    // 会議を消すと、Drive のファイルと会議のフォルダもゴミ箱へ
    const del = await c.req("POST", "/v1/sync/push", { docs: [{ id: "m2", baseSeq: seqOf("m2"), deleted: true }] });
    assert.equal(del.json.results[0].ok, true);
    assert.ok([...g.files.values()].filter((x) => x.name === "bot-x.mp4").every((x) => x.trashed));
    assert.ok([...g.files.values()].find((x) => x.name.endsWith("キックオフ"))!.trashed);
    assert.equal((await get(c, "meetings/m2/bot-x.mp4")).status, 404);

    // ほかの人は読めない
    const other = c.otherUserToken();
    assert.equal((await fetch(`${c.base}/v1/files/meetings/m1/rec-a.m4a`, { headers: { Authorization: `Bearer ${other}` } })).status, 404);
    assert.equal((await c.req("GET", "/v1/storage", undefined, other)).json.inDrive.files, 0);

    // やめる：これからは元の置き場。Drive にあるものはそのまま読める
    await c.req("DELETE", "/v1/storage/drive");
    const nc = bytes(77, 5);
    await put(c, "meetings/m1/rec-c.m4a", nc);
    st = await c.req("GET", "/v1/storage");
    assert.equal(st.json.drive, null);
    assert.deepEqual(st.json.left, { files: 1, bytes: 77 });
    assert.deepEqual((await get(c, "meetings/m1/rec-a.m4a")).bytes, a);
    assert.deepEqual((await get(c, "meetings/m1/rec-c.m4a")).bytes, nc);
  } finally {
    await c.close();
  }
});

test("17.70 流れを決まった大きさに区切る", async () => {
  const stream = (sizes: number[]) => new ReadableStream<Uint8Array>({ start(ctl) { let k = 0; for (const n of sizes) ctl.enqueue(bytes(n, ++k)); ctl.close(); } });
  const lens = async (it: AsyncGenerator<Uint8Array>) => { const out: number[] = []; for await (const p of it) out.push(p.length); return out; };
  assert.deepEqual(await lens(chunksOf(stream([3, 5, 1, 7]), 4)), [4, 4, 4, 4]);
  assert.deepEqual(await lens(chunksOf(stream([10]), 4)), [4, 4, 2]);
  assert.deepEqual(await lens(chunksOf(bytes(9), 4)), [4, 4, 1]);
  // 中身が崩れない
  const all: number[] = [];
  for await (const p of chunksOf(stream([3, 5, 1]), 4)) all.push(...p);
  assert.deepEqual(all, [...bytes(3, 1), ...bytes(5, 2), ...bytes(1, 3)]);
});

test("17.70 大きな録画は分けて Drive に送る（1 回で送ると 413 で断られる）", async () => {
  const g = fakeDrive();
  const c = await setup({ env: { RECALL_MODE: "mock" }, googleFetch: g.f });
  try {
    await c.req("PUT", "/v1/config", { googleClientId: "123-abc.apps.googleusercontent.com", googleClientSecret: "GOCSPX-abcdefghijklmnop" });
    await c.req("POST", "/v1/sync/push", { docs: [doc("m1", "長い会議", "2026-12-01T01:00:00Z")] });
    const big = bytes(UPLOAD_CHUNK * 2 + 12345, 13);
    assert.equal((await put(c, "meetings/m1/bot-big.mp4", big)).status, 200);
    await connectDrive(c);
    const acc = (await c.req("GET", "/v1/storage")).json.accounts[0].id;
    await c.req("PUT", "/v1/storage/drive", { accountId: acc, folder: F1 });
    while (await c.app.moveStep());
    const st = await c.req("GET", "/v1/storage");
    assert.deepEqual(st.json.failed, []);
    assert.deepEqual(st.json.left, { files: 0, bytes: 0 });
    assert.deepEqual(st.json.inDrive, { files: 1, bytes: big.length });
    assert.deepEqual(g.parts, [UPLOAD_CHUNK, UPLOAD_CHUNK, 12345]);
    assert.deepEqual((await get(c, "meetings/m1/bot-big.mp4")).bytes, big);
  } finally {
    await c.close();
  }
});

test("17.70 前の作りで 413 になったファイルは、起動したらすぐ移し直す", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { DRIVE_SCHEMA } = await import("../src/drive.ts");
  const db = new DatabaseSync(":memory:");
  db.exec(DRIVE_SCHEMA);
  db.prepare("INSERT INTO drive_storage (user_id, account_id, folder_id, folder_name, moving, last_error, created_at, updated_at) VALUES ('u1', 'a', 'f', '録画', 0, 'Google ドライブにつながりませんでした：413', 'x', 'x'), ('u2', 'a', 'f', '録画', 0, 'x', 'x', 'x')").run();
  db.prepare("INSERT INTO drive_move_errors (key, user_id, message, at) VALUES ('meetings/m1/a.mp4', 'u1', 'Google ドライブにつながりませんでした：413', 1), ('meetings/m2/b.mp4', 'u2', 'Google ドライブに保存できませんでした：backend error', 1)").run();
  db.exec(DRIVE_SCHEMA);
  assert.deepEqual(db.prepare("SELECT user_id, moving, last_error FROM drive_storage ORDER BY user_id").all().map((r) => ({ ...r })), [
    { user_id: "u1", moving: 1, last_error: null },
    { user_id: "u2", moving: 0, last_error: "x" },
  ]);
  assert.deepEqual(db.prepare("SELECT key FROM drive_move_errors").all().map((r) => r.key), ["meetings/m2/b.mp4"]);
});
