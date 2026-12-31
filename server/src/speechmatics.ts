// Speechmatics の長期キーは本人専用。同期対象や端末設定には含めず、Mac には短期キーだけを渡す。
import { randomUUID } from "node:crypto";
import { HttpError } from "./service.ts";
import type { SqlDb } from "./sql.ts";

const ENDPOINT = "https://mp.speechmatics.com/v1/jwts?type=rt";
const NOT_SET = "Speechmatics のAPIキーを登録してください。";
const REJECTED = "Speechmatics の認証に失敗しました。APIキーと利用権限を確認してください。";
const UNREACHABLE = "Speechmatics に接続できませんでした。通信状況を確認し、もう一度お試しください。";
const BUSY = "Speechmatics が混み合っています。少し待ってからもう一度お試しください。";
const CHANGED = "Speechmatics の設定が変わりました。もう一度お試しください。";
type Result = { ok: true; token: string } | { ok: false; code: "authentication_failed" | "unreachable" | "rate_limited"; message: string };

const badInput = () => new HttpError(400, "bad_request", "Speechmatics の入力を確認してください。");
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 音声や会議情報は送らない。認証エラー以外では登録キーの有効性を判定しない。 */
async function issue(fetcher: typeof fetch, key: string): Promise<Result> {
  try {
    const response = await fetcher(ENDPOINT, {
      // Cloudflare Workers は redirect: "error" を受け付けず、送信前に例外になる。3xx は下で失敗として扱う。
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", "Cache-Control": "no-store" },
      body: JSON.stringify({ ttl: 60 }),
    });
    if (response.status === 401 || response.status === 403) return { ok: false, code: "authentication_failed", message: REJECTED };
    if (response.status === 429) return { ok: false, code: "rate_limited", message: BUSY };
    if (response.ok) {
      const data: unknown = await response.json();
      const token = object(data) ? data.key_value : null;
      if (typeof token === "string" && /^[A-Za-z0-9._+/=-]{1,8192}$/.test(token) && token !== key) return { ok: true, token };
    }
  } catch {
    // エラー本文・リクエストヘッダー・例外は返却、記録しない。
  }
  return { ok: false, code: "unreachable", message: UNREACHABLE };
}

export class Speechmatics {
  private db: SqlDb;
  private now: () => number;
  private fetcher: typeof fetch;
  private recent: { uid: string; at: number; write: boolean }[] = [];

  constructor(db: SqlDb, now: () => number, fetcher: typeof fetch = fetch) {
    this.db = db;
    this.now = now;
    this.fetcher = fetcher;
  }

  // 設定変更と認証発行は別々に数える。複数の端末から使っても利用者単位で制限する。
  private limit(uid: string, write: boolean) {
    const now = this.now();
    this.recent = this.recent.filter(r => now - r.at < 60_000);
    const requests = this.recent.filter(r => r.write === write);
    if (requests.length >= 200 || requests.filter(r => r.uid === uid).length >= 20) {
      throw new HttpError(429, "rate_limited", "操作が続いています。1分ほど待ってください。");
    }
    this.recent.push({ uid, at: now, write });
  }

  status(uid: string) {
    const row = this.db.prepare("SELECT updated_at, verified FROM speechmatics_keys WHERE user_id = ?").get(uid) as
      { updated_at: string; verified: number | null } | undefined;
    return {
      configured: !!row, updatedAt: row?.updated_at ?? null,
      verified: row?.verified == null ? null : row.verified === 1,
    };
  }

  save(uid: string, body: unknown) {
    if (!object(body) || Object.keys(body).some(k => k !== "key" && k !== "onlyIfEmpty") ||
        (body.onlyIfEmpty !== undefined && typeof body.onlyIfEmpty !== "boolean")) throw badInput();
    const key = typeof body.key === "string" ? body.key.trim() : body.key;
    if (key === null && !body.onlyIfEmpty) {
      this.limit(uid, true);
      this.db.prepare("DELETE FROM speechmatics_keys WHERE user_id = ?").run(uid);
    } else {
      if (typeof key !== "string" || !/^[!-~]{1,2048}$/.test(key)) throw badInput();
      this.limit(uid, true);
      const old = this.status(uid).updatedAt;
      const at = new Date(Math.max(this.now(), old ? Date.parse(old) + 1 : 0)).toISOString();
      // Mac の既存キーの移行時は、確認後に別端末が登録していても上書きしない。
      const conflict = body.onlyIfEmpty ? "DO NOTHING" :
        "DO UPDATE SET api_key = excluded.api_key, updated_at = excluded.updated_at, revision = excluded.revision, verified = NULL, check_id = NULL";
      const r = this.db.prepare(`INSERT INTO speechmatics_keys(user_id, api_key, updated_at, revision) VALUES (?, ?, ?, ?)
        ON CONFLICT(user_id) ${conflict}`).run(uid, key, at, randomUUID());
      if (!Number(r.changes)) throw new HttpError(409, "already_configured", "Speechmatics のAPIキーはすでに登録されています。");
    }
    return this.status(uid);
  }

  /** /test は疎通結果だけを返し、/token だけが短期キーを返す。 */
  async request(uid: string, tokenId: string, body: unknown, forDevice: boolean) {
    if (!object(body) || Object.keys(body).length) throw badInput();
    const row = this.db.prepare("SELECT api_key, revision FROM speechmatics_keys WHERE user_id = ?").get(uid) as
      { api_key: string; revision: string } | undefined;
    if (!row) {
      if (forDevice) throw new HttpError(503, "not_configured", NOT_SET);
      return { ok: false, message: NOT_SET };
    }
    this.limit(uid, false);
    const checkId = randomUUID();
    this.db.prepare("UPDATE speechmatics_keys SET check_id = ? WHERE user_id = ? AND revision = ?").run(checkId, uid, row.revision);
    const result = await issue(this.fetcher, row.api_key);
    // 応答待ちのログアウト・無効化、削除後に同じキーを登録し直した場合も古い一時キーは渡さない。
    const active = this.db.prepare(`SELECT t.kind FROM tokens t JOIN users u ON t.user_id = u.id
      WHERE t.id = ? AND u.id = ? AND t.revoked_at IS NULL AND u.disabled_at IS NULL`).get(tokenId, uid) as { kind: string } | undefined;
    if (active?.kind !== "device" && (forDevice || active?.kind !== "web")) {
      throw new HttpError(401, "unauthorized", "もう一度ログインしてください。");
    }
    const current = this.db.prepare("SELECT check_id FROM speechmatics_keys WHERE user_id = ? AND revision = ?")
      .get(uid, row.revision) as { check_id: string } | undefined;
    // 同じキーの同時照会は後発の結果を優先する。マイクとブラウザの一時キーは双方とも必要。
    if (!current || (!forDevice && current.check_id !== checkId)) throw new HttpError(409, "configuration_changed", CHANGED);
    if (result.ok || result.code === "authentication_failed") {
      this.db.prepare("UPDATE speechmatics_keys SET verified = ? WHERE user_id = ? AND revision = ? AND check_id = ?")
        .run(result.ok ? 1 : 0, uid, row.revision, checkId);
    }
    if (!forDevice) return { ok: result.ok, message: result.ok ? "Speechmatics の認証を確認しました。" : result.message };
    if (!result.ok) {
      const status = result.code === "authentication_failed" ? 503 : result.code === "rate_limited" ? 429 : 502;
      throw new HttpError(status, result.code, result.message);
    }
    return { token: result.token };
  }
}
