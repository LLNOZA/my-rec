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
const { draftPlan, mergeSaved } = load("eventDraft");
const { copyOfEvent } = load("eventCopy");

const guest = { name: "山田", email: "guest@example.test" };
const draft = (fields = {}) => ({
  id: "", calendarId: "g:a|cal", title: "定例", start: "2026-12-24T05:00:00.000Z", end: "2026-12-24T06:00:00.000Z", allDay: false,
  location: "", notes: "", url: null, attendees: [], organizerIsSelf: true, recurring: false, writable: true, ...fields,
});
const plan = (fields, state = {}) => draftPlan(draft(fields), { composing: false, failed: false, ...state });
// 画面と同じ比べ方（直した所があれば自動保存が続ける）
const dirty = (e, base) => JSON.stringify(e) !== JSON.stringify(base);

test("題名があり、終わりが始まりより後なら自動で作る", () => {
  assert.equal(plan(), "auto");
  assert.equal(plan({ calendarId: "mac-cal" }), "auto");
});
test("題名が空・空白だけなら作らない（失敗したあとでも）", () => {
  assert.equal(plan({ title: "" }), "empty");
  assert.equal(plan({ title: " 　" }), "empty");
  assert.equal(plan({ title: "" }, { failed: true }), "empty");
});
test("終わりが始まりより後でなければ作らない", () => {
  assert.equal(plan({ end: draft().start }), "time");
  assert.equal(plan({ end: "" }), "time");
});
test("変換中は待ち、確定したら作る", () => {
  assert.equal(plan({}, { composing: true }), "wait");
  assert.equal(plan({}, { composing: false }), "auto");
});
test("自分以外のゲストがいる Google の予定は、変換中でも自動で作らず聞く", () => {
  assert.equal(plan({ attendees: [guest] }), "ask");
  assert.equal(plan({ attendees: [guest] }, { composing: true }), "ask");
  assert.equal(plan({ attendees: [{ ...guest, self: true }] }), "auto");
  // Mac の予定は招待を送らない
  assert.equal(plan({ calendarId: "mac-cal", attendees: [guest] }), "auto");
});
test("失敗したら、直しても自動では作り直さない", () => {
  assert.equal(plan({}, { failed: true }), "failed");
  assert.equal(plan({ title: "直した題名" }, { failed: true }), "failed");
  assert.equal(plan({ attendees: [guest] }, { failed: true }), "failed");
});
test("何も直していない複製も自動で作る。ゲストがいれば聞く", () => {
  const cals = [{ id: "g:a|cal", writable: true }];
  const at = new Date("2026-12-25T05:00:00Z");
  const copy = attendees => copyOfEvent(draft({ id: "g:a|cal|1", attendees }), at, cals);
  const state = { composing: false, failed: false };
  assert.equal(draftPlan(copy([{ ...guest, self: true }]), state), "auto");
  assert.equal(draftPlan(copy([guest]), state), "ask");
});

const saved = {
  id: "g:a|cal|new", calendarId: "g:a|cal", title: "定例", start: "2026-12-24T05:00:00Z", end: "2026-12-24T06:00:00Z", allDay: false,
  location: "", notes: "", url: "https://meet.google.com/abc-defg-hij", meet: "https://meet.google.com/abc-defg-hij", attendees: [],
  uid: "u1", htmlLink: "https://calendar.google.com/x", organizerIsSelf: true, recurring: false, writable: true, source: "google", myResponse: null,
};
test("作成後：サーバーの値を引き継ぎ、直していなければ保存し直さない", () => {
  const sent = draft({ addMeet: true });
  const e = mergeSaved(sent, sent, saved);
  for (const k of ["id", "uid", "htmlLink", "meet", "url", "source"]) assert.equal(e[k], saved[k]);
  assert.equal(e.start, sent.start);
  assert.equal(dirty(e, mergeSaved(sent, sent, saved)), false);
});
test("作っている間に打った文字・日時・足したゲストを残し、差として保存が続く", () => {
  const sent = draft({ title: "定" });
  const cur = { ...sent, title: "定例会議", start: "2026-12-24T07:00:00.000Z", end: "2026-12-24T08:00:00.000Z", attendees: [guest] };
  const e = mergeSaved(cur, sent, saved);
  const base = mergeSaved(sent, sent, saved);
  assert.equal(e.id, saved.id);
  assert.equal(e.title, "定例会議");
  assert.equal(e.start, cur.start);
  assert.equal(e.end, cur.end);
  assert.equal(e.attendees[0].email, guest.email);
  assert.equal(base.title, "定");
  assert.equal(base.attendees.length, 0);
  assert.equal(dirty(e, base), true);
});
test("Meet は二重に足さない。作っている間に付けた印は次の保存で送る", () => {
  const withMeet = draft({ addMeet: true });
  assert.equal(mergeSaved({ ...withMeet, title: "直した" }, withMeet, saved).addMeet, undefined);
  const without = draft({ addMeet: false });
  assert.equal(mergeSaved({ ...without, addMeet: true }, without, { ...saved, meet: null }).addMeet, true);
});
test("Mac の予定：写しのゲストは、入った予定の参加者に合わせる", () => {
  const sent = draft({ calendarId: "mac-cal", attendees: [guest] });
  assert.equal(mergeSaved(sent, sent, { ...saved, calendarId: "mac-cal" }).attendees.length, 0);
});
test("返ってこなかった欄は今のまま", () => {
  const sent = draft();
  const e = mergeSaved(sent, sent, { id: "x" });
  assert.equal(e.id, "x");
  assert.equal(e.writable, true);
  assert.equal(e.url, null);
});
