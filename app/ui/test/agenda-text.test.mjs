import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Vite が補うローカルの拡張子を Node でも解決する。
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "./notesMarkdown" ? "./notesMarkdown.ts" : specifier, context);
  },
});
const { agendaLines } = await import("../src/agendaText.ts");
hooks.deregister();

test("画像だけの行を数えず、本文中の画像名や ID は共有しない", () => {
  const img = "![画像](myrec-prep:a0_Bc-12)";
  const md = [
    img, "## " + img, "- [ ] " + img, "- [x] **前**" + img + "**後**", "1. " + img + "期間",
    img + img, "https://example.org/a" + img, "```", img, "```",
  ].join("\n");
  assert.deepEqual(agendaLines(md), ["☑ 前後", "期間", "https://example.org/a"]);
});

test("旧入力欄の行頭記号を外し、改行や空白を整理して共有する", () => {
  assert.deepEqual(agendaLines("  予算確認\r\n　・決裁者　\n\n• 次回\r1、場所\n2）日程\n3.出席者"), [
    "予算確認", "決裁者", "次回", "場所", "日程", "出席者",
  ]);
});

test("年・価格・割合・単位などの数字で始まる議題をそのまま残す", () => {
  const lines = ["2026年度", "2027.01.01", "1,200円の見積", "10万円", "3.5%増", "-5%の理由", "2回目", "100"];
  assert.deepEqual(agendaLines(lines.join("\n")), lines);
});

test("見出し、引用、入れ子のリストは各1件、リスト内の折り返しは同じ1件", () => {
  const agenda = "## **予算**\n1. *提案*\n  - 費用\n    参考値\n2) ~~候補~~ と `例`\n> - 決定事項";
  assert.deepEqual(agendaLines(agenda), ["予算", "提案", "費用 参考値", "候補 と 例", "決定事項"]);
});

test("チェック状態を残し、空の項目と区切り線は数えない", () => {
  const agenda = "\n## \n---\n- \n1. \n- [ ] \n- [x]\n- [ ] **検討**\n  - [X] 承認済\n・\n-\n#\n> ";
  assert.deepEqual(agendaLines(agenda), ["☐ 検討", "☑ 承認済"]);
  assert.deepEqual(agendaLines(""), []);
  assert.deepEqual(agendaLines("・\n-\n+\n*\n1.\n[ ]\n☐"), []);
});

test("リンクの表示名と URL を残し、太字の切り替えや URL 直書きで重複しない", () => {
  const url = "https://example.org/plan?q=1";
  const agenda = `[今月の**計画**](${url})を確認\n- [${url}](${url})\n${url}`;
  assert.deepEqual(agendaLines(agenda), [`今月の計画（${url}）を確認`, url, url]);
});

test("コード内に書いた記号を本文の一部として扱う", () => {
  assert.deepEqual(agendaLines("`-a` オプション\n`#`\n```\n# 例\n\n- b\n```"), ["-a オプション", "#", "# 例", "- b"]);
});
