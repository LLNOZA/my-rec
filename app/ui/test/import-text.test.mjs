import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const require = createRequire(import.meta.url);
const ts = require("typescript");
const src = readFileSync(new URL("../src/importText.ts", import.meta.url), "utf8");
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const { parseTranscript: parse } = await import(`data:text/javascript;base64,${Buffer.from(js).toString("base64")}`);
const brief = (p) => p.lines.map((l) => [l.startMs, l.endMs, l.speaker, l.text]);

test("SRT：myrec の書き出しと同じ形", () => {
  const p = parse("1\r\n00:00:01,000 --> 00:00:02,500\r\n自分：始めます。\r\n\r\n2\r\n01:00:03,000 --> 01:00:04,000\r\n自分：次の\r\n議題です。\r\n");
  assert.deepEqual(brief(p), [[1000, 2500, "自分", "始めます。"], [3_603_000, 3_604_000, "自分", "次の議題です。"]]);
  assert.equal(p.timed, true);
  assert.equal(p.clockStartMs, null);
});
test("WebVTT：話者のタグ・時のない時刻・空行なし", () => {
  const p = parse("WEBVTT\n\nNOTE x\n\n00:01.000 --> 00:02.000 align:start\n<v 山田 太郎>おはよう &amp; こんにちは</v>\n00:02.000 --> 00:03.000\n<v.x Sato>hello\nworld</v>");
  assert.deepEqual(brief(p), [[1000, 2000, "山田 太郎", "おはよう & こんにちは"], [2000, 3000, "Sato", "hello world"]]);
});
test("myrec のテキスト・Markdown：時計の時刻は会議の始まりからに直す", () => {
  const p = parse("[23:59:50] 自分：始めます。\n（中断 23:59:52–23:59:55）\n[00:00:10] 山田：どうぞ。\n");
  assert.deepEqual(brief(p), [[50_000, 51_500, "自分", "始めます。"], [70_000, 71_500, "山田", "どうぞ。"]]);
  assert.equal(p.clockStartMs, 86_340_000);
  const md = parse("# 週次\n\n- 日時：2026-11-27 14:02\n\n## 発言\n\n**[14:02:40] 自分**：始めます。\n\n**[14:02:50] ブラウザ音声**：はい。\n");
  assert.deepEqual(brief(md), [[40_000, 41_500, "自分", "始めます。"], [50_000, 51_500, "ブラウザ音声", "はい。"]]);
});
test("名前と時刻が見出しで、本文が次の行（Zoom・Teams・Meet）", () => {
  const want = [[5000, 6500, "山田 太郎", "おはようございます。"], [72_000, 73_800, "Sato", "よろしく お願いします。"]];
  for (const t of [
    "山田 太郎  0:05\nおはようございます。\n\nSato  1:12\nよろしく お願いします。\n",
    "00:00:05 山田 太郎\nおはようございます。\n\n00:01:12 Sato\nよろしく お願いします。\n",
    "[00:00:05] 山田 太郎：おはようございます。\n[00:01:12] Sato: よろしく お願いします。\n",
  ]) assert.deepEqual(brief(parse(t)), want);
});
test("時:分だけの時刻は、時計の時刻。同じ分が続いても重ねない", () => {
  const p = parse("14:02 始めます\n14:02 はい\n14:05 終わり");
  assert.deepEqual(p.lines.map((l) => l.startMs), [0, 1000, 180_000]);
  assert.equal(p.clockStartMs, (14 * 60 + 2) * 60_000);
});
test("時刻のない文：見当の時刻。1 度だけの「結論：」は名前にしない", () => {
  const p = parse("山田：進めます。\n佐藤：はい。\n結論：来週 10:30 に決める\n山田：以上。\n佐藤：どうも");
  assert.equal(p.timed, false);
  assert.deepEqual(p.speakers, ["山田", "佐藤"]);
  assert.equal(p.lines[2].text, "結論：来週 10:30 に決める");
  assert.equal(p.lines[2].speaker, null);
  assert.ok(p.lines.every((l, i) => l.endMs > l.startMs && (!i || l.startMs === p.lines[i - 1].endMs)));
  assert.equal(parse("https://example.com/a を見る\nhttps://example.com/b").speakers.length, 0);
  assert.deepEqual(parse("  \n").lines, []);
});
