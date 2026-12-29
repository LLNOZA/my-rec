import { minutesMock } from "../src/issues.ts";
import { summarizeMock } from "../src/summary.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseKeptTodos, withKeptTodos } from "../src/keptTodos.ts";
import { minutesTextUnder } from "../src/issues.ts";
import { shareMarkdown } from "../src/share.ts";
import { setup } from "./helpers.ts";

test("触った宿題だけを受け取り、同じ文の新しい宿題は足さない", () => {
  const kept = parseKeptTodos({ keepTodos: [{ text: "見積もりを送る。", owner: "佐藤", due: "", done: true, touched: true }, { text: "触っていない" }, { touched: true }, null] });
  assert.deepEqual(kept, [{ text: "見積もりを送る。", owner: "佐藤", due: null, ms: null, done: true, touched: true }]);
  assert.deepEqual(withKeptTodos(kept, [{ text: "見積もりを 送る" }, { text: "新しい宿題" }], (t) => ({ text: t.text })).map((t) => t.text), ["見積もりを送る。", "新しい宿題"]);
  assert.deepEqual(parseKeptTodos({}), []);
  assert.deepEqual(parseKeptTodos({ keepTodos: "x" }), []);
});

test("議事メモの文：頭の行を残し、済んだ宿題は [x]", () => {
  const t = minutesTextUnder("# 定例\n2026/12/29\n\n## 目的\n古い", { purpose: "新しい", decisions: [], todos: [{ text: "a", owner: "自分", due: "金曜", done: true }, { text: "b", owner: "", due: "" }], topics: [], pending: [], next: "" });
  assert.equal(t, "# 定例\n2026/12/29\n\n## 目的\n新しい\n\n## 宿題\n- [x] a（自分・金曜）\n- [ ] b");
});

test("共有：宿題は済みが分かる形で出し、宿題だけを足した会議でも出る", () => {
  assert.match(shareMarkdown({ meeting: { title: "x" }, summaryData: { manual: true, overview: "", decisions: [], issues: [], todos: [{ text: "送る", owner: "自分", done: true }] } })!.md, /- \[x\] 送る（自分）/);
  assert.equal(shareMarkdown({ meeting: { title: "x" }, summaryData: { manual: true, todos: [] } }), null);
});

test("要約・議事メモを作り直しても、触った宿題が残る", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, minutes: minutesMock, summarize: summarizeMock });
  try {
    const keepTodos = [{ text: "自分で足した宿題", owner: "佐藤", done: true, touched: true }];
    const body = { title: "定例", startedAt: "2026-12-29T01:00:00Z", utterances: Array.from({ length: 12 }, (_, i) => ({ ms: i * 5000, speaker: i % 2 ? "自分" : "相手", text: `見積もりを来週の金曜までに送ることを決めました。その${i}` })), keepTodos };
    const m = await c.req("POST", "/v1/minutes", body);
    assert.equal(m.status, 200, JSON.stringify(m.json));
    assert.equal(m.json.minutes.todos[0].text, "自分で足した宿題");
    assert.match(m.json.text, /- \[x\] 自分で足した宿題（佐藤）/);
    const s = await c.req("POST", "/v1/summarize", body);
    assert.equal(s.status, 200, JSON.stringify(s.json));
    assert.equal(s.json.summary.todos[0].text, "自分で足した宿題");
    assert.match(s.json.text, /（済み）自分で足した宿題/);
  } finally { await c.close(); }
});
