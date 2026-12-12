import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const router = { href: ({ kind, id }) => `#/directory/${kind}/${id}` };
function load(name, imports = {}) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const exports = {};
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, {
    exports, require: (key) => key === "../router" ? router : imports[key] ?? require(key),
  });
  return exports;
}
const profile = load("DirectoryProfile");
const { DirectoryList } = load("DirectoryList", { "./DirectoryProfile": profile });
const person = {
  id: "p1", name: "試験 一郎", emails: ["one@example.test"], companyId: "c1",
  companyName: "青空商事", title: "部長", note: "次回は午後", meetings: 3,
  profile: { department: "広報", hobbies: "テニス", personality: "穏やか", phone: "03-1234-5678", line: "test_line", facebook: "fb_example" },
};
const company = {
  id: "c1", name: "青空商事", domains: ["aozora.test"], note: "納期を確認", meetings: 4, people: 3,
  profile: { industry: "卸売業", business: "食品の輸出", representative: "試験 太郎", address: "横浜市", website: "example.test", founded: "1980年" },
};
function render(kind, entries, options = {}) {
  return renderToStaticMarkup(React.createElement(DirectoryList, { kind, entries, empty: "空", ...options }));
}

test("人の一覧に役職・人となり・連絡先・メモと編集先が出る", () => {
  const html = render("person", [person]);
  for (const value of ["青空商事", "広報・部長", "テニス", "穏やか", "one@example.test", "03-1234-5678", "test_line", "fb_example", "次回は午後", "#/directory/person/p1"]) assert.ok(html.includes(value), value);
});
test("会社の一覧に業種・事業内容・代表者・所在地・メモと編集先が出る", () => {
  const html = render("company", [company]);
  for (const value of ["卸売業", "食品の輸出", "試験 太郎", "横浜市", "example.test", "納期を確認", "#/directory/company/c1"]) assert.ok(html.includes(value), value);
  assert.ok(!html.includes("1980年"));
  assert.ok(render("company", [company], { query: "１９８０　納期" }).includes("1980年"));
});
test("検索は各項目の表記ゆれ、複数語、会社なしの絞り込みに対応する", () => {
  const entries = [person, { ...person, name: "二郎", id: "p2", companyId: null, companyName: null }];
  assert.match(render("person", entries, { query: "てにす 0312345678 ＦＢ_example", noCompany: true }), /二郎/);
  assert.doesNotMatch(render("person", entries, { query: "午後", noCompany: true }), /一郎/);
  assert.match(render("person", entries, { query: "てにす 野球" }), /当てはまる人がいません/);
});
test("両方の一覧で登録できる全項目を表示でき、出典を開ける。値は文字列で表示する", () => {
  for (const [kind, record] of [["person", person], ["company", company]]) {
    const keys = profile.profileGroups[kind].flatMap(([, fields]) => Object.keys(fields));
    const field = kind === "person" ? "hobbies" : "industry";
    const entry = { ...record, note: "<img src=x>", profile: Object.fromEntries(keys.map(k => [k, `value-${k}!`])),
      profileMeta: { [field]: { source: "ai", meetingId: "m1" } } };
    const html = render(kind, [entry], { query: "value" });
    for (const key of keys) assert.ok(html.includes(`value-${key}!`), key);
    assert.match(html, /出典の会議を開く/);
    assert.match(html, /&lt;img src=x&gt;/);
    assert.doesNotMatch(html, /<img/);
  }
});
test("空のプロフィールやクリアした項目に架空の値を表示しない", () => {
  for (const fields of [undefined, { hobbies: "", personality: " " }]) {
    const html = render("person", [{ ...person, profile: fields }]);
    assert.match(html, /未登録/);
    assert.doesNotMatch(html, /趣味|人柄|undefined/);
  }
});
