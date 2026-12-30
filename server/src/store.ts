// 表の定義と端末トークン。Node でも Cloudflare でも使う（node:sqlite や node:fs には頼らない）。
import { LIVE_SCHEMA } from "./liveCache.ts";
import type { SqlDb } from "./sql.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { migrateUsers } from "./users.ts";

export interface BotRow {
  id: string;
  token_id: string;
  user_id: string | null;
  meeting_id: string;
  meeting_url: string;
  bot_name: string;
  recall_bot_id: string | null;
  status: string;
  recording_started_at: string | null;
  audio_ready: number;
  error: string | null;
  events_json: string;
  created_at: string;
  updated_at: string;
  last_live_event_at: string | null;
  waiting_since: string | null;
  in_call_at: string | null;
  ended_at: string | null;
  recall_done_at: string | null;
  media_deleted_at: string | null;
}

/** 表の定義。Node（node:sqlite）と Cloudflare（Durable Object の SQLite）で共通。 */
export const SCHEMA = `
    ${LIVE_SCHEMA}
    CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      revoked_at TEXT
    );
    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY,
      token_id TEXT NOT NULL REFERENCES tokens(id),
      meeting_id TEXT NOT NULL,
      meeting_url TEXT NOT NULL,
      bot_name TEXT NOT NULL,
      recall_bot_id TEXT UNIQUE,
      status TEXT NOT NULL,
      recording_started_at TEXT,
      audio_ready INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      events_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_live_event_at TEXT,
      waiting_since TEXT,
      in_call_at TEXT,
      ended_at TEXT,
      recall_done_at TEXT,
      media_deleted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS bots_token_meeting ON bots(token_id, meeting_id);
    CREATE INDEX IF NOT EXISTS bots_created ON bots(created_at);
    CREATE TABLE IF NOT EXISTS webhook_events (
      id TEXT PRIMARY KEY,
      event TEXT,
      received_at TEXT NOT NULL,
      body TEXT NOT NULL,
      processed_at TEXT,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS sync_docs (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      data TEXT,
      updated_at TEXT NOT NULL,
      token_id TEXT
    );
    CREATE INDEX IF NOT EXISTS sync_docs_seq ON sync_docs(seq);
    CREATE TABLE IF NOT EXISTS login_failures (
      at TEXT NOT NULL,
      ip TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS login_failures_at ON login_failures(at);
    CREATE TABLE IF NOT EXISTS app_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS translation_usage (
      day TEXT PRIMARY KEY,
      requests INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS counters (
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );
`;

export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** 新しい端末トークンを発行する。平文はこの戻り値だけで、DB にはハッシュだけを残す。 */
/** 表の追加の列（あとから足したもの）。何度呼んでもよい */
export function migrateStore(db: SqlDb): void {
  try {
    // device：Mac アプリなど（管理用の秘密で発行）、web：ブラウザ版のパスワードログインで発行
    db.exec("ALTER TABLE tokens ADD COLUMN kind TEXT NOT NULL DEFAULT 'device'");
  } catch {
    /* もうある */
  }
  try {
    // 17.38 MCP 用のトークンで書き込みも許すか
    db.exec("ALTER TABLE tokens ADD COLUMN can_write INTEGER NOT NULL DEFAULT 0");
  } catch {
    /* もうある */
  }
  // 17.67 予定を消せるようにしたとき、それまでに発行した MCP 用の URL にも書き込み（消すことも含む）を許す。1 度だけ
  if (!db.prepare("SELECT 1 FROM app_config WHERE key = 'migr:mcp-write-all'").get()) {
    db.prepare("UPDATE tokens SET can_write = 1 WHERE kind = 'mcp' AND revoked_at IS NULL").run();
    db.prepare("INSERT INTO app_config (key, value, updated_at) VALUES ('migr:mcp-write-all', '1', ?)").run(new Date().toISOString());
  }
  try {
    // 17.42 ログインの失敗を、アカウント（メール。パスワードだけなら #admin）ごとにも数える
    db.exec("ALTER TABLE login_failures ADD COLUMN account TEXT");
  } catch {
    /* もうある */
  }
  migrateUsers(db);
  // 17.43 会議の目録（一覧・検索用）・開始日時・大きさ。文書をまるごと読まずに一覧を作るため
  for (const col of ["meta TEXT", "started_at TEXT", "bytes INTEGER"]) {
    try {
      db.exec(`ALTER TABLE sync_docs ADD COLUMN ${col}`);
    } catch {
      /* もうある */
    }
  }
  // 開始日時と大きさは SQL だけで埋められる（JS に読み込まない）。目録は使うときに 1 件ずつ埋める（mcp.ts の ensureMeta）
  db.exec("UPDATE sync_docs SET started_at = json_extract(data, '$.meeting.startedAt'), bytes = LENGTH(data) WHERE started_at IS NULL AND data IS NOT NULL AND json_valid(data)");
  db.exec(`CREATE INDEX IF NOT EXISTS sync_docs_user_started ON sync_docs(user_id, started_at);
    CREATE INDEX IF NOT EXISTS sync_docs_user_updated ON sync_docs(user_id, updated_at);
    CREATE INDEX IF NOT EXISTS bots_meeting ON bots(meeting_id);
    CREATE INDEX IF NOT EXISTS bots_status ON bots(status);`);
  // 増え続ける表を片づける（Recall の通知の控えは 30 日、止めたトークンは 90 日）
  const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
  db.prepare("DELETE FROM webhook_events WHERE received_at < ?").run(ago(30));
  db.prepare("DELETE FROM tokens WHERE revoked_at IS NOT NULL AND revoked_at < ?").run(ago(90));
}

/** device：Mac アプリ、web：ブラウザ版、mcp：ほかの AI から会議を読むだけ（14章） */
export type TokenKind = "device" | "web" | "mcp";

/** userId を省くと持ち主なし（最初に使ったときに管理者のものになる） */
export function issueToken(db: SqlDb, name: string, kind: TokenKind = "device", userId: string | null = null): { id: string; token: string } {
  const token = "myrec_" + randomBytes(32).toString("base64url");
  const id = randomUUID();
  db.prepare("INSERT INTO tokens (id, name, token_hash, created_at, kind, user_id) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, name, hashToken(token), new Date().toISOString(), kind, userId);
  return { id, token };
}

export function tokenKind(db: SqlDb, id: string): TokenKind {
  const r = db.prepare("SELECT kind FROM tokens WHERE id = ?").get(id) as { kind: string } | undefined;
  return r?.kind === "web" ? "web" : r?.kind === "mcp" ? "mcp" : "device";
}

export function findTokenId(db: SqlDb, token: string): string | null {
  const row = db.prepare("SELECT id FROM tokens WHERE token_hash = ? AND revoked_at IS NULL")
    .get(hashToken(token)) as { id: string } | undefined;
  return row?.id ?? null;
}

/** トークンを使えなくする（ログアウト） */
export function revokeToken(db: SqlDb, tokenId: string, nowIso: string): void {
  db.prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(nowIso, tokenId);
}
