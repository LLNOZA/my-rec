// Node で動かすときの DB を開く。表の定義などは store.ts。
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { SCHEMA, migrateStore } from "./store.ts";
import { GOOGLE_SCHEMA } from "./google.ts";
import { PREP_SCHEMA } from "./prep.ts";
import { BOOKING_SCHEMA } from "./booking.ts";
import { MCP_WRITE_SCHEMA } from "./mcpwrite.ts";
import { DIRECTORY_SCHEMA } from "./directory.ts";
import { PREFS_SCHEMA } from "./prefs.ts";
import { DRIVE_SCHEMA } from "./drive.ts";
export { SCHEMA, hashToken, issueToken, findTokenId, migrateStore, type BotRow } from "./store.ts";

export function openDb(path: string): DatabaseSync {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  db.exec(GOOGLE_SCHEMA);
  db.exec(PREP_SCHEMA);
  db.exec(BOOKING_SCHEMA);
  db.exec(MCP_WRITE_SCHEMA);
  db.exec(DIRECTORY_SCHEMA);
  db.exec(PREFS_SCHEMA);
  db.exec(DRIVE_SCHEMA);
  migrateStore(db);
  return db;
}

