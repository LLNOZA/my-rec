// 使い方: node scripts/smoke.ts <サーバーの URL> <端末トークン> [--bot]
// 置いたサーバーが動くかを確かめる：同期の読み書き、音声の置き場、（--bot なら）模擬ボットの流れと WebSocket。
// 同期の確認で作った会議は最後に消す。
import { WebSocket } from "ws";

const [base0, token, flag] = process.argv.slice(2);
if (!base0 || !token) {
  console.error("使い方: node scripts/smoke.ts <サーバーの URL> <端末トークン> [--bot]");
  process.exit(1);
}
const base = base0.replace(/\/+$/, "");
const H = { Authorization: `Bearer ${token}` };
let failed = 0;
const ok = (label: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "✔" : "✖"} ${label}${extra ? "  " + extra : ""}`);
  if (!cond) failed++;
};
async function j(method: string, path: string, body?: unknown) {
  const r = await fetch(base + path, { method, headers: { ...H, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: (r.headers.get("content-type") ?? "").includes("json") ? await r.json() : null };
}

ok("つながる（/healthz）", (await fetch(base + "/healthz")).ok);
const usage = await j("GET", "/v1/usage");
ok("トークンが有効（/v1/usage）", usage.status === 200, JSON.stringify(usage.json));
const stats = await j("GET", "/v1/sync/stats");
ok("同期が使える（/v1/sync/stats）", stats.status === 200, JSON.stringify(stats.json));

const id = "smoke" + Date.now();
const p = await j("POST", "/v1/sync/push", { docs: [{ id, baseSeq: 0, deleted: false, data: { v: 1, smoke: true } }] });
ok("同期の書き込み", p.status === 200 && p.json.results[0].ok === true, JSON.stringify(p.json));
const seq = p.json?.results?.[0]?.seq ?? 0;
const pulled = await j("GET", `/v1/sync/pull?since=${seq - 1}`);
ok("同期の読み出し", pulled.json?.docs?.some((d: any) => d.id === id && d.data?.smoke === true));

if (stats.json?.files) {
  const bytes = new Uint8Array(256 * 1024).map((_, i) => i % 251);
  const put = await fetch(`${base}/v1/files/meetings/${id}/smoke.m4a`, { method: "PUT", headers: H, body: bytes });
  ok("音声の保存（R2）", put.status === 200);
  const get = await fetch(`${base}/v1/files/meetings/${id}/smoke.m4a`, { headers: H });
  const back = new Uint8Array(await get.arrayBuffer());
  ok("音声の取り出し", get.status === 200 && back.length === bytes.length && back.every((b, i) => b === bytes[i]));
} else {
  console.log("- 音声の置き場（R2）は設定されていません。音声の同期は使えません");
}
const del = await j("POST", "/v1/sync/push", { docs: [{ id, baseSeq: seq, deleted: true }] });
ok("後片付け（削除）", del.json?.results?.[0]?.ok === true);
if (stats.json?.files) {
  const gone = await fetch(`${base}/v1/files/meetings/${id}/smoke.m4a`, { headers: H });
  ok("削除で音声も消える", gone.status === 404);
}

if (flag === "--bot") {
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/v1/events", { headers: H });
  const seen: string[] = [];
  ws.on("message", (d) => { const m = JSON.parse(String(d)); if (m.type === "bot") seen.push(m.bot.status); });
  await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  ok("WebSocket につながる", true);
  const b = await j("POST", "/v1/bots", { meetingId: id, meetingUrl: "https://meet.google.com/abc-defg-hij", botName: "smoke", chatMessage: null });
  ok("ボットを呼ぶ", b.status === 201, b.json?.status);
  const end = Date.now() + 30000;
  let bot: any = b.json;
  while (Date.now() < end && bot.status !== "done" && bot.status !== "failed") {
    await new Promise((r) => setTimeout(r, 500));
    bot = (await j("GET", `/v1/bots/${b.json.id}`)).json;
  }
  ok("模擬ボットが録音して終わる", bot.status === "done" && bot.audioReady === true, bot.status);
  ok("WebSocket で状態が届く", seen.includes("recording") && seen.includes("done"), seen.join(" → "));
  const audio = await fetch(`${base}/v1/bots/${b.json.id}/audio`, { headers: H });
  ok("ボットの録音を取り出せる", audio.status === 200 && (await audio.arrayBuffer()).byteLength > 44);
  ws.close();
}
console.log(failed ? `\n${failed} 件の確認に失敗しました` : "\nすべて確認できました");
process.exit(failed ? 1 : 0);
