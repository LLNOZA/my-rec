// /v1/live のうち MCP が使う項目だけを短時間保持する。通常同期の文書や連番は変更しない。
import type { SqlDb } from "./sql.ts";

const TTL_MS = 15 * 60_000;
const MAX_ROWS = 512;
const MAX_MEETINGS = 16;
const MAX_CAPTURES = 200;

export const LIVE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS live_hidden (
    user_id TEXT NOT NULL, meeting_id TEXT NOT NULL, item_id TEXT NOT NULL,
    PRIMARY KEY (user_id, meeting_id, item_id)
  );
  CREATE TABLE IF NOT EXISTS live_cache (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL, meeting_id TEXT NOT NULL,
    kind TEXT NOT NULL, item_id TEXT NOT NULL,
    received_ms INTEGER NOT NULL, started_at TEXT, value TEXT NOT NULL,
    UNIQUE (user_id, meeting_id, kind, item_id)
  );
  CREATE INDEX IF NOT EXISTS live_expiry ON live_cache(received_ms);
  CREATE INDEX IF NOT EXISTS live_meeting ON live_cache(user_id, meeting_id, kind, seq);
`;

export interface LiveHead {
  id: string;
  title: string | null;
  startedAt: string | null;
  status: string | null;
  runStatus: string | null;
  updatedAt: string;
  seq: number;
}

export interface LiveRow {
  id: string;
  speaker: string;
  speakerName?: string;
  startMs: number;
  endMs: number;
  text: string;
  hiddenReason: string | null;
  revision: number;
  engine?: string;
  finalizedAt?: string;
  receivedAt: string;
  seq: number;
}

// 文書がまだ届いていない会議もある。後から所有者が確定し得るので読み出すときも調べる。
function accessible(db: SqlDb, userId: string, meetingId: string): boolean {
  const doc = db.prepare("SELECT user_id, deleted FROM sync_docs WHERE id = ?").get(meetingId) as { user_id: string | null; deleted: number } | undefined;
  if (doc) return doc.deleted === 0 && doc.user_id === userId;
  const bot = db.prepare("SELECT MAX(user_id = ?) AS mine FROM bots WHERE meeting_id = ? AND user_id IS NOT NULL").get(userId, meetingId) as { mine: number | null };
  return bot.mine !== 0;
}

function expire(db: SqlDb, nowMs: number): void {
  db.prepare("DELETE FROM live_cache WHERE received_ms <= ?").run(nowMs - TTL_MS);
}

export function clearLive(db: SqlDb, userId: string, meetingId: string): void {
  db.prepare("DELETE FROM live_cache WHERE user_id = ? AND meeting_id = ?").run(userId, meetingId);
}

type Caption = Omit<LiveRow, "receivedAt" | "seq">;

function natural(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function caption(d: Record<string, unknown>): Caption | null {
  const { id, speaker, startMs, endMs, text, revision = 0, hidden, hiddenReason } = d;
  if (typeof id !== "string" || !id.trim() || id.length > 128 || id.includes("\0")) return null;
  if (speaker !== "me" && speaker !== "mic" && speaker !== "browser") return null;
  if (!natural(startMs) || !natural(endMs) || endMs < startMs || !natural(revision)) return null;
  if (hidden != null && typeof hidden !== "boolean") return null;
  if (hiddenReason != null && typeof hiddenReason !== "string") return null;
  const reason = hiddenReason?.slice(0, 64) || (hidden ? "hidden" : null);
  const body = reason ? "" : text;
  if (typeof body !== "string" || body.length > 8192 || (!reason && !body.trim())) return null;
  const name = typeof d.speakerName === "string" ? d.speakerName.trim().slice(0, 128) : "";
  // 取りこぼした端末に渡し直すとき（GET /v1/live/:id）、もとの字幕と同じ中身にする
  const engine = typeof d.engine === "string" ? d.engine.slice(0, 64) : "";
  const finalizedAt = typeof d.finalizedAt === "string" && d.finalizedAt.length <= 40 ? d.finalizedAt : "";
  return { id, speaker: speaker === "me" ? "mic" : speaker, ...(name ? { speakerName: name } : {}),
    ...(engine ? { engine } : {}), ...(finalizedAt ? { finalizedAt } : {}),
    startMs, endMs, text: body, hiddenReason: reason, revision };
}

/** 17.8 のキャプチャのうち、一覧と画像の取り出しに使う項目 */
export interface Capture {
  id: string;
  ms: number;
  file: string;
  source: string;
  uploaded: boolean;
}

/** 端末から来た一覧（ライブ・保存文書）を確かめる。形の違う項目だけ捨て、時刻順に返す。 */
export function parseCaptures(list: unknown): Capture[] {
  if (!Array.isArray(list)) return [];
  const out = new Map<string, Capture>();
  for (const c of list) {
    if (!c || typeof c !== "object") continue;
    const { id, ms, file, source, uploaded } = c as Record<string, unknown>;
    if (typeof id !== "string" || !/^[0-9A-Za-z_-]{1,64}$/.test(id) || !natural(ms)) continue;
    if (typeof file !== "string" || file.length > 128 || !/^cap-[0-9A-Za-z_-]+\.(jpg|png)$/.test(file)) continue;
    // ウィンドウ名が入るので、一覧の 1 行を崩す改行などは空白にする。
    const label = typeof source === "string" ? source.slice(0, 512).replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 128) : "";
    out.set(id, { id, ms, file, source: label, uploaded: uploaded === true });
  }
  return [...out.values()].sort((a, b) => a.ms - b.ms);
}

/** 同じ画像を送り終えた印は、遅れて届いた古い一覧で戻さない。 */
export function keepUploaded(c: Capture, old: Capture | undefined): Capture {
  return old?.uploaded && old.file === c.file ? { ...c, uploaded: true } : c;
}

function cacheCaptures(db: SqlDb, userId: string, meetingId: string, list: unknown[], nowMs: number): void {
  expire(db, nowMs);
  if (!accessible(db, userId, meetingId)) return;
  const next = parseCaptures(list).slice(-MAX_CAPTURES);
  const rows = db.prepare("SELECT item_id, value FROM live_cache WHERE user_id = ? AND meeting_id = ? AND kind = 'capture'")
    .all(userId, meetingId) as { item_id: string; value: string }[];
  const cached = new Map(rows.map(r => [r.item_id, r.value]));
  const ids = new Set(next.map(c => c.id));
  const drop = db.prepare("DELETE FROM live_cache WHERE user_id = ? AND meeting_id = ? AND kind = 'capture' AND item_id = ?");
  for (const id of cached.keys()) if (!ids.has(id)) drop.run(userId, meetingId, id);
  // 一覧は毎回まるごと届く。変わらない行は seq を保ったまま期限だけ延ばし、失効後に新着として出し直さない。
  db.prepare("UPDATE live_cache SET received_ms = ? WHERE user_id = ? AND meeting_id = ? AND kind = 'capture'").run(nowMs, userId, meetingId);

  let saved: Map<string, Capture> | null = null;
  for (const c of next) {
    const prev = cached.get(c.id);
    let old: Capture | undefined = prev && JSON.parse(prev);
    if (!old) {
      // 一時保存が失効した古いキャプチャも、保存文書と同じなら新着にしない。
      if (!saved) {
        const doc = db.prepare("SELECT data FROM sync_docs WHERE user_id = ? AND id = ? AND deleted = 0")
          .get(userId, meetingId) as { data: string | null } | undefined;
        saved = new Map(parseCaptures(doc?.data ? JSON.parse(doc.data)?.captures : null).map(s => [s.id, s]));
      }
      old = saved.get(c.id);
    }
    const value = JSON.stringify(keepUploaded(c, old));
    if (old && value === JSON.stringify(old)) continue;
    makeRoom(db, userId, meetingId);
    db.prepare(`INSERT OR REPLACE INTO live_cache (user_id, meeting_id, kind, item_id, received_ms, started_at, value)
      VALUES (?, ?, 'capture', ?, ?, NULL, ?)`).run(userId, meetingId, c.id, nowMs, value);
  }
}

/** 初めての会議を入れる前に、上限を超える古い会議を消す。 */
function makeRoom(db: SqlDb, userId: string, meetingId: string): void {
  if (db.prepare("SELECT 1 FROM live_cache WHERE user_id = ? AND meeting_id = ? LIMIT 1").get(userId, meetingId)) return;
  const oldest = db.prepare(`SELECT meeting_id FROM live_cache WHERE user_id = ? GROUP BY meeting_id
    ORDER BY MAX(seq) DESC LIMIT 1 OFFSET ?`).get(userId, MAX_MEETINGS - 1) as { meeting_id: string } | undefined;
  if (oldest) clearLive(db, userId, oldest.meeting_id);
}

export function cacheLive(db: SqlDb, userId: string, meetingId: string, kind: string, data: unknown, nowMs: number): void {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const d = data as Record<string, unknown>;
  if (d.meetingId !== undefined && d.meetingId !== meetingId) return;
  if (kind === "extra") {
    if (d.key === "captures" && Array.isArray(d.value)) cacheCaptures(db, userId, meetingId, d.value, nowMs);
    return;
  }

  let row: Caption | null = null;
  let value: string;
  if (kind === "utterance") {
    row = caption(d);
    if (!row) return;
    value = JSON.stringify(row);
  } else if (kind === "title" && typeof d.title === "string") {
    value = d.title.slice(0, 512);
  } else if (kind === "status" && typeof d.status === "string" && ["active", "ended", "interrupted"].includes(d.status)) {
    value = d.status;
  } else if (kind === "run") {
    const state = d.state ?? d.status;
    if (typeof state !== "string" || !["starting", "running", "degraded", "reconnecting", "stopping", "stopped", "failed"].includes(state)) return;
    value = state;
  } else return;

  expire(db, nowMs);
  if (!accessible(db, userId, meetingId)) return;
  if (row) {
    const prev = db.prepare("SELECT value FROM live_cache WHERE user_id = ? AND meeting_id = ? AND kind = 'utterance' AND item_id = ?")
      .get(userId, meetingId, row.id) as { value: string } | undefined;
    // 再送で差分を増やさない。エコーで隠す通知は本文と同じ版でも反映する。
    if (prev) {
      const old: Caption = JSON.parse(prev.value);
      if (old.revision > row.revision || (old.revision === row.revision && old.hiddenReason && !row.hiddenReason)) return;
      if (!row.speakerName && old.speakerName) row.speakerName = old.speakerName;
      value = JSON.stringify(row);
      if (value === prev.value) return;
    }
  }

  // 通常同期が遅れても、保存済みの字幕が失効後に再表示されないよう ID だけを残す。
  if (row?.hiddenReason) {
    const saved = db.prepare("SELECT data FROM sync_docs WHERE user_id = ? AND id = ? AND deleted = 0")
      .get(userId, meetingId) as { data: string } | undefined;
    const items = saved?.data ? JSON.parse(saved.data)?.utterances : null;
    if (Array.isArray(items) && items.some(u => u?.id === row!.id && !u.hiddenReason && (u.revision ?? 0) <= row!.revision)) {
      db.prepare("INSERT OR IGNORE INTO live_hidden (user_id,meeting_id,item_id) VALUES (?,?,?)").run(userId, meetingId, row.id);
    }
  }

  makeRoom(db, userId, meetingId);
  const startedAt = typeof d.startedAt === "string" && d.startedAt.length <= 40 && Number.isFinite(Date.parse(d.startedAt)) ? d.startedAt : null;
  // 同じ発言の訂正でも新しい seq を振る。古い発言の遅着も発言時刻に関係なく追える。
  db.prepare(`INSERT OR REPLACE INTO live_cache (user_id, meeting_id, kind, item_id, received_ms, started_at, value)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(userId, meetingId, kind, row?.id ?? "", nowMs, startedAt, value);
  if (row) {
    db.prepare(`DELETE FROM live_cache WHERE seq IN (
      SELECT seq FROM live_cache WHERE user_id = ? AND meeting_id = ? AND kind = 'utterance'
      ORDER BY seq DESC LIMIT 1 OFFSET ?)`).run(userId, meetingId, MAX_ROWS);
  }
}

export function liveHeads(db: SqlDb, userId: string, nowMs: number): LiveHead[] {
  expire(db, nowMs);
  const heads = db.prepare(`SELECT meeting_id AS id, MAX(started_at) AS startedAt,
    MAX(CASE WHEN kind = 'title' THEN value END) AS title,
    MAX(CASE WHEN kind = 'status' THEN value END) AS status,
    MAX(CASE WHEN kind = 'run' THEN value END) AS runStatus,
    MAX(received_ms) AS receivedMs, MAX(seq) AS seq
    FROM live_cache WHERE user_id = ? GROUP BY meeting_id ORDER BY seq DESC`).all(userId) as
    (Omit<LiveHead, "updatedAt"> & { receivedMs: number })[];
  return heads.filter(h => accessible(db, userId, h.id))
    .map(({ receivedMs, ...h }) => ({ ...h, updatedAt: new Date(receivedMs).toISOString() }));
}

export function liveRows(db: SqlDb, userId: string, meetingId: string, nowMs: number): LiveRow[] {
  expire(db, nowMs);
  if (!accessible(db, userId, meetingId)) return [];
  const rows = db.prepare(`SELECT seq, received_ms, value FROM live_cache
    WHERE user_id = ? AND meeting_id = ? AND kind = 'utterance' ORDER BY seq`).all(userId, meetingId) as
    { seq: number; received_ms: number; value: string }[];
  return rows.map(r => ({ ...JSON.parse(r.value), seq: r.seq, receivedAt: new Date(r.received_ms).toISOString() }));
}

export function liveCaptures(db: SqlDb, userId: string, meetingId: string, nowMs: number): (Capture & { seq: number })[] {
  expire(db, nowMs);
  if (!accessible(db, userId, meetingId)) return [];
  const rows = db.prepare(`SELECT seq, value FROM live_cache
    WHERE user_id = ? AND meeting_id = ? AND kind = 'capture' ORDER BY seq`).all(userId, meetingId) as { seq: number; value: string }[];
  return rows.map(r => ({ ...JSON.parse(r.value), seq: r.seq }));
}
