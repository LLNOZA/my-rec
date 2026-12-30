import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
const source = readFileSync(new URL("../src/captionFrame.ts", import.meta.url), "utf8");
const helpers = {};
runInNewContext(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
}).outputText, { exports: helpers });
const { captionParts, splitCaption, newerFrame } = helpers;

test("同じ世代で遅れたフレームや非表示前の字幕を復活させない", () => {
  const last = { epoch: 2, sequence: 3 };
  assert.equal(newerFrame(undefined, last), true);
  assert.equal(newerFrame(last, { epoch: 2, sequence: 4 }), true);
  assert.equal(newerFrame(last, last), false);
  assert.equal(newerFrame(last, { epoch: 2, sequence: 2 }), false);
  assert.equal(newerFrame(last, { epoch: 1, sequence: 999 }), false);
  assert.equal(newerFrame(last, { epoch: 3, sequence: 0 }), true);
  assert.equal(newerFrame(last, { epoch: 3, sequence: NaN }), false);
});

test("金額・日付・時刻・人数の途中で折り返さず、元の改行を保つ", () => {
  const text = "4月30日まで月額15,000円、11人目からは￥１，２００です。\nApril 30, 2027 at 5:00 p.m. for 10 people, $15,000.50";
  const parts = captionParts(text);
  assert.deepEqual(Array.from(parts.filter(x => x.unit), x => x.text),
    ["4月30日", "月額15,000円", "11人目", "￥１，２００", "April 30, 2027", "5:00 p.m.", "10 people", "$15,000.50"]);
  assert.equal(parts.map(x => x.text).join(""), text);
});

test("長文のページ分割後も文末や金額を落とさない", () => {
  const value = "お申し込みは2027年4月30日までです。\n初月は月額15,000円でご利用いただけます。";
  const text = value.repeat(8);
  const split = s => s.length > 35 ? splitCaption(s).flatMap(split) : [s];
  const parts = split(text);
  assert.equal(parts.join(""), text);
  for (const unit of ["2027年4月30日", "月額15,000円"]) {
    assert.equal(parts.join("|").split(unit).length - 1, 8);
  }
});
