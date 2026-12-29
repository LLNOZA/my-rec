// 通しのテスト（myrecUITests）が前提にする会議を、手元の mock サーバーに入れる。
//   node ios/seed-mock.mjs http://localhost:8791 local-dev-pass
import { deflateSync } from "node:zlib";
const [base, password] = process.argv.slice(2);
const call = async (method, path, body, token, raw) => {
  const r = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(raw ? {} : { "Content-Type": "application/json" }) }, body: raw ?? JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} ${r.status} ${await r.text()}`);
  return r.json();
};
const { token } = await call("POST", "/v1/login", { password, client: "web", name: "seed" });
const day = Date.now() - 86_400_000;
const doc = (id, title, texts, extra = {}) => ({
  id, baseSeq: 0,
  data: {
    v: 1, meeting: { id, title, meetingUrl: null, startedAt: new Date(day).toISOString(), endedAt: new Date(day + 600_000).toISOString(), status: "ended" },
    runs: [], revisions: [], gaps: [], bot: null, ...extra,
    utterances: texts.map((text, i) => ({ id: `${id}-u${i}`, speaker: i % 2 ? "browser" : "me", startMs: i * 5000, endMs: i * 5000 + 4000, text, engine: "openai", finalizedAt: new Date(day).toISOString(), revision: 0, hiddenReason: null })),
  },
});
// 120×80 の 1 色の PNG
const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; } return ~c >>> 0; };
const chunk = (t, d) => { const n = Buffer.alloc(4), b = Buffer.concat([Buffer.from(t), d]), c = Buffer.alloc(4); n.writeUInt32BE(d.length); c.writeUInt32BE(crc(b)); return Buffer.concat([n, b, c]); };
const png = (r, g, b) => { const h = Buffer.alloc(13); h.writeUInt32BE(120, 0); h.writeUInt32BE(80, 4); h.set([8, 2, 0, 0, 0], 8); const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(120).fill([r, g, b]).flat())]); return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", h), chunk("IDAT", deflateSync(Buffer.concat(Array(80).fill(row)))), chunk("IEND", Buffer.alloc(0))]); };
const caps = [["a", 5000, [40, 110, 200]], ["b", 9000, [220, 120, 40]]];
for (const [n, , c] of caps) await call("PUT", `/v1/files/meetings/seed-captures/cap-${n}.png`, null, token, png(...c));
const { results } = await call("POST", "/v1/sync/push", { docs: [
  doc("seed-weekly", "週次の定例（Mac で録った会議）", ["では始めます。", "はい。iPhone アプリの土台ができました。", "次は録音ボットを試しましょう。"]),
  doc("seed-abc", "ABC商事 山田様｜新サービスのご提案", ["在庫管理の件でご相談です。", "見積もりを来週お送りします。"], {
    summary: "在庫管理の導入を相談した。見積もりを来週送る。",
    minutes: { data: { purpose: "在庫管理の導入の相談", decisions: [], todos: [{ text: "見積もりを送る", owner: "自分", due: "来週" }], topics: [], pending: [], next: "" }, text: "# ABC商事 山田様｜新サービスのご提案\n\n## 目的\n在庫管理の導入の相談\n\n## 宿題\n- [ ] 見積もりを送る（自分・来週）", generatedAt: new Date(day).toISOString(), model: "mock" },
  }),
  doc("seed-captures", "画像のある会議", ["画面を共有します。", "見えています。"], { captures: caps.map(([n, ms]) => ({ id: n, ms, file: `cap-${n}.png`, width: 120, height: 80, source: "テスト", uploaded: true })) }),
] }, token);
console.log(results.map((r) => `${r.id} ${r.ok ? "OK" : r.reason}`).join("\n"));
if (results.some((r) => !r.ok && r.reason !== "conflict")) process.exit(1);
