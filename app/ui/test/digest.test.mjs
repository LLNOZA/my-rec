import assert from "node:assert/strict";
import { test } from "node:test";
import { changeTodos, editMinutes, hasSummary, minutesMarkdown, summaryPlain, todosOf, withTodos } from "../src/digest.ts";
import { neighbors, titleKey } from "../src/meetingChain.ts";

const NOW = "2026-12-29T02:00:00Z";
const data = { purpose: "目的", decisions: [{ text: "A", at: "13:28" }], todos: [{ text: "送る", owner: "佐藤", due: "金曜" }], topics: [{ title: "価格", status: "discussing", body: "本文" }], pending: ["保留"], next: "来週" };
const minutes = { data, text: "# 定例\n2026/12/29 10:00\n\n## 目的\n古い文", generatedAt: NOW, model: "m" };

test("議事メモを直すと、題名と日時の行を残して文も作り直す", () => {
  const m = editMinutes(minutes, { ...data, purpose: "新しい目的" });
  assert.ok(m.text.startsWith("# 定例\n2026/12/29 10:00\n\n## 目的\n新しい目的\n\n## 決定事項\n1. A（13:28）\n\n## 宿題\n- [ ] 送る（佐藤・金曜）"));
  assert.equal(m.edited, true);
  assert.equal(m.model, "m");
});

test("宿題は、議事メモがあれば議事メモに、なければ要約に書き戻す", () => {
  const done = (l) => l.map((t) => ({ ...t, done: true, touched: true }));
  const a = withTodos({ minutes, summaryData: null }, done, NOW);
  assert.equal(a.key, "minutes");
  assert.match(a.value.text, /- \[x\] 送る（佐藤・金曜）/);
  assert.equal(a.value.edited, undefined);
  const b = withTodos({}, (l) => [...l, { text: " 電話する ", touched: true }, { text: "  " }], NOW);
  assert.equal(b.key, "summaryData");
  assert.deepEqual(b.value.todos, [{ text: "電話する", owner: null, due: null, ms: null, touched: true }]);
  assert.equal(b.value.manual, true);
  assert.equal(hasSummary(b.value), false);
  assert.deepEqual(todosOf({ summaryData: b.value }).length, 1);
});

test("保存する項目：要約は文も揃える。宿題だけの入れ物では、もとからある要約の文を消さない", () => {
  const add = (l) => [...l, { text: "新", touched: true }];
  const real = { v: 1, overview: "概要", decisions: [], issues: [], todos: [], generatedAt: NOW, model: "m" };
  const a = changeTodos({ minutes: null, summaryData: real, summary: "概要" }, add, NOW);
  assert.deepEqual(a.writes.map(([k]) => k), ["summaryData", "summary"]);
  assert.equal(a.next.summary, "概要\n\n【次にやること】\n・新");
  const b = changeTodos({ minutes: null, summaryData: null, summary: "外から来た要約" }, add, NOW);
  assert.deepEqual(b.writes.map(([k]) => k), ["summaryData"]);
  assert.equal(b.next.summary, "外から来た要約");
  assert.deepEqual(changeTodos({ minutes, summaryData: real, summary: null }, add, NOW).writes.map(([k]) => k), ["minutes"]);
});

test("要約の文", () => {
  assert.equal(summaryPlain({ overview: "概要", decisions: [{ text: "決", ms: 1, tentative: true }], issues: [], todos: [{ text: "送る", owner: null, due: "金曜", ms: null, done: true }] }), "概要\n\n【決まったこと】\n・決（要確認）\n\n【次にやること】\n・（済み）送る（金曜）");
  assert.equal(minutesMarkdown({ purpose: "", decisions: [], todos: [], topics: [], pending: [], next: "" }, "# x"), "# x");
});

const m = (id, startedAt, title = "週次定例", extra = {}) => ({ id, title, startedAt, status: "ended", ...extra });

test("会議名の比べ方：日付と回数を除く。既定の名前は比べない", () => {
  assert.equal(titleKey("週次定例（12/29）"), titleKey("2026年12月22日 週次定例"));
  assert.equal(titleKey("A社 定例 第3回"), titleKey("A社定例　第4回"));
  assert.notEqual(titleKey("A社 定例"), titleKey("B社 定例"));
  for (const t of ["12/29 10:00 の会議", "", "無題", "会議", "2026/12/29"]) assert.equal(titleKey(t), "", t);
});

test("前回・次回：同じ予定を先に、なければ同じ名前。記録中・自分自身・外した予定は除く", () => {
  const me = m("me", "2026-12-15T01:00:00Z");
  const list = [
    me,
    m("t1", "2026-12-08T01:00:00Z"),
    m("t2", "2026-12-14T01:00:00Z"),
    m("ev", "2026-12-01T01:00:00Z", "別の名前", { calendarEvent: { uid: "u" } }),
    m("off", "2026-12-10T01:00:00Z", "別の名前", { calendarEvent: { uid: "u", detached: true } }),
    m("live", "2026-12-16T01:00:00Z", "週次定例", { status: "active" }),
    m("n1", "2026-12-22T01:00:00Z"),
    m("n2", "2026-12-29T01:00:00Z"),
  ];
  const a = neighbors(list, me, { uid: "u" });
  assert.deepEqual([a.prev.meeting.id, a.prev.by, a.next.meeting.id, a.next.by], ["ev", "event", "n1", "title"]);
  const b = neighbors(list, me, null);
  assert.deepEqual([b.prev.meeting.id, b.prev.by], ["t2", "title"]);
  assert.deepEqual(neighbors(list, m("x", "2026-12-15T01:00:00Z", "12/15 10:00 の会議")), { prev: null, next: null });
});
