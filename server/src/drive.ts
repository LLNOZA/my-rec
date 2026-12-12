// 録画・録音の保存先を Google ドライブのフォルダにする（CONTRACTS.md 17.70）。
// - ユーザーが設定でフォルダを 1 つ選ぶと、その人の会議のファイル（meetings/<会議ID>/<名前>）は、そのフォルダの中の
//   会議ごとのフォルダ（「2026-12-11 10:00 会議名」）に入る。読むときもサーバーが Drive から取り出して返すので、
//   端末（Mac・iPhone・ブラウザ）は今までと同じ /v1/files/... を使う。
// - フォルダを選ぶ前のファイルは、元の置き場（Cloudflare では R2）にある。「移す」を始めると、裏で 1 つずつ Drive に写し、
//   大きさが合うのを確かめてから元を消す。
// - 予定の資料（preps/...）は今までどおり元の置き場。
import { HttpError } from "./service.ts";
import type { Fetch, Google } from "./google.ts";
import { contentTypeOf, type ByteRange, type FileStore, type StoredFile } from "./files.ts";
import type { SqlDb } from "./sql.ts";

export const DRIVE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS drive_storage (
      user_id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      folder_id TEXT NOT NULL,
      folder_name TEXT NOT NULL,
      moving INTEGER NOT NULL DEFAULT 0,
      moved_files INTEGER NOT NULL DEFAULT 0,
      moved_bytes INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      checked_at INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS drive_files (
      key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      size INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS drive_folders (
      user_id TEXT NOT NULL,
      parent_id TEXT NOT NULL,
      meeting_id TEXT NOT NULL,
      folder_id TEXT NOT NULL,
      PRIMARY KEY (user_id, parent_id, meeting_id)
    );
    CREATE TABLE IF NOT EXISTS drive_move_errors (
      key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      message TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    -- 0.1.63 は大きな録画を 1 回で送り、Google に 413 で断られていた。分けて送るようになったので、起動したらすぐ移し直す
    UPDATE drive_storage SET moving = 1, last_error = NULL WHERE user_id IN (SELECT user_id FROM drive_move_errors WHERE message LIKE '%につながりませんでした：413');
    DELETE FROM drive_move_errors WHERE message LIKE '%につながりませんでした：413';
`;

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
/** ドライブへ 1 回で送る大きさ（Google の決まりで 256 KiB の倍数） */
export const UPLOAD_CHUNK = 16 * 1024 * 1024;

/** 流れ（またはバイト列）を size バイトずつに区切る。最後だけ短い */
export async function* chunksOf(body: ReadableStream<Uint8Array> | Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  if (body instanceof Uint8Array) {
    for (let i = 0; i < body.length; i += size) yield body.subarray(i, Math.min(i + size, body.length));
    return;
  }
  const reader = body.getReader();
  let buf = new Uint8Array(size);
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let off = 0;
      while (off < value.length) {
        const take = Math.min(size - n, value.length - off);
        buf.set(value.subarray(off, off + take), n);
        n += take;
        off += take;
        if (n === size) {
          yield buf;
          buf = new Uint8Array(size);
          n = 0;
        }
      }
    }
    if (n > 0) yield buf.subarray(0, n);
  } finally {
    reader.releaseLock();
  }
}
const FOLDER = "application/vnd.google-apps.folder";
/** 移すのに失敗したファイルは、しばらく飛ばす（同じファイルで止まり続けないため） */
const RETRY_AFTER_MS = 60 * 60_000;
/** 同期のたびに元の置き場を見に行かないよう、残りを確かめる間隔 */
const CHECK_EVERY_MS = 10 * 60_000;

export interface DriveConfig {
  user_id: string;
  account_id: string;
  folder_id: string;
  folder_name: string;
  moving: number;
  moved_files: number;
  moved_bytes: number;
  last_error: string | null;
  checked_at: number;
}

interface FileRow {
  key: string;
  user_id: string;
  account_id: string;
  file_id: string;
  size: number;
}

/** Drive のフォルダの URL（…/folders/<ID>）か ID から、ID を取り出す */
export function folderIdOf(input: string): string | null {
  const s = input.trim();
  const m = /\/folders\/([A-Za-z0-9_-]{10,200})/.exec(s) ?? /[?&]id=([A-Za-z0-9_-]{10,200})/.exec(s);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{10,200}$/.test(s) ? s : null;
}

/** フォルダ名に使えない文字をよけ、長すぎる名前を切る */
function safeName(s: string): string {
  return s.replace(/[\\/\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || "会議";
}

/** 会議の開始時刻を日本時間の「2026-12-11 10:00」に */
function jst(iso: string | null): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  const d = new Date(t + 9 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

export class Drive {
  private db: SqlDb;
  private google: Google;
  private f: Fetch;
  private now: () => number;

  constructor(db: SqlDb, google: Google, now: () => number, f: Fetch = fetch) {
    this.db = db;
    this.google = google;
    this.now = now;
    this.f = (input, init) => f(input, init);
  }

  config(userId: string): DriveConfig | null {
    return (this.db.prepare("SELECT * FROM drive_storage WHERE user_id = ?").get(userId) as DriveConfig | undefined) ?? null;
  }

  fileRow(key: string): FileRow | null {
    return (this.db.prepare("SELECT key, user_id, account_id, file_id, size FROM drive_files WHERE key = ?").get(key) as FileRow | undefined) ?? null;
  }

  private async call<T>(userId: string, accountId: string, method: string, url: string, init: { body?: BodyInit; headers?: Record<string, string>; json?: unknown; raw?: boolean; redirect?: RequestRedirect; timeoutMs?: number } = {}): Promise<T> {
    const tok = await this.google.driveToken(userId, accountId);
    const headers: Record<string, string> = { Authorization: `Bearer ${tok}`, ...(init.headers ?? {}) };
    let body = init.body;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json; charset=UTF-8";
      body = JSON.stringify(init.json);
    }
    const req: RequestInit & { duplex?: string } = { method, headers, body, redirect: init.redirect, signal: init.timeoutMs === 0 ? undefined : AbortSignal.timeout(init.timeoutMs ?? 30_000) };
    if (body instanceof ReadableStream) req.duplex = "half";
    const r = await this.f(url, req);
    if (init.raw) return r as T;
    if (r.status === 204) return undefined as T;
    const j = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!r.ok) {
      const msg = j.error?.message ?? String(r.status);
      if (r.status === 404) throw new HttpError(404, "drive_not_found", `Google ドライブに見つかりません（消されたか、見る権限がありません）：${msg}`);
      if (r.status === 403) throw new HttpError(403, "drive_forbidden", `Google ドライブが断りました：${msg}`);
      throw new HttpError(502, "drive_api", `Google ドライブにつながりませんでした：${msg}`);
    }
    return j as T;
  }

  // ---- 設定の画面 ----

  /** フォルダを選ぶ画面：parent のフォルダの中のフォルダ。parent がなければ「マイドライブ」と共有ドライブの一覧 */
  async folders(userId: string, accountId: string, parent?: string) {
    if (!parent) {
      const d = await this.call<{ drives?: { id: string; name: string }[] }>(userId, accountId, "GET", `${API}/drives?pageSize=100&fields=drives(id,name)`).catch(() => ({ drives: [] }));
      return { parent: null, folders: [{ id: "root", name: "マイドライブ", kind: "root" }, ...(d.drives ?? []).map((x) => ({ id: x.id, name: x.name, kind: "shared" }))] };
    }
    const q = new URLSearchParams({
      q: `'${parent.replace(/'/g, "")}' in parents and mimeType = '${FOLDER}' and trashed = false`,
      fields: "files(id,name),nextPageToken",
      pageSize: "200",
      orderBy: "name",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
      corpora: "allDrives",
    });
    const r = await this.call<{ files?: { id: string; name: string }[] }>(userId, accountId, "GET", `${API}/files?${q}`);
    const info = await this.folderInfo(userId, accountId, parent).catch(() => null);
    return { parent: info ? { id: info.id, name: info.name } : { id: parent, name: "" }, folders: (r.files ?? []).map((x) => ({ id: x.id, name: x.name, kind: "folder" })) };
  }

  /** フォルダ（共有ドライブそのもの・マイドライブも）の名前と、中にファイルを作れるか */
  private async folderInfo(userId: string, accountId: string, id: string): Promise<{ id: string; name: string; canAdd: boolean }> {
    try {
      const f = await this.call<{ id: string; name: string; mimeType: string; trashed?: boolean; capabilities?: { canAddChildren?: boolean } }>(
        userId, accountId, "GET", `${API}/files/${encodeURIComponent(id)}?supportsAllDrives=true&fields=id,name,mimeType,trashed,capabilities(canAddChildren)`,
      );
      if (f.mimeType !== FOLDER) throw new HttpError(400, "not_folder", `「${f.name}」はフォルダではありません`);
      if (f.trashed) throw new HttpError(400, "trashed", `「${f.name}」はゴミ箱にあります`);
      return { id: f.id, name: id === "root" ? "マイドライブ" : f.name, canAdd: f.capabilities?.canAddChildren !== false };
    } catch (e) {
      if (!(e instanceof HttpError) || e.code !== "drive_not_found") throw e;
      // 共有ドライブそのもの
      const d = await this.call<{ id: string; name: string; capabilities?: { canAddChildren?: boolean } }>(userId, accountId, "GET", `${API}/drives/${encodeURIComponent(id)}?fields=id,name,capabilities(canAddChildren)`);
      return { id: d.id, name: d.name, canAdd: d.capabilities?.canAddChildren !== false };
    }
  }

  /** 保存先のフォルダを決める（ID か URL）。前のファイルはそのまま読める。元の置き場のファイルを移し始める */
  async setFolder(userId: string, accountId: string, folder: string): Promise<DriveConfig> {
    const id = folder === "root" ? "root" : folderIdOf(folder);
    if (!id) throw new HttpError(400, "bad_folder", "Google ドライブのフォルダの URL を貼ってください（https://drive.google.com/drive/folders/… の形）");
    const info = await this.folderInfo(userId, accountId, id);
    if (!info.canAdd) throw new HttpError(403, "drive_readonly", `「${info.name}」にはファイルを置く権限がありません。編集できるフォルダを選んでください`);
    const nowIso = new Date(this.now()).toISOString();
    this.db
      .prepare(
        `INSERT INTO drive_storage (user_id, account_id, folder_id, folder_name, moving, last_error, checked_at, created_at, updated_at) VALUES (?, ?, ?, ?, 1, NULL, 0, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET account_id = excluded.account_id, folder_id = excluded.folder_id, folder_name = excluded.folder_name, moving = 1, last_error = NULL, updated_at = excluded.updated_at`,
      )
      .run(userId, accountId, info.id, info.name, nowIso, nowIso);
    this.db.prepare("DELETE FROM drive_move_errors WHERE user_id = ?").run(userId);
    return this.config(userId)!;
  }

  /** Drive に保存するのをやめる（これからのファイルは元の置き場へ。Drive にあるものはそのまま読める） */
  clear(userId: string) {
    this.db.prepare("DELETE FROM drive_storage WHERE user_id = ?").run(userId);
  }

  setMoving(userId: string, on: boolean) {
    this.db.prepare("UPDATE drive_storage SET moving = ?, last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END, updated_at = ? WHERE user_id = ?").run(on ? 1 : 0, on ? 1 : 0, new Date(this.now()).toISOString(), userId);
    if (on) this.db.prepare("DELETE FROM drive_move_errors WHERE user_id = ?").run(userId);
  }

  /** 同期のあと：保存先を決めている人の、元の置き場に残ったファイル（文書より先に届いた録音など）を、ときどき移す */
  nudge(userId: string): boolean {
    const c = this.config(userId);
    if (!c || c.moving || c.checked_at > this.now() - CHECK_EVERY_MS) return false;
    this.db.prepare("UPDATE drive_storage SET moving = 1 WHERE user_id = ?").run(userId);
    return true;
  }

  /** このアカウントを録画の保存先に使っているか（使っていれば、つなぎを外させない） */
  usesAccount(userId: string, accountId: string): boolean {
    const a = this.db.prepare("SELECT 1 FROM drive_storage WHERE user_id = ? AND account_id = ?").get(userId, accountId);
    const b = this.db.prepare("SELECT 1 FROM drive_files WHERE user_id = ? AND account_id = ? LIMIT 1").get(userId, accountId);
    return !!(a || b);
  }

  // ---- ファイル ----

  /** 会議ごとのフォルダ（なければ作る） */
  private async meetingFolder(c: DriveConfig, meetingId: string): Promise<string> {
    const row = this.db.prepare("SELECT folder_id FROM drive_folders WHERE user_id = ? AND parent_id = ? AND meeting_id = ?").get(c.user_id, c.folder_id, meetingId) as { folder_id: string } | undefined;
    if (row) return row.folder_id;
    const doc = this.db
      .prepare("SELECT json_extract(data, '$.meeting.title') AS title, json_extract(data, '$.meeting.startedAt') AS started FROM sync_docs WHERE id = ?")
      .get(meetingId) as { title: string | null; started: string | null } | undefined;
    const name = safeName([jst(doc?.started ?? null), doc?.title ?? ""].filter(Boolean).join(" ") || meetingId);
    const f = await this.call<{ id: string }>(c.user_id, c.account_id, "POST", `${API}/files?supportsAllDrives=true&fields=id`, { json: { name, mimeType: FOLDER, parents: [c.folder_id], appProperties: { myrecMeeting: meetingId } } });
    this.db.prepare("INSERT OR REPLACE INTO drive_folders (user_id, parent_id, meeting_id, folder_id) VALUES (?, ?, ?, ?)").run(c.user_id, c.folder_id, meetingId, f.id);
    return f.id;
  }

  /** ファイルを保存先のフォルダに入れる。同じ名前が前にあれば、新しいほうに替える */
  async upload(c: DriveConfig, key: string, body: ReadableStream<Uint8Array> | Uint8Array, size: number, contentType: string): Promise<FileRow> {
    const [, meetingId, name] = key.split("/");
    const parent = await this.meetingFolder(c, meetingId);
    const start = await this.call<Response>(c.user_id, c.account_id, "POST", `${UPLOAD}/files?uploadType=resumable&supportsAllDrives=true&fields=id,size`, {
      json: { name, parents: [parent], appProperties: { myrecKey: key } },
      headers: { "X-Upload-Content-Type": contentType, "X-Upload-Content-Length": String(size) },
      raw: true,
    });
    const loc = start.headers.get("location");
    if (!start.ok || !loc) {
      const msg = ((await start.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? String(start.status);
      throw new HttpError(start.status === 403 ? 403 : 502, "drive_upload", `Google ドライブに保存できませんでした：${msg}`);
    }
    // 大きな録画を 1 回で送ると Google に 413 で断られるので、UPLOAD_CHUNK ずつ分けて送る
    let r: { id?: string; size?: string } | null = null;
    let sent = 0;
    const parts = size === 0 ? [new Uint8Array(0)] : chunksOf(body, UPLOAD_CHUNK);
    for await (const part of parts) {
      if (r) throw new HttpError(502, "drive_upload", "Google ドライブに保存できませんでした（送り終わる前に完了と返りました）");
      const end = sent + part.length - 1;
      const res = await this.call<Response>(c.user_id, c.account_id, "PUT", loc, {
        body: part as BodyInit,
        headers: { "Content-Type": contentType, "Content-Range": size === 0 ? "bytes */0" : `bytes ${sent}-${end}/${size}` },
        raw: true,
        redirect: "manual",
        timeoutMs: 300_000,
      });
      sent += part.length;
      if (res.status === 308) {
        // 続きを待っている。受け取った所までが送った所と合うかを確かめる
        const got = /bytes=0-(\d+)/.exec(res.headers.get("range") ?? "");
        if (!got || Number(got[1]) !== end) throw new HttpError(502, "drive_upload", `Google ドライブに保存できませんでした（${sent} バイト送ったところで受け取りが合いません）`);
        continue;
      }
      if (!res.ok) {
        const msg = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? String(res.status);
        throw new HttpError(502, "drive_upload", `Google ドライブに保存できませんでした：${msg}`);
      }
      r = (await res.json()) as { id?: string; size?: string };
    }
    if (!r?.id) throw new HttpError(502, "drive_upload", "Google ドライブに保存できませんでした（ファイルの ID が返りませんでした）");
    const got = r.size === undefined ? sent : Number(r.size);
    if (got !== size || sent !== size) {
      await this.trashFile(c.user_id, c.account_id, r.id);
      throw new HttpError(502, "drive_upload", `Google ドライブに保存したファイルの大きさが合いません（${got} / ${size} バイト）`);
    }
    const old = this.fileRow(key);
    this.db
      .prepare("INSERT OR REPLACE INTO drive_files (key, user_id, account_id, file_id, size, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(key, c.user_id, c.account_id, r.id, size, new Date(this.now()).toISOString());
    if (old && old.file_id !== r.id) await this.trashFile(old.user_id, old.account_id, old.file_id);
    return { key, user_id: c.user_id, account_id: c.account_id, file_id: r.id, size };
  }

  async download(row: FileRow, range?: ByteRange): Promise<StoredFile | null> {
    const headers: Record<string, string> = range ? { Range: `bytes=${range.offset}-${range.offset + range.length - 1}` } : {};
    const r = await this.call<Response>(row.user_id, row.account_id, "GET", `${API}/files/${encodeURIComponent(row.file_id)}?alt=media&supportsAllDrives=true`, { headers, raw: true, timeoutMs: 0 });
    if (r.status === 404) return null;
    if (!r.ok || !r.body) throw new HttpError(502, "drive_api", `Google ドライブから読めませんでした（${r.status}）`);
    // 範囲を頼んだのに全体が返ったら、要る分だけ切り出す
    if (range && r.status === 200) {
      const all = new Uint8Array(await r.arrayBuffer());
      return { body: new Response(all.slice(range.offset, range.offset + range.length)).body!, size: range.length, contentType: contentTypeOf(row.key) };
    }
    return { body: r.body, size: range ? range.length : row.size, contentType: contentTypeOf(row.key) };
  }

  async trashFile(userId: string, accountId: string, fileId: string) {
    await this.call(userId, accountId, "PATCH", `${API}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id`, { json: { trashed: true } }).catch((e) => {
      console.error("drive trash", fileId, e instanceof Error ? e.message : e);
    });
  }

  /** 会議を消したとき：Drive のファイルと会議のフォルダをゴミ箱へ */
  async deletePrefix(prefix: string): Promise<number> {
    const rows = this.db.prepare("SELECT key, user_id, account_id, file_id, size FROM drive_files WHERE key LIKE ? ESCAPE '\\'").all(prefix.replace(/[%_\\]/g, (m) => `\\${m}`) + "%") as FileRow[];
    for (const r of rows) await this.trashFile(r.user_id, r.account_id, r.file_id);
    this.db.prepare("DELETE FROM drive_files WHERE key LIKE ? ESCAPE '\\'").run(prefix.replace(/[%_\\]/g, (m) => `\\${m}`) + "%");
    const meetingId = prefix.split("/")[1];
    if (meetingId) {
      const folders = this.db.prepare("SELECT f.user_id, f.folder_id, s.account_id FROM drive_folders f LEFT JOIN drive_storage s ON s.user_id = f.user_id WHERE f.meeting_id = ?").all(meetingId) as { user_id: string; folder_id: string; account_id: string | null }[];
      for (const f of folders) {
        const acc = f.account_id ?? rows[0]?.account_id;
        if (acc) await this.trashFile(f.user_id, acc, f.folder_id);
      }
      this.db.prepare("DELETE FROM drive_folders WHERE meeting_id = ?").run(meetingId);
    }
    return rows.length;
  }
}

/** 会議のファイルの持ち主（会議の文書かボットの持ち主）。まだ誰のものでもなければ null */
export function ownerOfKey(db: SqlDb, key: string): string | null {
  const meetingId = key.split("/")[1];
  const doc = db.prepare("SELECT user_id FROM sync_docs WHERE id = ?").get(meetingId) as { user_id: string | null } | undefined;
  if (doc?.user_id) return doc.user_id;
  const bot = db.prepare("SELECT user_id FROM bots WHERE meeting_id = ? AND user_id IS NOT NULL LIMIT 1").get(meetingId) as { user_id: string } | undefined;
  return bot?.user_id ?? null;
}

/**
 * 置き場の振り分け：保存先に Drive を選んだ人の会議のファイルは Drive に、それ以外は元の置き場に。
 * 読むときは、Drive に移したもの（drive_files にあるもの）は Drive から、ほかは元の置き場から。
 */
export class RoutedFileStore implements FileStore {
  base: FileStore;
  drive: Drive;
  private db: SqlDb;
  constructor(base: FileStore, drive: Drive, db: SqlDb) {
    this.base = base;
    this.drive = drive;
    this.db = db;
  }
  private target(key: string): DriveConfig | null {
    if (!key.startsWith("meetings/")) return null;
    const owner = ownerOfKey(this.db, key);
    return owner ? this.drive.config(owner) : null;
  }
  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, size: number, contentType: string) {
    const c = this.target(key);
    if (!c) {
      await this.base.put(key, body, size, contentType);
      // 前に Drive に入れた同じ名前のファイルは、もう使わない
      const old = this.drive.fileRow(key);
      if (old) {
        await this.drive.trashFile(old.user_id, old.account_id, old.file_id);
        this.db.prepare("DELETE FROM drive_files WHERE key = ?").run(key);
      }
      return;
    }
    await this.drive.upload(c, key, body, size, contentType);
    await this.base.delete(key);
  }
  async get(key: string, range?: ByteRange) {
    const row = this.drive.fileRow(key);
    if (row) return this.drive.download(row, range);
    return this.base.get(key, range);
  }
  async head(key: string) {
    const row = this.drive.fileRow(key);
    if (row) return row.size;
    return this.base.head(key);
  }
  async deletePrefix(prefix: string) {
    const n = await this.drive.deletePrefix(prefix);
    return n + (await this.base.deletePrefix(prefix));
  }
  async delete(key: string) {
    const row = this.drive.fileRow(key);
    if (row) {
      await this.drive.trashFile(row.user_id, row.account_id, row.file_id);
      this.db.prepare("DELETE FROM drive_files WHERE key = ?").run(key);
    }
    await this.base.delete(key);
  }
  async list(prefix: string) {
    const fromDrive = this.db.prepare("SELECT key, size FROM drive_files WHERE key LIKE ? ESCAPE '\\'").all(prefix.replace(/[%_\\]/g, (m) => `\\${m}`) + "%") as { key: string; size: number }[];
    const seen = new Set(fromDrive.map((x) => x.key));
    return [...fromDrive, ...(await this.base.list(prefix)).filter((x) => !seen.has(x.key))];
  }

  /** 元の置き場に残っている、この人の会議のファイル */
  async leftFor(userId: string): Promise<{ key: string; size: number }[]> {
    const owners = new Map<string, string | null>();
    const out: { key: string; size: number }[] = [];
    for (const o of await this.base.list("meetings/")) {
      const mid = o.key.split("/")[1];
      if (!owners.has(mid)) owners.set(mid, ownerOfKey(this.db, o.key));
      if (owners.get(mid) === userId && !this.drive.fileRow(o.key)) out.push(o);
    }
    return out;
  }

  /**
   * 移す作業を 1 つだけ進める（元の置き場 → Drive。大きさが合えば元を消す）。
   * まだ続きがあれば true。Cloudflare では Durable Object の alarm、Node では定期処理から呼ぶ
   */
  async moveStep(): Promise<boolean> {
    const users = this.db.prepare("SELECT user_id FROM drive_storage WHERE moving = 1").all() as { user_id: string }[];
    if (!users.length) return false;
    const now = Date.now();
    for (const { user_id } of users) {
      const c = this.drive.config(user_id)!;
      const skip = new Set((this.db.prepare("SELECT key FROM drive_move_errors WHERE user_id = ? AND at > ?").all(user_id, now - RETRY_AFTER_MS) as { key: string }[]).map((r) => r.key));
      const next = (await this.leftFor(user_id)).find((o) => !skip.has(o.key));
      if (!next) {
        this.db.prepare("UPDATE drive_storage SET moving = 0, checked_at = ? WHERE user_id = ?").run(now, user_id);
        continue;
      }
      try {
        const f = await this.base.get(next.key);
        if (!f) continue;
        await this.drive.upload(c, next.key, f.body, next.size, contentTypeOf(next.key));
        await this.base.delete(next.key);
        this.db.prepare("UPDATE drive_storage SET moved_files = moved_files + 1, moved_bytes = moved_bytes + ?, last_error = NULL WHERE user_id = ?").run(next.size, user_id);
        this.db.prepare("DELETE FROM drive_move_errors WHERE key = ?").run(next.key);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error("drive move", next.key, msg);
        this.db.prepare("INSERT OR REPLACE INTO drive_move_errors (key, user_id, message, at) VALUES (?, ?, ?, ?)").run(next.key, user_id, msg.slice(0, 500), now);
        this.db.prepare("UPDATE drive_storage SET last_error = ? WHERE user_id = ?").run(msg.slice(0, 500), user_id);
        // 許可が切れた・フォルダが消えたなど、ほかのファイルでも同じになるものは、止めて知らせる
        if (e instanceof HttpError && ["google_reconnect", "drive_scope", "drive_forbidden", "drive_not_found"].includes(e.code)) {
          this.db.prepare("UPDATE drive_storage SET moving = 0 WHERE user_id = ?").run(user_id);
        }
      }
      return true;
    }
    return false;
  }

  /** 設定の画面に出す様子 */
  async status(userId: string) {
    const c = this.drive.config(userId);
    const left = await this.leftFor(userId);
    const inDrive = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b FROM drive_files WHERE user_id = ?").get(userId) as { n: number; b: number };
    const failed = this.db.prepare("SELECT key, message FROM drive_move_errors WHERE user_id = ? ORDER BY at DESC LIMIT 5").all(userId) as { key: string; message: string }[];
    return {
      drive: c
        ? { accountId: c.account_id, folderId: c.folder_id, folderName: c.folder_name, url: c.folder_id === "root" ? "https://drive.google.com/drive/my-drive" : `https://drive.google.com/drive/folders/${c.folder_id}`, moving: !!c.moving, movedFiles: c.moved_files, movedBytes: c.moved_bytes, lastError: c.last_error }
        : null,
      left: { files: left.length, bytes: left.reduce((s, o) => s + o.size, 0) },
      inDrive: { files: Number(inDrive.n), bytes: Number(inDrive.b) },
      failed,
    };
  }
}
