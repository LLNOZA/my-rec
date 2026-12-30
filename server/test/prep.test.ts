import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.ts";
import { FsFileStore } from "../src/files-node.ts";
import { addPrepFile, extractText, getPrep, PREP_MAX_FILES, putPrepText } from "../src/prep.ts";

/** 試験用の ZIP（無圧縮）。Office の文書の形だけを作る */
function storedZip(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const n = enc.encode(name), d = enc.encode(text);
    const lh = new Uint8Array(30 + n.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(8, 0, true); lv.setUint32(18, d.length, true); lv.setUint32(22, d.length, true); lv.setUint16(26, n.length, true);
    lh.set(n, 30);
    const ch = new Uint8Array(46 + n.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(10, 0, true); cv.setUint32(20, d.length, true); cv.setUint32(24, d.length, true); cv.setUint16(28, n.length, true); cv.setUint32(42, offset, true);
    ch.set(n, 46);
    parts.push(lh, d); central.push(ch);
    offset += lh.length + d.length;
  }
  const cdSize = central.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, central.length, true); ev.setUint16(10, central.length, true); ev.setUint32(12, cdSize, true); ev.setUint32(16, offset, true);
  const all = [...parts, ...central, eocd];
  const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const a of all) { out.set(a, p); p += a.length; }
  return out;
}

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XdbYAAAAASUVORK5CYII=", "base64");
const docx = () => storedZip({ "word/document.xml": `<w:document><w:body><w:p><w:r><w:t>見積もり 300 万円</w:t></w:r></w:p><w:p><w:r><w:t>納期 &amp; 体制</w:t></w:r></w:p></w:body></w:document>` });

test("17.37 Word・PowerPoint・Excel から文字を取り出す", async () => {
  assert.equal(await extractText(DOCX, docx()), "見積もり 300 万円\n納期 & 体制");
  const pptx = storedZip({ "ppt/slides/slide2.xml": "<p:sld><a:p><a:r><a:t>二枚目</a:t></a:r></a:p></p:sld>", "ppt/slides/slide1.xml": "<p:sld><a:p><a:r><a:t>表紙</a:t></a:r></a:p></p:sld>" });
  assert.equal(await extractText("application/vnd.openxmlformats-officedocument.presentationml.presentation", pptx), "【スライド 1】\n表紙\n\n【スライド 2】\n二枚目");
  const xlsx = storedZip({
    "xl/workbook.xml": `<workbook><sheets><sheet name="予算" sheetId="1"/></sheets></workbook>`,
    "xl/sharedStrings.xml": "<sst><si><t>項目</t></si><si><t>金額</t></si></sst>",
    "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>開発</t></is></c><c r="B2"><v>3000000</v></c></row></sheetData></worksheet>`,
  });
  assert.equal(await extractText("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", xlsx), "【シート 予算】\n項目\t金額\n開発\t3000000");
});

test("17.37 予定の議題・前提は端末をまたいで同じ。繰り返しの回 → 予定全体の順に探す", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const key = encodeURIComponent("abc@google.com");
    assert.equal((await c.req("GET", `/v1/event-prep?key=${key}`)).json.updatedAt, null);
    const put = await c.req("PUT", `/v1/event-prep?key=${key}`, { agenda: "見積もり\n導入時期", premises: "予算 300 万", start: "2026-12-05T01:00:00.000Z" });
    assert.equal(put.status, 200);
    // 別の端末（同じユーザー）から読める
    const other = c.newToken("iPhone");
    const got = await c.req("GET", `/v1/event-prep?key=${encodeURIComponent("abc@google.com|2026-12-05T01:00")}&key=${key}`, undefined, other);
    assert.equal(got.json.agenda, "見積もり\n導入時期");
    assert.equal(got.json.key, "abc@google.com");
    // ほかのユーザーには見えない
    assert.equal((await c.req("GET", `/v1/event-prep?key=${key}`, undefined, c.otherUserToken())).json.agenda, "");
    assert.equal((await c.req("GET", "/v1/event-prep")).status, 400);
  } finally { await c.close(); }
});

test("17.37 資料を付ける・AI に渡すを切り替える・外す。ほかのユーザーは読めない", async () => {
  let seen: unknown[] | undefined;
  const c = await setup({ env: { RECALL_MODE: "mock" }, ask: async (_k, input) => { seen = input.attachments; return { ok: true, answer: "答え", model: "m" }; } });
  try {
    const key = encodeURIComponent("evt-1");
    const up = async (name: string, body: Uint8Array) =>
      fetch(`${c.base}/v1/event-prep/files?key=${key}&name=${encodeURIComponent(name)}`, { method: "POST", body: body as BodyInit, headers: { Authorization: `Bearer ${c.token}` } });
    const r1 = await up("提案書.docx", docx());
    assert.equal(r1.status, 201);
    const f1 = (await r1.json()).file;
    assert.equal(f1.type, DOCX);
    assert.equal(f1.text, true);
    assert.equal(f1.ai, true);
    const pdf = new TextEncoder().encode("%PDF-1.4\n%試験\n");
    const f2 = (await (await up("見積書.pdf", pdf)).json()).file;
    // 付けられない形
    assert.equal((await up("a.exe", new Uint8Array([1, 2, 3]))).status, 415);
    // 一覧
    const prep = (await c.req("GET", `/v1/event-prep?key=${key}`)).json;
    assert.deepEqual(prep.files.map((f: any) => f.name), ["提案書.docx", "見積書.pdf"]);
    // 開く（署名つき URL）
    const signed = await c.req("POST", "/v1/files-sign", { key: `preps/${(await c.req("GET", "/v1/me")).json.user.id}/${f2.id}` });
    assert.equal(signed.status, 200);
    assert.equal(await (await fetch(c.base + signed.json.url)).text(), "%PDF-1.4\n%試験\n");
    // 資料 ID だけで開く URL をもらえる（自分の資料だけ）
    const u2 = await c.req("POST", `/v1/prep-files/${f2.id}/url`);
    assert.equal(u2.status, 200);
    assert.equal(await (await fetch(c.base + u2.json.url)).text(), "%PDF-1.4\n%試験\n");
    assert.equal((await c.req("POST", `/v1/prep-files/${f2.id}/url`, undefined, c.otherUserToken("x2@example.com"))).status, 404);
    // ほかのユーザーは読めない
    const other = c.otherUserToken();
    const meId = (await c.req("GET", "/v1/me")).json.user.id;
    assert.equal((await c.req("POST", "/v1/files-sign", { key: `preps/${meId}/${f2.id}` }, other)).status, 404);
    assert.equal((await c.req("GET", `/v1/files/preps/${meId}/${f2.id}`, undefined, other)).status, 404);
    // AI に渡す：Word は取り出した文字、PDF はそのまま
    await c.req("POST", "/v1/ask", { title: "t", question: "予算は？", transcript: [{ speaker: "me", text: "こんにちは", startMs: 0 }], prepFiles: [{ id: f1.id, name: f1.name }, { id: f2.id, name: f2.name }] });
    const blocks = seen as any[];
    assert.ok(blocks.length >= 3);
    assert.equal(blocks[1].source.type, "text");
    assert.match(blocks[1].source.data, /見積もり 300 万円/);
    assert.equal(blocks[2].source.media_type, "application/pdf");
    assert.deepEqual(blocks[2].cache_control, { type: "ephemeral" });
    // ほかのユーザーの資料 ID を渡しても読めない（自分の置き場しか見ない）
    seen = undefined;
    await c.req("POST", "/v1/ask", { title: "t", question: "？", transcript: [{ speaker: "me", text: "x", startMs: 0 }], prepFiles: [f2.id] }, other);
    assert.equal((seen as any[] | undefined)?.length ?? 0, 0);
    // AI に渡さない・外す
    assert.equal((await c.req("PATCH", `/v1/event-prep/files/${f1.id}?key=${key}`, { ai: false })).json.files[0].ai, false);
    assert.deepEqual((await c.req("DELETE", `/v1/event-prep/files/${f1.id}?key=${key}`)).json.files.map((f: any) => f.name), ["見積書.pdf"]);
  } finally { await c.close(); }
});

test("本文の画像は追加した時点から AI 対象外にでき、本人だけが期限つき URL を発行できる", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, fakeClock: true });
  try {
    const key = encodeURIComponent("evt@example.com|2026-12-31T00:00");
    const upload = (flag: string) => fetch(`${c.base}/v1/event-prep/files?key=${key}&name=note.PNG${flag}`, {
      method: "POST", body: png, headers: { Authorization: `Bearer ${c.token}` },
    });
    assert.equal((await upload("&ai=off")).status, 400);
    assert.equal((await upload("&ai=true&ai=false")).status, 400);
    const response = await upload("&ai=false");
    assert.equal(response.status, 201);
    const { prep, file } = await response.json();
    assert.match(file.id, /^[A-Za-z0-9_-]{8,40}$/);
    assert.equal(file.ai, false);
    assert.equal(file.type, "image/png");
    assert.deepEqual(prep.files, [file]);
    const endpoint = `/v1/prep-files/${file.id}/url`;
    assert.equal((await c.req("POST", endpoint, undefined, null)).status, 401);
    assert.equal((await c.req("POST", endpoint, undefined, c.otherUserToken())).status, 404);
    const signed = await c.req("POST", endpoint, undefined, c.newToken("Mac"));
    assert.equal(signed.status, 200);
    assert.equal(signed.res.headers.get("cache-control"), "no-store");
    assert.ok(signed.json.url.startsWith("/v1/files/preps/"));
    const image = await fetch(c.base + signed.json.url);
    assert.equal(image.status, 200);
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    const saved = (await c.req("GET", `/v1/event-prep?key=${key}`)).json;
    assert.deepEqual(saved.files, [file]);
    assert.ok(!JSON.stringify(saved).includes("/v1/files/"));
    assert.equal((await c.req("GET", "/v1/event-prep?key=evt%40example.com")).json.files.length, 0);
    c.clock.t = Date.parse(signed.json.expiresAt) + 1000;
    assert.equal((await fetch(c.base + signed.json.url)).status, 403);
    // iPhone など、指定を省いた従来の追加は同じ画像でもオンのまま。
    assert.equal((await (await upload("")).json()).file.ai, true);
    assert.deepEqual((await c.req("GET", `/v1/event-prep?key=${key}`)).json.files.map((f: { ai: boolean }) => f.ai), [false, true]);
    const ref = `![画像](myrec-prep:${file.id})`;
    await c.req("PUT", `/v1/event-prep?key=${key}`, { agenda: "確認" + ref + ref, premises: ref + "社内用" });
    const removed = await c.req("DELETE", `/v1/event-prep/files/${file.id}?key=${key}`);
    assert.equal(removed.json.agenda, "確認");
    assert.equal(removed.json.premises, "社内用");
    assert.equal(removed.json.files.length, 1);
  } finally { await c.close(); }
});

test("会議の画像追加中の自動保存や同時に追加した画像を失わない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const db = c.app.db, files = new FsFileStore(c.config.filesDir!);
    const uid = (await c.req("GET", "/v1/me")).json.user.id, key = "m:sample";
    const uploads = ["first.png", "second.png"].map(name =>
      addPrepFile(db, files, uid, key, name, png, "2026-12-31T00:00:00.000Z", false));
    putPrepText(db, uid, key, { agenda: "確認する項目", premises: "社内用" }, "2026-12-31T00:00:01.000Z");
    await Promise.all(uploads);
    const saved = getPrep(db, uid, key);
    assert.equal(saved.agenda, "確認する項目");
    assert.equal(saved.premises, "社内用");
    assert.equal(saved.updatedAt, "2026-12-31T00:00:01.000Z");
    assert.deepEqual(saved.files.map(f => f.name).sort(), ["first.png", "second.png"]);
    assert.ok(saved.files.every(f => !f.ai));
    // 転送中に上限に達した場合も、登録できなかった画像は置き場に残さない。
    const extra = Array.from({ length: PREP_MAX_FILES - saved.files.length + 1 }, (_, n) =>
      addPrepFile(db, files, uid, key, `image-${n}.png`, png, "2026-12-31T00:00:02.000Z", false));
    const rejected = (await Promise.allSettled(extra)).filter(r => r.status === "rejected");
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.code, "too_many");
    const stored = await files.list(`preps/${uid}/`);
    const ids = getPrep(db, uid, key).files.map(f => f.id);
    assert.equal(ids.length, PREP_MAX_FILES);
    assert.deepEqual(stored.map(f => f.key).sort(), ids.map(id => `preps/${uid}/${id}`).sort());
  } finally { await c.close(); }
});
