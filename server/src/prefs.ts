// 17.41 ユーザーごとの設定（全端末で同じ）。いまはボットの名前だけ
import type { SqlDb } from "./sql.ts";
import { HttpError } from "./service.ts";

export const PREFS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS user_prefs (
    user_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
`;

export interface Prefs {
  /** 録音ボットの名前（まだ決めていなければ null） */
  botName: string | null;
  updatedAt: string | null;
}

export function getPrefs(db: SqlDb, userId: string): Prefs {
  const rows = db.prepare("SELECT key, value, updated_at FROM user_prefs WHERE user_id = ?").all(userId) as { key: string; value: string; updated_at: string }[];
  const bot = rows.find((r) => r.key === "botName");
  const updatedAt = rows.reduce<string | null>((a, r) => (!a || r.updated_at > a ? r.updated_at : a), null);
  return { botName: bot?.value ?? null, updatedAt };
}

export function putPrefs(db: SqlDb, userId: string, input: unknown, nowIso: string): Prefs {
  const b = (input ?? {}) as Record<string, unknown>;
  if ("botName" in b) {
    if (typeof b.botName !== "string" || !b.botName.trim()) throw new HttpError(400, "bad_request", "ボットの名前を入れてください");
    const v = b.botName.trim().slice(0, 100);
    db.prepare(
      "INSERT INTO user_prefs (user_id, key, value, updated_at) VALUES (?, 'botName', ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(userId, v, nowIso);
  }
  return getPrefs(db, userId);
}

/** 保存したボットの名前（なければ null）。端末が送ってきた名前より優先する（古い端末の名前で呼ばない） */
export function savedBotName(db: SqlDb, userId: string): string | null {
  const r = db.prepare("SELECT value FROM user_prefs WHERE user_id = ? AND key = 'botName'").get(userId) as { value: string } | undefined;
  return r?.value ?? null;
}
