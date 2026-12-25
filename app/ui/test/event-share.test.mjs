import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
function load(file, imports = {}) {
  const source = readFileSync(new URL("../src/" + file + ".ts", import.meta.url), "utf8");
  const exports = {};
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, require: key => imports[key] ?? {} });
  return exports;
}
const { eventShareText, locationHref } = load("eventShare", { "./format": load("format") });

// 手元の時刻で作る（どのタイムゾーンで流しても同じ結果になる）
const at = (y, m, d, h = 0, min = 0) => new Date(y, m - 1, d, h, min).toISOString();
const now = new Date(2026, 11, 22, 12);
const meet = "https://meet.google.com/abc-defg-hij";
const share = (fields = {}) => eventShareText({
  title: "週次定例", start: at(2026, 12, 24, 14), end: at(2026, 12, 24, 15), allDay: false,
  location: "", notes: "", url: null, attendees: [], ...fields,
}, now);
const when = fields => share(fields).split("\n")[1];

test("Meet の予定は題名・日時・URL・場所の 4 行", () => {
  assert.equal(share({ meet, location: "会議室A" }), `週次定例\n12/24（木）14:00〜15:00\nGoogle Meet：${meet}\n場所：会議室A`);
});
test("Zoom などは「会議 URL」で、パラメータを変えない", () => {
  const url = "https://zoom.example/j/123?pwd=a%20b.1&authuser=x";
  assert.equal(share({ url }), `週次定例\n12/24（木）14:00〜15:00\n会議 URL：${url}`);
});
test("URL・場所・題名がないとき、http(s) でない URL のとき", () => {
  assert.equal(share({ title: "" }), "（題名なし）\n12/24（木）14:00〜15:00");
  assert.equal(share({ url: "javascript:alert(1)" }), share());
  // 「今日の予定」の形（終日・場所・meet を持たない）
  assert.equal(eventShareText({ title: "定例", start: at(2026, 12, 24, 14), end: at(2026, 12, 24, 15), url: null }, now), "定例\n12/24（木）14:00〜15:00");
});
test("Meet の authuser だけを外す", () => {
  const line = url => share({ url }).split("\n")[2];
  assert.equal(line(`${meet}?authuser=me@example.test`), `Google Meet：${meet}`);
  assert.equal(line(`${meet}?hs=1&authuser=me%40example.test&pli=1#x`), `Google Meet：${meet}?hs=1&pli=1#x`);
});
test("日をまたぐ予定は両側に日付", () => {
  assert.equal(when({ start: at(2026, 12, 24, 23), end: at(2026, 12, 25, 1) }), "12/24（木）23:00〜12/25（金）01:00");
});
test("終日：end が翌日 0 時でも当日 23:59 でも、同じ日になる", () => {
  const day = (end) => when({ allDay: true, start: at(2026, 12, 24), end });
  assert.equal(day(at(2026, 12, 25)), "12/24（木）終日");
  assert.equal(day(at(2026, 12, 24, 23, 59)), "12/24（木）終日");
  assert.equal(day(at(2026, 12, 24)), "12/24（木）終日");
  assert.equal(day(at(2026, 12, 27)), "12/24（木）〜12/26（土）終日");
  assert.equal(day(at(2026, 12, 26, 23, 59)), "12/24（木）〜12/26（土）終日");
});
test("今年でない日付には年を付ける", () => {
  assert.equal(when({ start: at(2027, 1, 5, 10), end: at(2027, 1, 5, 11) }), "2027/1/5（火）10:00〜11:00");
  assert.equal(when({ start: at(2026, 12, 31, 23), end: at(2027, 1, 1, 1) }), "12/31（木）23:00〜2027/1/1（金）01:00");
});
test("場所に会議 URL が入っていれば、場所を出さない", () => {
  for (const location of [meet, `会議室A / ${meet}`, `${meet}?authuser=me@example.test`]) {
    assert.doesNotMatch(share({ meet, location }), /場所/);
  }
  assert.match(share({ location: "会議室A" }), /\n場所：会議室A$/);
});
test("参加者・説明は入れない", () => {
  const text = share({ meet, notes: "社外秘のメモ", attendees: [{ name: "山田", email: "guest@example.test" }] });
  assert.doesNotMatch(text, /山田|@|社外秘/);
});
test("場所は Google マップの検索、URL ならその URL を開く", () => {
  assert.equal(locationHref(" 東京都中央区八重洲1-5-20 A&B+C "), `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent("東京都中央区八重洲1-5-20 A&B+C")}`);
  assert.equal(locationHref("Zoom（https://example.zoom.us/j/1?pwd=a）"), "https://example.zoom.us/j/1?pwd=a");
  assert.match(locationHref("javascript:alert(1)"), /^https:\/\/www\.google\.com\/maps\//);
  for (const none of ["", "  ", null, undefined]) assert.equal(locationHref(none), undefined);
});
