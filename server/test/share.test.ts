import { test } from "node:test";
import assert from "node:assert/strict";
import { mdToHtml, shareMarkdown } from "../src/share.ts";
import { setup } from "./helpers.ts";

test("共有ページの Markdown：見出し・箇条書き・番号・チェックを HTML に。タグは文字のまま", () => {
  const h = mdToHtml("# 題\n## 決定事項\n1. A（13:28）\n2. <b>B</b>\n\n- [ ] 宿題（自分）\n- 保留");
  assert.match(h, /<h2>題<\/h2>/);
  assert.match(h, /<ol>\n<li>A（13:28）<\/li>\n<li>&lt;b&gt;B&lt;\/b&gt;<\/li>\n<\/ol>/);
  assert.match(h, /<ul class="todo">\n<li><span class="box" aria-hidden="true">☐<\/span>宿題（自分）<\/li>/);
  assert.equal(shareMarkdown({ meeting: { title: "x" } }), null);
  assert.equal(shareMarkdown({ meeting: { title: "x" }, notes: "自分用のメモ" }), null, "メモしかなければ、何も出さない");
  // 17.85 宿題だけを手で書いた会議：前からある要約の文も残す
  const manual = shareMarkdown({ meeting: { title: "x" }, summary: "前の要約", summaryData: { manual: true, overview: "", todos: [{ text: "宿題", done: true }] } })!.md;
  assert.match(manual, /## 概要\n前の要約/);
  assert.match(manual, /- \[x\] 宿題/);
  assert.doesNotMatch(shareMarkdown({ meeting: { title: "x" }, summary: "要約", notes: "自分用のメモ" })!.md, /自分用/);
  assert.match(shareMarkdown({ meeting: { title: "x" }, summaryData: { overview: "概要", decisions: [{ text: "決めた" }], issues: [], todos: [] } })!.md, /## 決まったこと\n- 決めた/);
});

test("共有リンク：作る・読む（ログインなし）・止める。ほかの人の会議は作れない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const data = { v: 1, meeting: { id: "m1", title: "展示会", meetingUrl: null, startedAt: "2026-11-30T04:03:00.000Z", endedAt: null, status: "ended" }, runs: [], utterances: [{ id: "u1", speaker: "browser", startMs: 0, endMs: 1, text: "秘密の字幕", revision: 0 }], revisions: [], gaps: [], bot: null, minutes: { text: "# 展示会\n## 決定事項\n1. 4人で設営", data: {}, generatedAt: "x" } };
    assert.equal((await c.req("POST", "/v1/shares/m1", {})).status, 404);
    await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 0, deleted: false, data }] });
    const r = await c.req("POST", "/v1/shares/m1", {});
    assert.equal(r.status, 200);
    const u = new URL(r.json.url);
    assert.match(u.pathname, /^\/s\/[A-Za-z0-9_-]{20,}$/);
    assert.equal((await c.req("POST", "/v1/shares/m1", {})).json.url, r.json.url, "同じ会議は同じリンク");
    const page = await fetch(c.base + u.pathname);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /4人で設営/);
    assert.doesNotMatch(html, /秘密の字幕/);
    assert.equal(page.headers.get("x-robots-tag"), "noindex");
    assert.equal((await c.req("POST", "/v1/shares/m1", {}, c.otherUserToken())).status, 404);
    await c.req("DELETE", "/v1/shares/m1");
    assert.equal((await fetch(c.base + u.pathname)).status, 404);
    assert.equal((await c.req("GET", "/v1/shares/m1")).json.url, null);
  } finally { await c.close(); }
});
