// ユーザー管理（CONTRACTS.md 13章）。会議・同期・ボット・音声はユーザーごとに分ける。
// Recall と OpenAI のキー（app_config）はチームで共通で、管理者だけが変えられる。
// 以前の「パスワードだけ」のログイン（LOGIN_PASSWORD）と、ユーザーのない古いトークンは、管理者として扱う。
import { pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { SqlDb } from "./sql.ts";
import { HttpError } from "./service.ts";

export type Role = "admin" | "member";

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  createdAt: string;
  disabled: boolean;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  password_hash: string;
  created_at: string;
  disabled_at: string | null;
}

export const USERS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member',
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    disabled_at TEXT
  );
  CREATE TABLE IF NOT EXISTS speechmatics_keys (
    user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    api_key TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision TEXT NOT NULL,
    verified INTEGER CHECK(verified IN (0, 1)),
    check_id TEXT
  );
`;

/** 以前のパスワードだけのログインで入る管理者のメール欄（メールではない固定の名前） */
export const LEGACY_ADMIN_EMAIL = "admin";
const ITER = 100_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const h = pbkdf2Sync(pw, salt, ITER, 32, "sha256");
  return `pbkdf2$${ITER}$${salt.toString("base64")}$${h.toString("base64")}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [kind, iter, salt, hash] = stored.split("$");
  if (kind !== "pbkdf2" || !iter || !salt || !hash) return false;
  const n = Number(iter);
  if (!Number.isInteger(n) || n <= 0) return false;
  const want = Buffer.from(hash, "base64");
  const got = pbkdf2Sync(pw, Buffer.from(salt, "base64"), n, want.length, "sha256");
  return want.length === got.length && timingSafeEqual(want, got);
}

function toUser(r: UserRow): User {
  return { id: r.id, email: r.email, name: r.name, role: r.role === "admin" ? "admin" : "member", createdAt: r.created_at, disabled: r.disabled_at !== null };
}

/** 表と列を足す。何度呼んでもよい */
export function migrateUsers(db: SqlDb): void {
  db.exec(USERS_SCHEMA);
  for (const sql of [
    "ALTER TABLE tokens ADD COLUMN user_id TEXT",
    "ALTER TABLE sync_docs ADD COLUMN user_id TEXT",
    "ALTER TABLE bots ADD COLUMN user_id TEXT",
    "ALTER TABLE tokens ADD COLUMN last_used_at TEXT",
  ]) {
    try {
      db.exec(sql);
    } catch {
      /* もうある */
    }
  }
  db.exec("CREATE INDEX IF NOT EXISTS sync_docs_user_seq ON sync_docs(user_id, seq)");
  db.exec("CREATE INDEX IF NOT EXISTS bots_user ON bots(user_id)");
}

/**
 * 管理者を用意する（いなければ作る）。最初の管理者には、持ち主のないデータ（以前の版のもの）をすべて渡す。
 * loginPassword があれば、以前のパスワードだけのログインで入れる管理者にする。
 */
export function ensureAdmin(db: SqlDb, loginPassword: string | null, nowIso: string, adminEmail: string | null = null): string {
  // ADMIN_EMAIL があれば、以前の管理者（メール欄 admin）をそのメールのアカウントにする（データはそのまま）
  const want = adminEmail?.trim().toLowerCase() || null;
  if (want && EMAIL_RE.test(want) && !db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(want)) {
    db.prepare("UPDATE users SET email = ? WHERE email = ?").run(want, LEGACY_ADMIN_EMAIL);
  }
  let r = db.prepare("SELECT id FROM users WHERE email = ?").get(LEGACY_ADMIN_EMAIL) as { id: string } | undefined;
  if (!r) r = db.prepare("SELECT id FROM users WHERE role = 'admin' AND disabled_at IS NULL ORDER BY created_at LIMIT 1").get() as { id: string } | undefined;
  let id = r?.id;
  if (!id) {
    id = randomUUID();
    db.prepare("INSERT INTO users (id, email, name, role, password_hash, created_at) VALUES (?, ?, ?, 'admin', ?, ?)")
      .run(id, want && EMAIL_RE.test(want) ? want : LEGACY_ADMIN_EMAIL, "管理者", hashPassword(loginPassword ?? randomBytes(24).toString("base64")), nowIso);
  }
  for (const t of ["tokens", "sync_docs", "bots"]) db.prepare(`UPDATE ${t} SET user_id = ? WHERE user_id IS NULL`).run(id);
  return id;
}

export function getUser(db: SqlDb, id: string): User | null {
  const r = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  return r ? toUser(r) : null;
}

/** トークンの持ち主。持ち主のない古いトークンは管理者に渡す。止めたユーザーなら null */
export function userOfToken(db: SqlDb, tokenId: string, loginPassword: string | null, nowIso: string): User | null {
  const t = db.prepare("SELECT user_id FROM tokens WHERE id = ?").get(tokenId) as { user_id: string | null } | undefined;
  if (!t) return null;
  const uid = t.user_id ?? ensureAdmin(db, loginPassword, nowIso);
  const u = getUser(db, uid);
  return u && !u.disabled ? u : null;
}

/** メールとパスワードで確かめる。違えば null */
export function checkLogin(db: SqlDb, email: string, password: string): User | null {
  const r = db.prepare("SELECT * FROM users WHERE email = ? COLLATE NOCASE").get(email.trim()) as UserRow | undefined;
  if (!r) {
    // ないユーザーでも同じくらい時間をかける（いるかどうかを時間で知られないように）
    verifyPassword(password, `pbkdf2$${ITER}$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=`);
    return null;
  }
  if (!verifyPassword(password, r.password_hash) || r.disabled_at) return null;
  return toUser(r);
}

/** ID とパスワードで確かめる（メールなしの以前のログイン用） */
export function checkLoginById(db: SqlDb, id: string, password: string): User | null {
  const r = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
  if (!r || r.disabled_at || !verifyPassword(password, r.password_hash)) return null;
  return toUser(r);
}

export function listUsers(db: SqlDb): User[] {
  return (db.prepare("SELECT * FROM users ORDER BY created_at").all() as unknown as UserRow[]).map(toUser);
}

function checkPassword(pw: unknown): string {
  if (typeof pw !== "string" || pw.length < 8) throw new HttpError(400, "weak_password", "パスワードは 8 文字以上にしてください");
  if (pw.length > 200) throw new HttpError(400, "bad_request", "パスワードが長すぎます");
  return pw;
}

export function createUser(db: SqlDb, input: { email?: unknown; name?: unknown; password?: unknown; role?: unknown }, nowIso: string): User {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email) || email.length > 200) throw new HttpError(400, "bad_email", "メールアドレスが正しくありません");
  if (db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE").get(email)) throw new HttpError(409, "email_taken", "このメールアドレスのユーザーはもういます");
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim().slice(0, 100) : email.split("@")[0];
  const role: Role = input.role === "admin" ? "admin" : "member";
  const id = randomUUID();
  db.prepare("INSERT INTO users (id, email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(id, email, name, role, hashPassword(checkPassword(input.password)), nowIso);
  return getUser(db, id)!;
}

function activeAdmins(db: SqlDb): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled_at IS NULL").get() as { n: number }).n);
}

/** 管理者がユーザーを直す。自分を止めたり、最後の管理者を外したりはできない */
export function updateUser(
  db: SqlDb,
  actor: User,
  id: string,
  input: { name?: unknown; role?: unknown; password?: unknown; disabled?: unknown; email?: unknown },
  nowIso: string,
): User {
  const u = getUser(db, id);
  if (!u) throw new HttpError(404, "not_found", "ユーザーが見つかりません");
  const losesAdmin = u.role === "admin" && !u.disabled && (input.role === "member" || input.disabled === true);
  if (losesAdmin && id === actor.id) throw new HttpError(400, "self", "自分の管理者の権限は外せません。ほかの管理者に頼んでください");
  if (losesAdmin && activeAdmins(db) <= 1) throw new HttpError(400, "last_admin", "最後の管理者は外せません");
  if (typeof input.name === "string" && input.name.trim()) db.prepare("UPDATE users SET name = ? WHERE id = ?").run(input.name.trim().slice(0, 100), id);
  if (typeof input.email === "string" && input.email.trim().toLowerCase() !== u.email) {
    const email = input.email.trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, "bad_email", "メールアドレスが正しくありません");
    if (db.prepare("SELECT 1 FROM users WHERE email = ? COLLATE NOCASE AND id <> ?").get(email, id)) throw new HttpError(409, "email_taken", "このメールアドレスのユーザーはもういます");
    db.prepare("UPDATE users SET email = ? WHERE id = ?").run(email, id);
  }
  if (input.role === "admin" || input.role === "member") db.prepare("UPDATE users SET role = ? WHERE id = ?").run(input.role, id);
  if (input.password !== undefined) {
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(checkPassword(input.password)), id);
  }
  if (input.disabled === true && !u.disabled) {
    db.prepare("UPDATE users SET disabled_at = ? WHERE id = ?").run(nowIso, id);
    db.prepare("UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(nowIso, id);
  } else if (input.disabled === false) {
    db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").run(id);
  }
  return getUser(db, id)!;
}

/** 自分のパスワードを変える（今のパスワードが要る） */
export function changeOwnPassword(db: SqlDb, user: User, current: unknown, next: unknown): void {
  const r = db.prepare("SELECT password_hash FROM users WHERE id = ?").get(user.id) as { password_hash: string };
  if (typeof current !== "string" || !verifyPassword(current, r.password_hash)) throw new HttpError(400, "bad_password", "今のパスワードが違います");
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(checkPassword(next)), user.id);
}
