import assert from "node:assert/strict";
import { test } from "node:test";
import { buildTermFixMessages, parseTermFixInput, termFixMock, termWord, validFixes } from "../src/termfix.ts";
import { setup } from "./helpers.ts";

test("POST /v1/term-fix：単語登録（サーバー分も合わせる）の言葉の聞き間違いを返す。キーがなければ 503", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, termFix: termFixMock });
  try {
    await c.req("PUT", "/v1/vocabulary", { terms: ["ミライ"] });
    const r = await c.req("POST", "/v1/term-fix", {
      terms: ["テアトル"],
      utterances: [
        { id: "u1", text: "てあとるさんの件ですが" },
        { id: "u2", text: "みらいの資料を送ります" },
        { id: "u3", text: "テアトルで決まりです" },
      ],
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.fixes, [
      { id: "u1", from: "てあとる", to: "テアトル" },
      { id: "u2", from: "みらい", to: "ミライ" },
    ]);
    assert.equal((await c.req("POST", "/v1/term-fix", { utterances: [] }, null)).status, 401);
    assert.equal((await c.req("POST", "/v1/term-fix", {})).status, 400);
  } finally {
    await c.close();
  }
  const c2 = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.equal((await c2.req("POST", "/v1/term-fix", { utterances: [{ id: "a", text: "x" }] })).status, 503);
  } finally {
    await c2.close();
  }
});

test("字幕の直し：答えを確かめる（字幕にない・用語集にない・同じ・すでに正しいものは捨てる）", () => {
  const input = parseTermFixInput({ terms: ["テアトル"], utterances: [{ id: "u1", text: "手当るさんと打ち合わせ" }, { id: "u2", text: "テアトルさん" }], learned: [{ from: "手当る", to: "テアトル" }] });
  const terms = ["テアトル"];
  const fixes = validFixes(input, terms, [
    { n: 1, from: "手当る", to: "テアトル" },
    { n: 1, from: "手当る", to: "テアトル" }, // 重複
    { n: 1, from: "出当たる", to: "テアトル" }, // 字幕にない
    { n: 1, from: "打ち合わせ", to: "会議" }, // 用語集にない
    { n: 2, from: "テアトル", to: "テアトル" }, // 同じ
    { n: 9, from: "x", to: "テアトル" }, // 番号がない
  ]);
  assert.deepEqual(fixes, [{ id: "u1", from: "手当る", to: "テアトル" }]);
  const m = buildTermFixMessages(input, terms);
  assert.match(m.user, /用語集：テアトル/);
  assert.doesNotMatch(m.user, /聞き間違いの例/);
  assert.match(m.user, /\[1\] 手当るさんと打ち合わせ/);
  assert.match(m.system, /迷ったら直さない/);
  assert.equal(termWord("手当る→テアトル"), "テアトル");
  assert.equal(termWord("テアトル"), "テアトル");
});

test("字幕の直し：登録語を別の登録語へ書き換えない", () => {
  const terms = ["駒田", "ドリームアーツ", "テアトル", "テアトル工房"];
  const input = parseTermFixInput({ terms, utterances: [{ id: "u1", text: "駒田さんの件" }, { id: "u2", text: "ドリームアーツの件" }, { id: "u3", text: "テアトルこうぼうの件" }] });
  assert.deepEqual(
    validFixes(input, terms, [
      { n: 1, from: "駒田", to: "ドリームアーツ" },
      { n: 1, from: "駒田さん", to: "ドリームアーツ" },
      { n: 2, from: "ドリームアーツ", to: "駒田" },
      { n: 3, from: "テアトルこうぼう", to: "テアトル工房" },
    ]),
    [{ id: "u3", from: "テアトルこうぼう", to: "テアトル工房" }],
  );
});
