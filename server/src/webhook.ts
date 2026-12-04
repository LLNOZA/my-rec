// Recall の Webhook 署名の検証（Svix 方式）。
// https://docs.recall.ai/docs/authenticating-requests-from-recallai
//   署名対象 = `${webhook-id}.${webhook-timestamp}.${生の本文}`
//   鍵 = whsec_ を外して base64 デコード、HMAC-SHA256、base64。ヘッダーは "v1,<sig>" を空白区切りで複数可。
//   2025-12-15 より前のアカウントは svix-id / svix-timestamp / svix-signature という名前で届く。
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

export const TIMESTAMP_TOLERANCE_SEC = 5 * 60;

function header(h: IncomingHttpHeaders, name: string): string | null {
  const v = h[name];
  return typeof v === "string" ? v : Array.isArray(v) ? v[0] ?? null : null;
}

export function webhookHeaders(h: IncomingHttpHeaders) {
  return {
    id: header(h, "webhook-id") ?? header(h, "svix-id"),
    timestamp: header(h, "webhook-timestamp") ?? header(h, "svix-timestamp"),
    signature: header(h, "webhook-signature") ?? header(h, "svix-signature"),
  };
}

/** fetch の Request（Cloudflare など）から読む。 */
export function webhookHeadersFromWeb(h: Headers) {
  return {
    id: h.get("webhook-id") ?? h.get("svix-id"),
    timestamp: h.get("webhook-timestamp") ?? h.get("svix-timestamp"),
    signature: h.get("webhook-signature") ?? h.get("svix-signature"),
  };
}

function secretKey(secret: string): Buffer {
  return Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
}

export function signWebhook(secret: string, id: string, timestamp: string, body: string): string {
  return "v1," + createHmac("sha256", secretKey(secret)).update(`${id}.${timestamp}.${body}`).digest("base64");
}

export function verifyWebhook(
  secret: string,
  hdr: { id: string | null; timestamp: string | null; signature: string | null },
  rawBody: string,
  nowMs: number = Date.now(),
): { ok: true } | { ok: false; reason: string } {
  if (!hdr.id || !hdr.timestamp || !hdr.signature) return { ok: false, reason: "署名ヘッダーがありません" };
  const ts = Number(hdr.timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "timestamp が不正です" };
  if (Math.abs(nowMs / 1000 - ts) > TIMESTAMP_TOLERANCE_SEC) return { ok: false, reason: "timestamp が古すぎます" };
  const expected = Buffer.from(signWebhook(secret, hdr.id, hdr.timestamp, rawBody).slice(3), "base64");
  for (const part of hdr.signature.split(" ")) {
    const [ver, sig] = part.split(",", 2);
    if (ver !== "v1" || !sig) continue;
    const got = Buffer.from(sig, "base64");
    if (got.length === expected.length && timingSafeEqual(got, expected)) return { ok: true };
  }
  return { ok: false, reason: "署名が一致しません" };
}
