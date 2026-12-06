import { test } from "node:test";
import assert from "node:assert/strict";
import { assistMock, buildAssistRequest, cleanComments, parseAssistInput } from "../src/assist.ts";
import { setup } from "./helpers.ts";

const utts = Array.from({ length: 200 }, (_, i) => ({ ms: i * 5_000, speaker: i % 2 ? "相手" : "自分", text: `発言${i}。料金プランについて質問です。` }));

test("カンペ・ブレスト：事前の資料を先頭にしてキャッシュの印。字幕は直近だけ。これまでのコメントを渡す", () => {
  const input = parseAssistInput({ mode: "cue", title: "サポート", startedAt: "2026-12-06T01:00:00.000Z", tzOffsetMin: 540, utterances: utts, notes: "想定問答：解約は月末まで", previous: ["解約は月末まで"] });
  input.vocabulary = ["myrec"];
  const r = buildAssistRequest(input);
  assert.equal(r.content.length, 2);
  assert.equal(r.content[0].cache_control?.type, "ephemeral");
  assert.match(r.content[0].text, /想定問答：解約は月末まで/);
  assert.match(r.content[0].text, /用語集（この表記を使う）：myrec/);
  assert.doesNotMatch(r.content[1].text, /発言119。/, "古い字幕は渡さない");
  assert.match(r.content[1].text, /10:16 自分：発言199。|10:16 相手：発言199。/);
  assert.match(r.content[1].text, /- 解約は月末まで/);
  assert.match(r.system, /お客さまとの打ち合わせ/);
  assert.match(buildAssistRequest({ ...input, mode: "brainstorm" }).system, /ブレインストーミング/);
  assert.throws(() => parseAssistInput({ mode: "x", utterances: utts }), /cue か brainstorm/);
  assert.throws(() => parseAssistInput({ mode: "cue", utterances: [] }), /字幕がまだない/);
});

test("カンペ・ブレスト：答えの形を整える（知らない種類・空・4件目）", () => {
  const c = cleanComments({ comments: [{ kind: "weird", text: "A" }, { kind: "answer", text: "" }, { kind: "check", text: "B", detail: "d" }, { kind: "idea", text: "C" }, { kind: "idea", text: "D" }] });
  assert.deepEqual(c.map((x) => [x.kind, x.text]), [["idea", "A"], ["check", "B"], ["idea", "C"]]);
});

test("POST /v1/assist：コメントを返す。モードが違えば 400、キーがなければ 503", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, assist: assistMock });
  try {
    assert.equal((await c.req("POST", "/v1/assist", { mode: "x", utterances: utts.slice(0, 3) })).status, 400);
    const a = await c.req("POST", "/v1/assist", { mode: "brainstorm", utterances: utts.slice(0, 3) });
    assert.equal(a.status, 200);
    assert.match(a.json.comments[0].text, /（模擬）「発言2。/);
    assert.equal(a.json.comments[0].kind, "idea");
  } finally {
    await c.close();
  }
  const n = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.equal((await n.req("POST", "/v1/assist", { mode: "cue", utterances: utts.slice(0, 3) })).status, 503);
  } finally {
    await n.close();
  }
});
