import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.ts";
import { extractText } from "../src/prep.ts";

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
