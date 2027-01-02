import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const ts = createRequire(import.meta.url)("typescript");
const source = readFileSync(new URL("../src/eventPrepSave.ts", import.meta.url), "utf8");
const exports = {};
runInNewContext(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS },
}).outputText, { exports, setTimeout, clearTimeout });
const { prepKeys, loadEventPrep, createPrepSave, writePrep } = exports;
const turn = () => new Promise((resolve) => setImmediate(resolve));
const event = { id: "g:one", uid: "series", start: "2026-12-31T15:00:00+09:00", recurring: true };
const blank = { agenda: "", premises: "", files: [], updatedAt: null };

test("繰り返しの回、単発予定、共通IDなしで書き込み先を分ける", async () => {
  const keys = prepKeys(event);
  assert.equal(keys.write, "series|2026-12-31T06:00");
  assert.notEqual(prepKeys({ ...event, start: "2027-01-07T15:00:00+09:00" }).write, keys.write);
  assert.equal(prepKeys({ ...event, uid: null }).write, "id:g:one");
  const single = prepKeys({ ...event, recurring: false });
  const initial = await loadEventPrep(single, async () => ({ ...blank, key: single.read[0] }));
  assert.equal(initial.key, "series");
  const existing = await loadEventPrep(keys, async () => ({ ...blank, key: "series", updatedAt: event.start }));
  assert.equal(existing.key, "series");
});

test("読込失敗、応答不足、別の予定の応答では編集を始めず、再取得できる", async () => {
  const keys = prepKeys(event);
  await assert.rejects(loadEventPrep(keys, async () => { throw Error("offline"); }));
  await assert.rejects(loadEventPrep(keys, async () => ({})));
  await assert.rejects(loadEventPrep(keys, async () => ({ ...blank, key: "other" })));
  assert.equal((await loadEventPrep(keys, async () => blank)).key, keys.write);
});

test("閉じた時に最後の入力だけ一度保存し、同じ予定をすぐ開くと保存完了を待つ", async () => {
  const keys = prepKeys(event);
  const writes = [];
  let finish;
  const save = createPrepSave(() => {}, assert.fail);
  save.push(keys.write, async () => writes.push("古い入力"));
  save.push(keys.write, () => new Promise((done) => {
    writes.push("新しい入力");
    finish = done;
  }));
  save.flush();
  save.flush();
  const reopen = loadEventPrep(keys, async () => { writes.push("再取得"); return blank; });
  await loadEventPrep(prepKeys({ ...event, uid: "other" }), async () => blank);
  assert.deepEqual(writes, ["新しい入力"]);
  finish();
  await reopen;
  assert.deepEqual(writes, ["新しい入力", "再取得"]);
});

test("古い保存の成功を、新しい入力の保存済みとして扱わない", async () => {
  const states = [];
  const save = createPrepSave((s) => states.push(s), assert.fail);
  let finish;
  save.push("one", () => new Promise((done) => { finish = done; }));
  save.flush();
  await turn();
  save.push("one", async () => {});
  finish();
  await turn();
  assert.equal(states.at(-1), "dirty");
  save.flush();
  await turn();
  assert.deepEqual(states, ["dirty", "saving", "dirty", "saving", "saved"]);
});

test("資料とテキストを同じ予定ごとに順番に保存し、別予定は待たせない", async () => {
  const log = [];
  let finish;
  const first = writePrep("one", () => new Promise((done) => { finish = done; }));
  const second = writePrep("one", async () => log.push("one"));
  await writePrep("two", async () => log.push("two"));
  assert.deepEqual(log, ["two"]);
  finish();
  await Promise.all([first, second]);
  assert.deepEqual(log, ["two", "one"]);
});

test("失敗は保存済みと表示せず、閉じても再送せず、次の編集で保存できる", async () => {
  const states = [];
  const errors = [];
  const save = createPrepSave((s) => states.push(s), (e) => errors.push(e.message));
  save.push("one", async () => { throw Error("offline"); });
  save.flush();
  await turn();
  assert.equal(states.at(-1), "failed");
  save.flush();
  save.push("one", async () => {});
  save.flush();
  await turn();
  assert.deepEqual(errors, ["offline"]);
  assert.equal(states.at(-1), "saved");
});

test("予定の両欄だけを8,000文字に制限し、上限の案内と横並び用の操作を出す", () => {
  const require = createRequire(import.meta.url);
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const text = "あ".repeat(8000);
  const loaded = { ...blank, key: event.uid, agenda: text, premises: text };
  const view = {};
  const component = readFileSync(new URL("../src/components/Prep.tsx", import.meta.url), "utf8");
  runInNewContext(ts.transpileModule(component, {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, {
    exports: view,
    require: (name) => {
      if (name === "react") return { ...React, useState: (init) => React.useState(init === null ? loaded : init) };
      if (name.startsWith("react/")) return require(name);
      if (name === "../eventPrepSave") return exports;
      if (name === "../agendaText") return { agendaLines: text => text.split("\n").filter(Boolean) };
      if (name === "./MemoNotes") return {
        MemoEditor: ({ prepLabel, value, maxLength }) =>
          React.createElement("div", { role: "textbox", "aria-label": prepLabel, "data-limit": maxLength }, value),
      };
      if (name === "../format") return { hm: () => "" };
      return {};
    },
  });
  const render = (split) => renderToStaticMarkup(React.createElement(view.EventPrep, { event, panel: true, split }));
  const wide = render(true);
  assert.equal(wide.match(/data-limit="8000"/g)?.length, 2);
  for (const name of ["議題", "前提条件"]) assert.match(wide, new RegExp(`role="textbox" aria-label="${name}"`));
  assert.equal(wide.match(/8,000文字の上限/g)?.length, 2);
  assert.match(wide, /prep-save-state/);
  assert.doesNotMatch(wide, /閉じる/);
  assert.match(render(false), /閉じる/);
  const meeting = renderToStaticMarkup(React.createElement(view.PrepBox, { meetingId: "m", initial: loaded, defaultOpen: true }));
  assert.equal(meeting.match(/role="textbox"/g)?.length, 2);
  assert.doesNotMatch(meeting, /data-limit=|8,000文字の上限/i);
  const folded = renderToStaticMarkup(React.createElement(view.PrepBox, { meetingId: "m", initial: loaded, defaultOpen: false }));
  assert.doesNotMatch(folded, /role="textbox"/);
});

test("記録を始める前に、入力待ちと送信中の保存を待つ。通信が遅いときは待ち切らずに返る", async () => {
  const sent = [];
  let finish;
  const save = createPrepSave(() => {}, assert.fail);
  save.push("settle", () => new Promise((done) => { sent.push("入力待ち"); finish = done; }));
  let settled = false;
  const wait = exports.settlePreps(5000).then(() => { settled = true; });
  await turn();
  assert.deepEqual(sent, ["入力待ち"]);
  assert.equal(settled, false);
  finish();
  await wait;
  save.push("slow", () => new Promise((done) => { finish = done; }));
  await exports.settlePreps(10);
  finish();
  await exports.settlePreps(10);
});

test("予定の議題を会議へ足しても、会議に書いた分を消さず、二重にもしない", () => {
  const f = (id) => ({ id, name: id, size: 1, type: "text/plain", ai: true });
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const copied = { agenda: "- 宿題", premises: "前回の続き", files: [f("a")] };
  assert.deepEqual(plain(exports.mergePrep(null, copied)), copied);
  const once = plain(exports.mergePrep({ agenda: "- 会議で書いた", premises: "", files: [f("b")] }, copied));
  assert.deepEqual(once, { agenda: "- 宿題\n- 会議で書いた", premises: "前回の続き", files: [f("b"), f("a")] });
  assert.deepEqual(plain(exports.mergePrep(once, copied)), once);
});
