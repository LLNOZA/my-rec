// アプリ（ブラウザ版・Mac アプリ）の設定画面から入れる、サーバーの設定（CONTRACTS.md 8.1）。
// 今は Recall の API キー・Webhook の署名用シークレット・リージョン。値は返さず、入っているかだけを返す。
// 環境変数（Cloudflare では wrangler secret）に値があれば、そちらを優先する。
import type { SqlDb } from "./sql.ts";

export const RECALL_REGIONS = ["us-west-2", "us-east-1", "eu-central-1", "ap-northeast-1"] as const;

export interface RecallSettings {
  apiKey: string | null;
  webhookSecret: string | null;
  region: string;
}

export interface ConfigView {
  /** OpenAI の API キー（Mac アプリの文字起こしで使う）が入っているか */
  openaiKeySet: boolean;
  /** Claude（Anthropic）の API キー（要約で使う）が入っているか */
  anthropicKeySet: boolean;
  recallKeySet: boolean;
  webhookSecretSet: boolean;
  region: string;
  /** 環境変数で決まっていて、画面からは変えられない項目 */
  fixedByEnv: ("recallApiKey" | "recallWebhookSecret" | "recallRegion")[];
  /** Recall の管理画面に登録する Webhook の URL */
  webhookUrl: string;
  /** 17.17 Google カレンダーと直接つなぐ：クライアント ID とシークレットが入っているか、Google Cloud に登録するリダイレクト URI */
  googleConfigured: boolean;
  googleClientId: string | null;
  googleRedirectUri: string;
  mode: "live" | "mock";
}

export interface ConfigInput {
  openaiApiKey?: string | null;
  anthropicApiKey?: string | null;
  recallApiKey?: string | null;
  recallWebhookSecret?: string | null;
  recallRegion?: string;
  googleClientId?: string | null;
  googleClientSecret?: string | null;
}

function get(db: SqlDb, key: string): string | null {
  const r = db.prepare("SELECT value FROM app_config WHERE key = ?").get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

function put(db: SqlDb, key: string, value: string | null, nowIso: string) {
  if (value === null || value === "") db.prepare("DELETE FROM app_config WHERE key = ?").run(key);
  else db.prepare("INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, value, nowIso);
}

/** 環境変数と画面の設定を合わせた、今の Recall の設定 */
export function recallSettings(db: SqlDb, env: { apiKey?: string | null; webhookSecret?: string | null; region?: string | null }): RecallSettings {
  return {
    apiKey: env.apiKey || get(db, "recall_api_key"),
    webhookSecret: env.webhookSecret || get(db, "recall_webhook_secret"),
    region: env.region || get(db, "recall_region") || "us-west-2",
  };
}

export function configView(db: SqlDb, env: { apiKey?: string | null; webhookSecret?: string | null; region?: string | null }, baseUrl: string, mode: "live" | "mock"): ConfigView {
  const s = recallSettings(db, env);
  const fixed: ConfigView["fixedByEnv"] = [];
  if (env.apiKey) fixed.push("recallApiKey");
  if (env.webhookSecret) fixed.push("recallWebhookSecret");
  if (env.region) fixed.push("recallRegion");
  const g = getGoogleCreds(db);
  return { openaiKeySet: !!getOpenaiKey(db), anthropicKeySet: !!getAnthropicKey(db), recallKeySet: !!s.apiKey, webhookSecretSet: !!s.webhookSecret, region: s.region, fixedByEnv: fixed, webhookUrl: `${baseUrl}/webhooks/recall`, mode, googleConfigured: !!g, googleClientId: g?.clientId ?? get(db, "google_client_id"), googleRedirectUri: `${baseUrl}/v1/google/callback` };
}

/** 入力を確かめて保存する。間違いは分かる言葉で返す */
export function saveConfig(db: SqlDb, input: ConfigInput, nowIso: string): string | null {
  if (input.recallRegion !== undefined && !(RECALL_REGIONS as readonly string[]).includes(input.recallRegion)) return "リージョンが正しくありません";
  if (typeof input.recallApiKey === "string" && input.recallApiKey.trim() && !/^[A-Za-z0-9_\-.]{16,200}$/.test(input.recallApiKey.trim())) return "API キーの形が正しくありません";
  if (typeof input.recallWebhookSecret === "string" && input.recallWebhookSecret.trim() && !/^whsec_[A-Za-z0-9+/=]{8,}$/.test(input.recallWebhookSecret.trim())) {
    return "Webhook のシークレットは whsec_ で始まる値です";
  }
  if (typeof input.openaiApiKey === "string" && input.openaiApiKey.trim() && !/^sk-[A-Za-z0-9_\-]{20,300}$/.test(input.openaiApiKey.trim())) {
    return "OpenAI の API キーは sk- で始まる値です";
  }
  if (typeof input.anthropicApiKey === "string" && input.anthropicApiKey.trim() && !/^sk-ant-[A-Za-z0-9_\-]{20,300}$/.test(input.anthropicApiKey.trim())) {
    return "Claude の API キーは sk-ant- で始まる値です";
  }
  if (typeof input.googleClientId === "string" && input.googleClientId.trim() && !/^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(input.googleClientId.trim())) {
    return "Google のクライアント ID は 〜.apps.googleusercontent.com で終わる値です";
  }
  if (typeof input.googleClientSecret === "string" && input.googleClientSecret.trim() && !/^[A-Za-z0-9_\-]{16,100}$/.test(input.googleClientSecret.trim())) {
    return "Google のクライアント シークレットの形が正しくありません";
  }
  if (input.googleClientId !== undefined) put(db, "google_client_id", input.googleClientId?.trim() || null, nowIso);
  if (input.googleClientSecret !== undefined) put(db, "google_client_secret", input.googleClientSecret?.trim() || null, nowIso);
  if (input.openaiApiKey !== undefined) put(db, "openai_api_key", input.openaiApiKey?.trim() || null, nowIso);
  if (input.anthropicApiKey !== undefined) put(db, "anthropic_api_key", input.anthropicApiKey?.trim() || null, nowIso);
  if (input.recallApiKey !== undefined) put(db, "recall_api_key", input.recallApiKey?.trim() || null, nowIso);
  if (input.recallWebhookSecret !== undefined) put(db, "recall_webhook_secret", input.recallWebhookSecret?.trim() || null, nowIso);
  if (input.recallRegion !== undefined) put(db, "recall_region", input.recallRegion, nowIso);
  return null;
}

export function getOpenaiKey(db: SqlDb): string | null {
  return get(db, "openai_api_key");
}

/** 17.17 Google の OAuth クライアント。両方そろっていれば使える。シークレットはサーバーの外には出さない */
export function getGoogleCreds(db: SqlDb): { clientId: string; clientSecret: string } | null {
  const clientId = get(db, "google_client_id");
  const clientSecret = get(db, "google_client_secret");
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** Claude（Anthropic）の API キー。要約に使う。サーバーの外には出さない */
export function getAnthropicKey(db: SqlDb): string | null {
  return get(db, "anthropic_api_key");
}

/** OpenAI のキーが使えるか確かめる（モデルの一覧を読む） */
export async function testOpenaiKey(key: string): Promise<{ ok: boolean; message: string }> {
  try {
    const r = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15000) });
    if (r.ok) return { ok: true, message: "OpenAI につながりました" };
    if (r.status === 401) return { ok: false, message: "OpenAI の API キーが正しくありません" };
    if (r.status === 429) return { ok: false, message: "OpenAI の利用上限に達しているか、支払い方法が未設定です" };
    return { ok: false, message: `OpenAI が ${r.status} を返しました` };
  } catch (e) {
    return { ok: false, message: `OpenAI につながりませんでした（${e instanceof Error ? e.message : String(e)}）` };
  }
}

/** ブラウザ版の文字起こし：区間の WAV を OpenAI に送って文字にする（キーはサーバーから出さない） */
export async function transcribeWithOpenai(
  key: string,
  wav: Uint8Array,
  language: string,
  model = "gpt-transcribe",
  /** 固有名詞のヒント（単語登録） */
  prompt: string | null = null,
): Promise<{ ok: true; text: string } | { ok: false; status: number; retryable: boolean; message: string; retryAfter: number | null }> {
  const form = new FormData();
  form.append("file", new Blob([wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "segment.wav");
  form.append("model", model);
  form.append("language", language);
  form.append("response_format", "json");
  if (prompt) form.append("prompt", prompt);
  let r: Response;
  try {
    r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(60000) });
  } catch (e) {
    return { ok: false, status: 0, retryable: true, message: `OpenAI につながりませんでした（${e instanceof Error ? e.message : String(e)}）`, retryAfter: null };
  }
  if (r.ok) {
    const v = (await r.json().catch(() => null)) as { text?: string } | null;
    return { ok: true, text: (v?.text ?? "").trim() };
  }
  const body = await r.text().catch(() => "");
  const ra = Number(r.headers.get("retry-after"));
  if (r.status === 401) return { ok: false, status: 401, retryable: false, message: "OpenAI の API キーが正しくありません", retryAfter: null };
  if (r.status === 429 && /insufficient_quota|billing/i.test(body)) return { ok: false, status: 429, retryable: false, message: "OpenAI の利用上限に達しているか、支払い方法が未設定です", retryAfter: null };
  if (r.status === 429 || r.status >= 500) return { ok: false, status: r.status, retryable: true, message: `OpenAI が混み合っています（${r.status}）`, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null };
  return { ok: false, status: r.status, retryable: false, message: `OpenAI が ${r.status} を返しました：${body.slice(0, 200)}`, retryAfter: null };
}
