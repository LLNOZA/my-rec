// 会議のクラウド同期（CONTRACTS.md 7章）。会議1件を1つの文書として保存する。
// 文書の中身はアプリが決める JSON で、サーバーは中を見ない（大きさと版だけを見る）。
// 書き込みは「この版を元に直した」という baseSeq つきで受け、元の版が古ければ衝突として返す。
// アプリは取り直して手元で合わせ、もう一度送る。
import type { SqlDb } from "./sql.ts";
import { HttpError } from "./service.ts";

/** Durable Object の1行は 2MB まで。余裕を見て 1.9MB で断る。 */
export const MAX_DOC_BYTES = 1_900_000;
export const MAX_PUSH_DOCS = 50;
export const MAX_PULL_DOCS = 200;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface PushDoc {
  id: string;
  baseSeq: number;
  deleted: boolean;
  data: unknown;
}
export type PushResult =
  | { id: string; ok: true; seq: number }
  | { id: string; ok: false; reason: "conflict"; seq: number }
  /** ほかのユーザーの会議（同じ ID）。書けない */
  | { id: string; ok: false; reason: "forbidden"; seq: number };

export interface PulledDoc {
  id: string;
  seq: number;
  deleted: boolean;
  updatedAt: string;
  data: unknown;
}

interface DocRow {
  id: string;
  seq: number;
  deleted: number;
  data: string | null;
  updated_at: string;
}

export class SyncStore {
  private db: SqlDb;
  private now: () => number;
  constructor(db: SqlDb, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
  }

  private nextSeq(): number {
    this.db.prepare("INSERT INTO counters (name, value) VALUES ('sync_seq', 1) ON CONFLICT(name) DO UPDATE SET value = value + 1").run();
    const r = this.db.prepare("SELECT value FROM counters WHERE name = 'sync_seq'").get() as { value: number };
    return Number(r.value);
  }

  currentSeq(): number {
    const r = this.db.prepare("SELECT value FROM counters WHERE name = 'sync_seq'").get() as { value: number } | undefined;
    return r ? Number(r.value) : 0;
  }

  /** 入力を確かめる。間違っていれば 400。 */
  static parsePush(input: unknown): PushDoc[] {
    const docs = (input as { docs?: unknown })?.docs;
    if (!Array.isArray(docs)) throw new HttpError(400, "bad_request", "docs が必要です");
    if (docs.length > MAX_PUSH_DOCS) throw new HttpError(400, "too_many", `一度に送れるのは ${MAX_PUSH_DOCS} 件までです`);
    return docs.map((d: any) => {
      if (typeof d?.id !== "string" || !ID_RE.test(d.id)) throw new HttpError(400, "bad_request", "id が正しくありません");
      const baseSeq = Number(d.baseSeq ?? 0);
      if (!Number.isInteger(baseSeq) || baseSeq < 0) throw new HttpError(400, "bad_request", "baseSeq が正しくありません");
      const deleted = d.deleted === true;
      if (!deleted && (d.data === null || typeof d.data !== "object")) throw new HttpError(400, "bad_request", "data が必要です");
      return { id: d.id, baseSeq, deleted, data: deleted ? null : d.data };
    });
  }

  /**
   * 文書を書く。baseSeq が今の版と同じとき（新しい文書なら 0）だけ受け付ける。
   * 削除は印（墓標）を残し、他の端末にも消えたことが伝わるようにする。
   * 戻り値の deletedIds は、ファイルも消すべき会議。
   */
  push(tokenId: string, userId: string, docs: PushDoc[]): { results: PushResult[]; deletedIds: string[] } {
    const results: PushResult[] = [];
    const deletedIds: string[] = [];
    for (const d of docs) {
      const cur = this.db.prepare("SELECT seq, deleted, user_id FROM sync_docs WHERE id = ?").get(d.id) as { seq: number; deleted: number; user_id: string | null } | undefined;
      if (cur && cur.user_id !== null && cur.user_id !== userId) {
        results.push({ id: d.id, ok: false, reason: "forbidden", seq: 0 });
        continue;
      }
      const curSeq = cur ? Number(cur.seq) : 0;
      // 消えた会議を、知らない端末が古い版から直そうとしたときも衝突（消えたことを先に伝える）
      if (curSeq !== d.baseSeq) {
        results.push({ id: d.id, ok: false, reason: "conflict", seq: curSeq });
        continue;
      }
      const data = d.deleted ? null : JSON.stringify(d.data);
      if (data !== null && new TextEncoder().encode(data).length > MAX_DOC_BYTES) {
        throw new HttpError(413, "doc_too_large", "この会議は大きすぎてクラウドに保存できません（約 1.9MB まで）");
      }
      const seq = this.nextSeq();
      const now = new Date(this.now()).toISOString();
      this.db.prepare(
        `INSERT INTO sync_docs (id, seq, deleted, data, updated_at, token_id, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET seq = excluded.seq, deleted = excluded.deleted, data = excluded.data,
           updated_at = excluded.updated_at, token_id = excluded.token_id, user_id = excluded.user_id`,
      ).run(d.id, seq, d.deleted ? 1 : 0, data, now, tokenId, userId);
      if (d.deleted) deletedIds.push(d.id);
      results.push({ id: d.id, ok: true, seq });
    }
    return { results, deletedIds };
  }

  /**
   * 17.38 サーバーで会議の文書を書き換える（ほかの AI の書き込み）。新しい版にするので、端末は次の同期で取り込む。
   * そのユーザーの、消していない会議だけ。見つからなければ false
   */
  serverEdit(userId: string, id: string, tokenId: string, fn: (doc: Record<string, unknown>) => void): boolean {
    const r = this.db.prepare("SELECT data, deleted, user_id FROM sync_docs WHERE id = ?").get(id) as { data: string | null; deleted: number; user_id: string | null } | undefined;
    if (!r || r.user_id !== userId || r.deleted === 1 || !r.data) return false;
    const doc = JSON.parse(r.data) as Record<string, unknown>;
    fn(doc);
    const data = JSON.stringify(doc);
    if (new TextEncoder().encode(data).length > MAX_DOC_BYTES) return true; // 呼んだ側が大きすぎを知らせる
    const seq = this.nextSeq();
    this.db.prepare("UPDATE sync_docs SET seq = ?, data = ?, updated_at = ?, token_id = ? WHERE id = ?").run(seq, data, new Date(this.now()).toISOString(), tokenId, id);
    return true;
  }

  /** since より新しい文書を、版の順に返す。 */
  pull(userId: string, since: number, limit: number): { docs: PulledDoc[]; last: number; more: boolean } {
    const n = Math.max(1, Math.min(MAX_PULL_DOCS, Math.floor(limit) || MAX_PULL_DOCS));
    const rows = this.db.prepare("SELECT id, seq, deleted, data, updated_at FROM sync_docs WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?")
      .all(userId, since, n + 1) as unknown as DocRow[];
    const more = rows.length > n;
    const page = rows.slice(0, n);
    const docs = page.map((r) => ({
      id: r.id, seq: Number(r.seq), deleted: r.deleted === 1, updatedAt: r.updated_at,
      data: r.data === null ? null : JSON.parse(r.data),
    }));
    return { docs, last: docs.length ? docs[docs.length - 1].seq : since, more };
  }

  /** 保存している会議の数と大きさ（設定画面の表示用）。 */
  stats(userId: string): { meetings: number; bytes: number; seq: number } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(data)), 0) AS b FROM sync_docs WHERE deleted = 0 AND user_id = ?").get(userId) as { n: number; b: number };
    return { meetings: Number(r.n), bytes: Number(r.b), seq: this.currentSeq() };
  }
}
