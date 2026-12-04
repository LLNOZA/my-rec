import { test } from "node:test";
import assert from "node:assert/strict";
import { buildIssuesRequest, cleanIssues, issuesMock, minutesMock, minutesText, parseIssuesInput } from "../src/issues.ts";
import { setup } from "./helpers.ts";

const utts = Array.from({ length: 90 }, (_, i) => ({ ms: i * 10_000, speaker: i % 2 ? "相手" : "自分", text: `発言${i}。設営の人数について話します。` }));

test("論点：字幕を塊にし、終わった塊にキャッシュの印。前回の一覧と用語集を渡す", () => {
  const input = parseIssuesInput({ title: "展示会", startedAt: "2026-11-30T04:03:00.000Z", tzOffsetMin: 540, utterances: utts, previous: { purpose: "p", current: "i1", issues: [{ id: "i1", title: "設営の人数", status: "decided", summary: "4人", todos: [], open: "", at: "13:03", edited: true }] } });
  input.vocabulary = ["myrec"];
  const r = buildIssuesRequest(input);
  // 頭 + 3 塊（40・40・10 行）+ 終わり
  assert.equal(r.content.length, 5);
  assert.match(r.content[0].text, /用語集（この表記を使う）：myrec/);
  assert.match(r.content[1].text, /^13:03:00 自分：発言0/);
  assert.equal(r.content[2].cache_control?.type, "ephemeral");
  assert.equal(r.content[3].cache_control, undefined);
  assert.match(r.content[4].text, /前回の論点の一覧：\n\{"purpose":"p"/);
  assert.throws(() => parseIssuesInput({ utterances: [] }), /字幕がまだない/);
});

test("論点：形を整える（重なる id・空の名前・知らない状態・いまの論点）", () => {
  const s = cleanIssues({ purpose: "x", current: "zz", issues: [{ id: "a", title: "A", status: "weird" }, { id: "a", title: "B", status: "pending", at: "9:05" }, { id: "c", title: "" }] });
  assert.deepEqual(s.issues.map((i) => [i.id, i.title, i.status, i.at]), [["a", "A", "discussing", ""], ["ax", "B", "pending", "9:05"]]);
  assert.equal(s.current, "");
});

test("議事メモ：Markdown の文", () => {
  const t = minutesText({ purpose: "体制を決める", decisions: [{ text: "4人で設営", at: "13:28" }], todos: [{ text: "見積もりを出し直す", owner: "自分", due: "今日" }], topics: [{ title: "延長料金", status: "decided", body: "なしにする" }], pending: ["ノベルティ"], next: "" }, "展示会", "2026-11-30 13:03〜");
  assert.match(t, /^# 展示会\n2026-11-30 13:03〜/);
  assert.match(t, /1\. 4人で設営（13:28）/);
  assert.match(t, /- \[ \] 見積もりを出し直す（自分・今日）/);
  assert.match(t, /### 1\. 延長料金【決定】/);
});

test("POST /v1/issues・/v1/minutes：論点を育て、議事メモを返す。キーがなければ 503", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, issues: issuesMock, minutes: minutesMock });
  try {
    assert.equal((await c.req("POST", "/v1/issues", { utterances: [] })).status, 400);
    const a = await c.req("POST", "/v1/issues", { utterances: utts.slice(0, 5) });
    assert.equal(a.status, 200);
    assert.equal(a.json.issues.length, 1);
    const b = await c.req("POST", "/v1/issues", { utterances: utts.slice(0, 9), previous: a.json });
    assert.deepEqual(b.json.issues.map((i: any) => i.id), ["i1", "i2"]);
    assert.equal(b.json.current, "i2");
    const m = await c.req("POST", "/v1/minutes", { title: "展示会", utterances: utts.slice(0, 9), previous: b.json });
    assert.equal(m.status, 200);
    assert.equal(m.json.minutes.topics.length, 2);
    assert.match(m.json.text, /^# 展示会/);
  } finally { await c.close(); }
  const c2 = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.equal((await c2.req("POST", "/v1/issues", { utterances: utts })).status, 503);
  } finally { await c2.close(); }
});
