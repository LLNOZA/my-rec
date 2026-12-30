import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const ts = createRequire(import.meta.url)("typescript");
async function load(file) {
  const source = readFileSync(new URL("../src/" + file + ".ts", import.meta.url), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.ESNext } }).outputText;
  return import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
}
const { notesToDoc, docToNotes, prepNotesToDoc, prepDocToNotes, stripPrepImages, parseInline, serializeInline, inlineToText } = await load("notesMarkdown");
const { NotesSaver, notesSaver, appendNote } = await load("notesSaver");
const again = (md) => docToNotes(notesToDoc(md));

test("準備欄の段落内で、画像の前後の太字・斜体・リンクを保つ", () => {
  const md = "**前**![画像](myrec-prep:a0_Bc-12)*後*![画像](myrec-prep:abcdefgh)[参照](https://example.org/a)";
  const doc = prepNotesToDoc(md);
  assert.deepEqual(doc.content[0].content, [
    { type: "text", text: "前", marks: [{ type: "bold" }] },
    { type: "prepImage", attrs: { id: "a0_Bc-12" } },
    { type: "text", text: "後", marks: [{ type: "italic" }] },
    { type: "prepImage", attrs: { id: "abcdefgh" } },
    { type: "text", text: "参照", marks: [{ type: "link", attrs: { href: "https://example.org/a" } }] },
  ]);
  assert.equal(prepDocToNotes(doc), md);
});

test("準備欄の見出し、引用、入れ子のリスト、チェック、改行、画像だけの行を保存して読み戻す", () => {
  const a = "![画像](myrec-prep:abcd_123)";
  const b = "![画像](myrec-prep:" + "b".repeat(40) + ")";
  const md = [
    "## 見出し" + a, "", a + b, "> 完了" + b, "- [x] " + a + " 確認", "  " + b + "続き",
    "  - " + b, "- [ ] 下書き" + a, "1. 番号" + b, "https://example.org/x" + a + "**前**" + b + "**後**",
  ].join("\n");
  const doc = prepNotesToDoc(md);
  assert.equal(JSON.stringify(doc).match(/"prepImage"/g).length, 11);
  assert.equal(prepDocToNotes(doc), md);
  assert.deepEqual(prepNotesToDoc(prepDocToNotes(doc)), doc);
});

test("準備欄でのみ内部参照を認識する。対象 ID の全出現または全画像を外せる", () => {
  const a = "![画像](myrec-prep:12345678)";
  const b = "![画像](myrec-prep:123456789)";
  const literal = [
    "![画像](https://example.org/img.png)", "![別名](myrec-prep:12345678)", "![画像](myrec-prep:1234567)",
    "![画像](myrec-prep:" + "x".repeat(41) + ")", "![画像](myrec-prep:1234567!)",
  ].join("\n");
  assert.deepEqual(prepNotesToDoc(literal), notesToDoc(literal));
  assert.equal(stripPrepImages(literal), literal);
  assert.equal(again(a), a);
  assert.deepEqual(notesToDoc(a).content[0].content, [{ type: "text", text: a }]);
  const md = "前" + a + b + "後\n" + a;
  assert.equal(stripPrepImages(md, "12345678"), "前" + b + "後\n");
  assert.equal(stripPrepImages(md, ".*"), md);
  assert.equal(stripPrepImages(md), "前後\n");
  const bad = { type: "prepImage", attrs: { id: "12345678)改行" } };
  assert.equal(prepDocToNotes({ type: "doc", content: [{ type: "paragraph", content: [bad] }] }), "");
});

test("昔のメモ（書式なし）は、1 文字も変わらない", () => {
  for (const s of [
    "",
    "・設営は4人",
    "見積もりを金曜までに\n\n\n次回は 1/20\n",
    "  字下げした行\n　全角の字下げ",
    "3*4*5=60、a_b_c、~100円、[確認中]、(仮)",
    "C:\\Users\\me\\docs と \\\\server\\share",
    "※ 注意 * 印だけ\n** 途中\n#タグ\n-10度\n2026.12.29",
    "https://example.com/a_b*c?x=1) と（https://example.com/日本）",
    "14:00 - 15:00 打ち合わせ",
    "| 列 | 列 |\n|---|---|",
    "（AI より 2026-12-29 01:00 UTC）\n- 宿題\n  - 担当は佐藤\n- [ ] 未完了\n- [x] 完了",
  ])
    assert.equal(again(s), s);
});

test("太字の中のリンクも、リンクになる", () => {
  const [n] = parseInline("**[お知らせ｜一覧](https://example.com/news/)**");
  assert.equal(n.text, "お知らせ｜一覧");
  assert.deepEqual(n.marks.map((m) => m.type), ["bold", "link"]);
  assert.equal(n.marks[1].attrs.href, "https://example.com/news/");
  assert.equal(again("**[お知らせ｜一覧](https://example.com/news/)**"), "**[お知らせ｜一覧](https://example.com/news/)**");
});

test("危ないリンク先は、文字のまま", () => {
  const s = "[押す](javascript:alert(1)) [x](data:text/html,1)";
  assert.deepEqual(parseInline(s), [{ type: "text", text: s }]);
  assert.equal(serializeInline([{ type: "text", text: "押す", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }]), "押す");
});

test("入れ子の箇条書き：種類が混ざっても、字下げが 2・4・タブでも読める", () => {
  const md = "- 自社サイト\n  - お知らせ\n    - [ ] 掲載する\n    - [x] ボタンを置く\n  - トップ\n1. 一\n   - 二\n2. 三";
  assert.equal(again(md), md);
  assert.equal(again("- a\n    - b\n        - c\n- d"), "- a\n  - b\n    - c\n- d");
  assert.equal(again("- a\n\t- b"), "- a\n  - b");
  const d = notesToDoc(md).content;
  assert.deepEqual(d.map((n) => n.type), ["bulletList", "orderedList"]);
  assert.equal(d[0].content[0].content[1].content[0].content[1].content[1].attrs.checked, true);
});

test("段落に打った記号は、見出しや箇条書きに化けない", () => {
  for (const t of ["# 見出しではない", "- 箇条書きではない", "1. 番号ではない", "> 引用ではない", "---", "***", "```", "**太字ではない**", "*斜体ではない*", "`コードではない`", "[文字](example)", "\\*", "  - 字下げ", "[x] a"]) {
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] };
    assert.deepEqual(notesToDoc(docToNotes(doc)), doc, t);
  }
});

test("でたらめに作った文書：文字は必ず残り、書いたものを読み直しても変わらない", () => {
  let seed = 7;
  const rnd = (n) => {
    let t = (seed = (seed + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const pick = (a) => a[rnd(a.length)];
  const words = ["会議", "abc", " ", "*", "**", "~~", "`", "[", "](", ")", "\\", "#", "- ", "1. ", "3", "。", "https://example.com/a", "　", "_", ">"];
  const plain = ["会議", "abc", "次回 1/20", "見積もり", "3 件"];
  const text = (w) => Array.from({ length: 1 + rnd(4) }, () => pick(w)).join("");
  const inline = (w) =>
    Array.from({ length: rnd(4) }, () => {
      const marks = [];
      for (const t of ["bold", "italic", "strike"]) if (!rnd(3)) marks.push({ type: t });
      if (!rnd(5)) marks.push({ type: "link", attrs: { href: pick(["https://example.com/x", "https://ja.example.org/a_(b)"]) } });
      return { type: "text", text: text(w), marks: rnd(8) ? marks : [{ type: "code" }] };
    });
  const para = (w) => ({ type: "paragraph", content: inline(w) });
  const list = (w, d) => {
    const type = pick(["bulletList", "orderedList", "taskList"]);
    return {
      type,
      ...(type === "orderedList" ? { attrs: { start: 1 + rnd(12) } } : {}),
      content: Array.from({ length: 1 + rnd(3) }, () => ({ type: type === "taskList" ? "taskItem" : "listItem", attrs: { checked: !rnd(2) }, content: [para(w), ...(d < 3 && !rnd(3) ? [list(w, d + 1)] : [])] })),
    };
  };
  const raw = (n) => n.text ?? (n.content ?? []).map(raw).join("");
  const styled = (n, k) => (n.text !== undefined ? ((n.marks ?? []).some((m) => m.type === k) && !(n.marks ?? []).some((m) => m.type === "code") ? n.text : "") : (n.content ?? []).map((c) => styled(c, k)).join(""));
  const count = (n, k) => (n.type === k ? 1 : 0) + (n.content ?? []).reduce((a, c) => a + count(c, k), 0);
  for (let i = 0; i < 6000; i++) {
    const w = i % 2 ? words : plain;
    const doc = { type: "doc", content: Array.from({ length: 1 + rnd(4) }, () => pick([() => para(w), () => list(w, 0), () => ({ type: "heading", attrs: { level: 1 + rnd(3) }, content: inline(w) }), () => ({ type: "blockquote", content: [para(w)] }), () => ({ type: "horizontalRule" })])()) };
    const md = docToNotes(doc);
    const back = notesToDoc(md);
    assert.deepEqual(notesToDoc(docToNotes(back)), back, "読み直して書いても同じ\n" + md);
    const squash = (s) => s.replace(/\s/g, "");
    assert.equal(squash(raw(back)), squash(raw(doc)), "文字が残る\n" + md);
    if (w === plain) for (const k of ["bold", "strike", "link"]) assert.equal(squash(styled(back, k)), squash(styled(doc, k)), k + "\n" + md);
    for (const k of ["listItem", "taskItem", "heading", "horizontalRule"]) assert.equal(count(back, k), count(doc, k), k + "\n" + md);
  }
});

test("貼り付け先に合わせた文にする", () => {
  assert.equal(inlineToText("**[表](https://e.com/a)** を ~~今日~~ 送る", "*", "~"), "*表（https://e.com/a）* を ~今日~ 送る");
  assert.equal(inlineToText("**決定** \\*注"), "決定 *注");
});

const tick = () => new Promise((r) => setImmediate(r));
test("保存：失敗は「失敗」と分かり、自動でやり直して最後の文が残る", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const got = [];
  let ng = 2;
  let told = 0;
  const s = new NotesSaver("", async (v) => {
    if (ng-- > 0) throw new Error("offline");
    got.push(v);
  });
  s.onError = () => told++;
  s.edit("a");
  assert.equal(s.state, "dirty");
  t.mock.timers.tick(800);
  await tick();
  assert.equal(s.state, "error");
  s.receive("ほかの端末");
  assert.equal(s.value, "a", "失敗中は、届いた文で上書きしない");
  t.mock.timers.tick(3000);
  await tick();
  assert.equal(s.state, "error");
  t.mock.timers.tick(10_000);
  await tick();
  assert.equal(s.state, "saved");
  assert.deepEqual(got, ["a"]);
  assert.equal(told, 1, "知らせるのは最初の 1 回だけ");
});

test("保存：保存中に打った続きを取りこぼさず、遅れて届いた古い文で戻さない", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const got = [];
  let done;
  const s = new NotesSaver("", (v) => (got.push(v), new Promise((r) => (done = r))));
  s.edit("a");
  t.mock.timers.tick(800);
  s.edit("ab");
  done();
  await tick();
  assert.equal(s.state, "dirty", "まだ保存していない続きがある");
  t.mock.timers.tick(800);
  done();
  await tick();
  assert.deepEqual(got, ["a", "ab"]);
  assert.equal(s.state, "saved");
  s.receive("a", true);
  assert.equal(s.value, "ab");
  s.receive("AI が足した", true);
  assert.equal(s.value, "AI が足した");
});

test("保存：画面が変わっても、保存し終えていない文を引き継ぐ", async () => {
  const w = async () => {};
  const a = notesSaver("m1", "前", w);
  a.edit("打ちかけ");
  assert.equal(notesSaver("m1", "前", w).value, "打ちかけ");
  await a.flush();
  assert.equal(notesSaver("m1", "新しい", w).value, "新しい");
});

test("AI の下書きを末尾に足し、足した所だけを戻せる", () => {
  const w = async () => {};
  assert.equal(appendNote("ai-none", "x"), null); // メモの欄を出していない
  const s = notesSaver("ai-1", "自分のメモ\n", w);
  const off = s.subscribe(() => {});
  const undo = appendNote("ai-1", "## まとめ\n- a\n");
  assert.equal(s.value, "自分のメモ\n\n## まとめ\n- a");
  undo();
  assert.equal(s.value, "自分のメモ\n");
  const undo2 = appendNote("ai-1", "- b");
  s.edit(`${s.value}\n\n続き`);
  undo2();
  assert.equal(s.value, "自分のメモ\n\n続き");
  assert.equal(appendNote("ai-1", "  "), null);
  s.flush();
  off();
});
