import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

function load(file, imports = {}) {
  const source = readFileSync(new URL("../src/components/" + file + ".tsx", import.meta.url), "utf8");
  const exports = {};
  runInNewContext(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, { exports, require: key => {
    if (key === "react") return { ...React, useLayoutEffect: React.useEffect };
    if (key.startsWith("react/")) return require(key);
    return imports[key] ?? {};
  }});
  return exports;
}
const { EventPanel } = load("CalendarKit", {
  "./RichNotes": { notesToHtml: x => x },
  "./EventLinks": load("EventLinks"),
  "../format": { isMeet: () => false },
  "../eventShare": { locationHref: x => x ? "https://maps.example/" + encodeURIComponent(x) : undefined },
});

function render(fields) {
  const event = { title: "定例", start: "2026-12-12T10:00:00Z", end: "2026-12-12T11:00:00Z",
    id: "one", calendarId: "g:calendar", attendees: [{ name: "Googleゲスト", email: "test@example.test" }],
    allDay: false, location: "会議室", notes: "", url: null, recurring: false, ...fields };
  return renderToStaticMarkup(React.createElement(EventPanel, {
    event, calendars: [{ id: event.calendarId, title: "営業", account: "owner@example.test", accountId: "a", writable: true }],
    meetingId: null, anchor: null,
  }));
}

for (const writable of [true, false]) {
  test("予定とmyrec専用の情報を別の領域に表示する " + (writable ? "編集可" : "読み取り専用"), () => {
    const html = render({ writable });
    const [external, internal] = html.split('aria-label="myrec 専用"');
    assert.match(external, /Google カレンダー/);
    assert.match(external, /Googleゲスト/);
    assert.match(external, writable ? /予定を編集/ : /読み取り専用/);
    assert.doesNotMatch(external, /人物・会社|議題・前提/);
    assert.match(internal, /議題・前提/);
    assert.match(internal, /人物・会社を読み込んでいます/);
    assert.match(internal, /招待も送りません/);
    assert.doesNotMatch(internal, /Googleゲスト|予定を編集/);
  });
}
test("Macの予定をGoogleと誤表示せず、繰り返しはこの回だけと示す", () => {
  const html = render({ writable: false, calendarId: "local", recurring: true });
  assert.match(html, /Mac のカレンダー/);
  assert.match(html, /この回だけ/);
  assert.doesNotMatch(html, /Google カレンダー/);
});
test("場所は地図を開くリンクにし、空ならリンクにしない", () => {
  assert.match(render({ writable: true }), /<a class="cal-location" href="https:\/\/maps\.example\/[^"]+" target="_blank" rel="noreferrer">会議室<\/a>/);
  assert.doesNotMatch(render({ writable: true, location: "" }), /cal-location/);
});
