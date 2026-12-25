// 会議の音声ファイルの置き場（CONTRACTS.md 7.3）。Node はフォルダ、Cloudflare は R2。
import type { SqlDb } from "./sql.ts";

export interface StoredFile {
  body: ReadableStream<Uint8Array>;
  size: number | null;
  contentType: string;
}

/** 取り出す範囲（バイト）。再生位置を移すとき、ブラウザは Range で途中から取り出す */
export interface ByteRange {
  offset: number;
  length: number;
}

/** Range ヘッダー（"bytes=100-199"・"bytes=100-"・"bytes=-500"）を読む。1 範囲だけ扱う。ないときは null、満たせないときは "invalid" */
export function parseRange(header: string | null, size: number): ByteRange | null | "invalid" {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start: number;
  let end: number;
  if (!m[1]) {
    const n = Number(m[2]);
    if (n <= 0) return "invalid";
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || end < start) return "invalid";
  return { offset: start, length: end - start + 1 };
}

export interface FileStore {
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, size: number, contentType: string): Promise<void>;
  /** range があれば、その範囲だけを返す */
  get(key: string, range?: ByteRange): Promise<StoredFile | null>;
  /** あるか（大きさを返す）。 */
  head(key: string): Promise<number | null>;
  deletePrefix(prefix: string): Promise<number>;
  /** 1 つ消す（なければ何もしない） */
  delete(key: string): Promise<void>;
  /** prefix で始まるファイルと大きさ（録画を Drive に移すときに使う） */
  list(prefix: string): Promise<{ key: string; size: number }[]>;
}

/** 音声 1 ファイルの上限（3 時間の m4a でも収まる大きさ）。 */
export const MAX_FILE_BYTES = 500 * 1024 * 1024;

/** キーは meetings/<会議ID>/<ファイル名> または preps/<ユーザー>/<資料ID> の形だけを受け付ける。 */
export function validFileKey(key: string): boolean {
  // 17.37 予定の資料は preps/<ユーザー>/<資料 ID>
  return /^(meetings|preps)\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(key) && !key.includes("..");
}

export function meetingPrefix(meetingId: string): string {
  return `meetings/${meetingId}/`;
}

export function contentTypeOf(key: string): string {
  if (key.endsWith(".m4a")) return "audio/mp4";
  if (key.endsWith(".wav")) return "audio/wav";
  if (key.endsWith(".mp3")) return "audio/mpeg";
  if (key.endsWith(".webm")) return "audio/webm";
  if (key.endsWith(".mp4")) return "video/mp4";
  if (key.endsWith(".jpg") || key.endsWith(".jpeg")) return "image/jpeg";
  if (key.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

/**
 * 会議の音声ファイルに触れてよいか。会議の文書かボットがこのユーザーのものなら読める。
 * まだ誰の会議でもなければ（文書を送る前に音声を先に送るため）書き込みと有無の確認だけ許す。
 */
export function fileAccess(db: SqlDb, userId: string, key: string): "owner" | "unclaimed" | "other" {
  // 17.37 予定の資料は、置き場の名前のユーザーだけ
  if (key.startsWith("preps/")) return key.split("/")[1] === userId ? "owner" : "other";
  const meetingId = key.split("/")[1];
  const doc = db.prepare("SELECT user_id FROM sync_docs WHERE id = ?").get(meetingId) as { user_id: string | null } | undefined;
  if (doc && doc.user_id) return doc.user_id === userId ? "owner" : "other";
  const bots = db.prepare("SELECT DISTINCT user_id FROM bots WHERE meeting_id = ? AND user_id IS NOT NULL").all(meetingId) as { user_id: string }[];
  if (bots.length) return bots.some((b) => b.user_id === userId) ? "owner" : "other";
  return "unclaimed";
}
