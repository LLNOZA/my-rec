import assert from "node:assert/strict";
import { test } from "node:test";
import { askAllMock, buildAnswerMessages, buildPickMessages, indexText, type IndexEntry } from "../src/askall.ts";
import { setup } from "./helpers.ts";

const doc = (id: string, title: string, startedAt: string, extra: Record<string, unknown> = {}) => ({
  v: 1,
  meeting: { id, title, startedAt, endedAt: new Date(Date.parse(startedAt) + 30 * 60_000).toISOString(), status: "ended" },
  runs: [],
  utterances: [
    { id: `${id}-1`, speaker: "browser", startMs: 60_000, endMs: 62_000, text: `${title}の最初の発言です` },
    { id: `${id}-2`, speaker: "mic", startMs: 120_000, endMs: 122_000, text: "了解しました", hiddenReason: null },
  ],
  ...extra,
});

test("POST /v1/ask-all：目録から会議を選んで答え、根拠の会議を返す。質問がなければ 400、キーがなければ 503", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, askAll: askAllMock });
  try {
    assert.equal((await c.req("POST", "/v1/ask-all", { question: "" })).status, 400);
    await c.req("POST", "/v1/sync/push", {
      docs: [
        { id: "a1", baseSeq: 0, deleted: false, data: doc("a1", "ABC商事 山田様｜在庫の相談", "2026-11-20T01:00:00Z", { summaryData: { overview: "在庫管理の導入を相談", decisions: [], issues: [], todos: [] }, participants: [{ name: "山田", email: "yamada@abc-trading.example" }] }) },
        { id: "b1", baseSeq: 0, deleted: false, data: doc("b1", "社内定例｜週次", "2026-11-25T01:00:00Z") },
      ],
    });
    const r = await c.req("POST", "/v1/ask-all", { question: "ABC商事と何を話した？", tzOffsetMin: 540 });
    assert.equal(r.status, 200);
    assert.equal(r.json.meetings, 2);
    assert.deepEqual(r.json.sources.map((s: any) => s.meetingId), ["a1"]);
    assert.match(r.json.answer, /\[#1 10:01\]/);
    assert.equal((await c.req("POST", "/v1/ask-all", { question: "x" }, null)).status, 401);
  } finally {
    await c.close();
  }
  const c2 = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.equal((await c2.req("POST", "/v1/ask-all", { question: "x" })).status, 503);
  } finally {
    await c2.close();
  }
});

test("全会議の質問：目録はキャッシュする。答えには根拠の書き方と、詳しく読んだ会議を入れる", () => {
  const e: IndexEntry = { id: "a1", title: "ABC商事 山田様｜在庫の相談", startedAt: "2026-11-20T01:00:00Z", endedAt: "2026-11-20T01:30:00Z", people: ["山田"], gist: "在庫管理の導入を相談", utterances: 2 };
  assert.match(indexText([e], 540), /id=a1 \| 2026-11-20 10:00（30分） \| ABC商事 山田様｜在庫の相談 \| 参加者：山田 \| 在庫管理の導入を相談/);
  const input = { question: "決まったことは？", history: [], tzOffsetMin: 540 };
  const p = buildPickMessages(input, [e], "2026-12-01");
  assert.ok(p.content[0].cache_control);
  assert.match(p.system, /今日は 2026-12-01/);
  const a = buildAnswerMessages(input, [e], [{ n: 1, entry: e, summary: "在庫の話", minutes: null, notes: null, lines: [{ ms: 60_000, speaker: "相手", text: "在庫を減らしたい" }] }], "2026-12-01");
  const last = a.messages[a.messages.length - 1].content as any[];
  assert.ok(last[0].cache_control);
  assert.match(last[1].text, /\[#番号 13:28\]/);
  assert.match(last[1].text, /## #1 ABC商事 山田様｜在庫の相談\n日時：2026-11-20 10:00〜10:30/);
  assert.match(last[1].text, /\[10:01\] 相手：在庫を減らしたい/);
});
