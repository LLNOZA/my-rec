import { test } from "node:test";
import assert from "node:assert/strict";
import { norm, terms } from "../src/searchText.ts";

test("検索の文字の正規化：全角・半角、カタカナ・ひらがな、大文字・小文字をそろえる", () => {
  assert.equal(norm("ＡＩ"), "ai");
  assert.equal(norm("ｱｲﾃｨｰ"), "あいてぃー");
  assert.equal(norm("ミーティング"), "みーてぃんぐ");
  assert.equal(norm("ﾐｰﾃｨﾝｸﾞ"), "みーてぃんぐ");
  assert.equal(norm("Google　Meet"), "google meet");
  assert.deepEqual(terms("A社　見積 "), ["a社", "見積"]);
});
