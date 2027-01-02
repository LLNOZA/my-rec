// 17.105 予定の全画面・会議中の「予定」・会議のあとの予定。MYREC_MAC_DIST のビルドを、組み込みの試験用データだけで開く。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const { MYREC_MAC_DIST: dist, MYREC_UI_REPORTS: reports } = process.env;
async function open(run, viewport = { width: 1440, height: 900 }) {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ locale: "ja-JP", timezoneId: "Asia/Tokyo", viewport });
    const errors = [];
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e) => errors.push(e.message));
    const origin = "https://preview.invalid";
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const path = resolve(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
      assert.ok(path.startsWith(resolve(dist) + sep));
      return route.fulfill({ path });
    });
    await page.addInitScript(() => localStorage.setItem("myrec.audioChecked", "1"));
    const go = (hash) => page.goto(origin + "/?notices=none#/" + hash);
    const shot = async (name) => reports && page.screenshot({ path: resolve(reports, name + ".png"), animations: "disabled" });
    const fits = async (sel) => assert.deepEqual(await page.locator(sel).evaluateAll((els) =>
      els.filter((e) => e.clientWidth && e.scrollWidth > e.clientWidth + 1).map((e) => e.className || e.tagName)), [], "横にはみ出した");
    await run({ page, go, shot, fits });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
const panel = (page) => page.getByRole("dialog", { name: "予定の詳細" });
const openEvent = async (page, title = "定例MTG") => {
  await page.locator(".cal-ev").filter({ hasText: title }).first().press("Enter");
  await panel(page).waitFor();
};
const box = (l) => l.boundingBox();

test("会議前：全画面にしても書きかけが残り、Esc・戻る・ボタンで小さい窓に戻る", { skip: !dist }, () => open(async ({ page, go, shot, fits }) => {
  await go("calendar");
  await openEvent(page);
  const d = panel(page), title = d.getByRole("textbox", { name: "題名" });
  const before = await title.inputValue();
  await d.getByRole("button", { name: "全画面で開く" }).click();
  const r = await box(d), bar = await box(page.locator(".app-bar"));
  assert.ok(Math.abs(r.x) < 1 && Math.abs(r.width - 1440) < 1, "横いっぱい");
  assert.ok(Math.abs(r.y - (bar.y + bar.height)) < 2 && Math.abs(r.y + r.height - 900) < 2, "メニューの下から画面の下まで");
  await d.locator(".cal-prep-pane .memo-body").first().waitFor();
  await fits(".cal-panel, .cal-panel-body, .cal-detail-pane, .cal-prep-pane");
  await shot("before-full");
  assert.ok(await page.locator(".cal-workspace").evaluate((e) => e.inert), "後ろを操作できない");
  await title.fill(before + "（直した）");
  await page.keyboard.press("Escape");
  await d.getByRole("button", { name: "全画面で開く" }).waitFor();
  assert.equal(await title.inputValue(), before + "（直した）");
  assert.equal(await page.locator(".cal-workspace").evaluate((e) => e.inert), false);
  await d.getByRole("button", { name: "全画面で開く" }).click();
  await page.goBack();
  await d.getByRole("button", { name: "全画面で開く" }).waitFor();
  assert.match(page.url(), /#\/calendar/);
  await d.getByRole("button", { name: "全画面で開く" }).click();
  await d.getByRole("button", { name: "小さい窓に戻す" }).click();
  for (const [w, h] of [[1000, 800], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await d.getByRole("button", { name: "全画面で開く" }).click();
    await page.waitForTimeout(100);
    const s = await box(d);
    assert.ok(Math.abs(s.width - w) < 1 && s.y + s.height <= h + 1);
    await fits(".cal-panel, .cal-panel-body, .cal-detail-pane");
    await shot("before-full-" + w);
    await d.getByRole("button", { name: "小さい窓に戻す" }).click();
  }
}));

test("予定に書いた議題は、書いてすぐ記録を始めても会議に入り、会議で書いた分も残る", { skip: !dist }, () => open(async ({ page, go, shot }) => {
  await go("calendar");
  await openEvent(page, "ABC商事");
  const agenda = panel(page).locator('.memo-body[aria-label="議題"]');
  await agenda.click();
  await page.keyboard.insertText("リリース日を決める");
  await panel(page).getByRole("button", { name: "参加して記録" }).click();
  await page.locator("main.live").waitFor();
  const prep = page.locator(".prep-box");
  await prep.locator("summary").click();
  const own = prep.locator('.memo-body[aria-label="議題"]');
  await own.click();
  await page.keyboard.insertText("会議で書いた議題");
  await page.waitForFunction(() => /リリース日を決める/.test(document.querySelector('.prep-box .memo-body')?.textContent ?? ""));
  assert.match(await own.textContent(), /会議で書いた議題/);
  await prep.locator("summary").click();
  assert.match(await prep.locator(".prep-preview").innerText(), /リリース日を決める[\s\S]*会議で書いた議題/);
  await shot("started");
}));

test("会議中：会議名の横の「予定」から、会議を止めずに予定を直す", { skip: !dist }, () => open(async ({ page, go, shot, fits }) => {
  await go("meeting/m-live");
  const toggle = page.locator("[data-event-toggle]"), d = panel(page);
  await page.locator(".prep-preview").waitFor();
  await shot("live");
  await toggle.click();
  await d.getByRole("textbox", { name: "題名" }).waitFor();
  const r = await box(d);
  assert.ok(r.width <= 561 && r.y + r.height <= 900, "小さな窓");
  assert.equal(await d.getByText("myrec 専用").count(), 0);
  assert.equal(await d.getByRole("button", { name: /予定を編集/ }).count(), 0);
  await fits(".cal-panel, .cal-panel-body, .cal-detail-pane");
  await shot("live-event");
  const place = d.getByPlaceholder(/場所/).first();
  await place.fill("会議室B");
  await d.getByRole("button", { name: "全画面で開く" }).click();
  await d.getByRole("button", { name: "← 会議に戻る" }).waitFor();
  assert.equal(await place.inputValue(), "会議室B");
  await d.getByText("予定に保存した議題・前提").first().waitFor();
  await d.getByText("この会議を記録しています").waitFor();
  assert.match(await d.locator(".rec-ind").innerText(), /\d/);
  assert.ok(await page.locator("main.live").evaluate((e) => e.inert));
  await shot("live-event-full");
  await d.getByRole("button", { name: "← 会議に戻る" }).click();
  // 参加者がいる予定：招待メールを送るかは、今までどおり確かめる
  await page.getByRole("button", { name: "送らない" }).click();
  await d.waitFor({ state: "hidden" });
  await page.waitForTimeout(300);
  assert.equal(await page.locator("dialog[open]").count(), 0, "招待の確認は1回だけ");
  assert.match(page.url(), /#\/meeting\/m-live/);
  assert.equal(await page.locator("main.live").evaluate((e) => e.inert), false);
  await toggle.click();
  await d.getByRole("textbox", { name: "題名" }).waitFor();
  assert.equal(await d.getByPlaceholder(/場所/).first().inputValue(), "会議室B", "保存された");
  await toggle.click();
  await d.waitFor({ state: "hidden" });
  for (const [w, h] of [[900, 800], [390, 844]]) {
    await page.setViewportSize({ width: w, height: h });
    await fits("main.live, .live-header");
    await toggle.click();
    await d.getByRole("textbox", { name: "題名" }).waitFor();
    await fits(".cal-panel, .cal-panel-body");
    await shot("live-event-" + w);
    await page.keyboard.press("Escape");
    await d.waitFor({ state: "hidden" });
  }
}));

test("会議中：議題は論点整理に切り替えても古い中身に戻らない", { skip: !dist }, () => open(async ({ page, go }) => {
  await go("meeting/m-live");
  const prep = page.locator(".prep-box");
  await prep.locator("summary").click();
  await prep.locator('.memo-body[aria-label="議題"]').click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("追加の議題");
  await page.getByRole("button", { name: /論点整理/ }).first().click();
  await page.locator(".live-issues .prep-box").waitFor();
  assert.match(await page.locator(".prep-box").innerText(), /追加の議題/);
}));

test("会議のあと：「参加者・予定」で予定の項目をその場で直せる", { skip: !dist }, () => open(async ({ page, go, shot, fits }) => {
  await go("meeting/m-1127");
  await page.getByRole("button", { name: "予定を開く" }).first().click();
  const g = page.getByRole("group", { name: "予定の詳細" });
  await g.getByRole("textbox", { name: "題名" }).waitFor();
  assert.equal(await g.getByRole("button", { name: "全画面で開く" }).count(), 0);
  await page.getByRole("link", { name: "カレンダーで見る" }).first().waitFor();
  await g.scrollIntoViewIfNeeded();
  await fits(".cal-panel, .cal-detail-pane");
  await shot("after");
  const place = g.getByPlaceholder(/場所/).first();
  await place.fill("会議室C");
  await page.waitForTimeout(1800);
  assert.equal(await place.inputValue(), "会議室C");
}));

test("会議中：書きかけのまま予定を消しても、消した予定を保存し直さない", { skip: !dist }, () => open(async ({ page, go }) => {
  await go("meeting/m-live");
  const d = panel(page);
  await page.locator("[data-event-toggle]").click();
  await d.getByPlaceholder(/場所/).first().fill("書きかけ");
  await d.getByRole("button", { name: "削除", exact: true }).click();
  await page.locator("dialog[open]").getByRole("button", { name: /送らない|削除|消す/ }).first().click();
  await d.waitFor({ state: "hidden" });
  await page.waitForTimeout(500);
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await page.locator("[data-event-toggle]").click();
  await page.getByText(/いまのカレンダーには見つかりません/).waitFor();
  await page.keyboard.press("Escape");
  await d.waitFor({ state: "hidden" });
  assert.ok(await page.locator("main.live").isVisible());
}));

// ---- ブラウザ版：サーバーの応答だけを合成データに置き換える ----
const web = process.env.MYREC_WEB_DIST;
const origin = "https://web.invalid";
const gcal = { id: "g:demo", title: "me@example.com", account: "me@example.com", accountId: "demo", kind: "google", color: "#4a90e2", writable: true, default: true, source: "google" };
const event = (start) => ({ id: "g:one", uid: "one", title: "ブラウザ版の打ち合わせ", calendarId: gcal.id, color: null, start: start.toISOString(), end: new Date(+start + 3600_000).toISOString(),
  allDay: false, location: "", notes: "", url: "https://meet.google.com/abc-defg-hij", meet: "https://meet.google.com/abc-defg-hij", organizerIsSelf: true, recurring: false, writable: true, source: "google", htmlLink: null,
  attendees: [{ name: "", email: gcal.account, self: true, response: "accepted" }, { name: "佐藤", email: "sato@example.com", response: "accepted" }] });
async function openWeb(run, { docs = [], live = {}, noMic = false, botFails = false, failPushAfter = Infinity } = {}) {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch({ headless: true, args: ["--autoplay-policy=no-user-gesture-required"] });
  try {
    const context = await browser.newContext({ locale: "ja-JP", timezoneId: "Asia/Tokyo", viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
    const start = new Date(); start.setHours(12, 0, 0, 0);
    const ev = event(start), store = new Map(docs.map((d, i) => [d.meeting.id, { id: d.meeting.id, seq: i + 1, deleted: false, data: d }]));
    const calls = [], saves = [], prep = { key: "one", agenda: "", premises: "", files: [], updatedAt: null };
    let seq = docs.length;
    await context.routeWebSocket("**/*", (s) => s.close());
    await context.route("**/*", async (route) => {
      const req = route.request(), u = new URL(req.url()), path = u.pathname, method = req.method();
      if (u.origin !== origin) return route.abort();
      if (!path.startsWith("/v1/")) return route.fulfill({ path: resolve(web, path.slice(1) || "index.html") });
      const json = (v, status = 200) => route.fulfill({ status, json: v });
      calls.push(`${method} ${path}`);
      if (path === "/v1/event-prep" && method === "PUT") return json(Object.assign(prep, req.postDataJSON(), { updatedAt: new Date().toISOString() }));
      if (path === "/v1/google/events" && method === "POST") {
        const { event: next } = req.postDataJSON();
        saves.push(next);
        return json({ event: Object.assign(ev, next) });
      }
      if (path === "/v1/sync/push" && failPushAfter-- <= 0) return json({ error: "fixture" }, 503);
      if (path === "/v1/sync/push") return json({ results: req.postDataJSON().docs.map((d) => {
        store.set(d.id, { id: d.id, seq: ++seq, deleted: !!d.deleted, data: d.data ?? null });
        return { id: d.id, ok: true, seq };
      }) });
      if (path === "/v1/sync/pull") {
        const since = Number(u.searchParams.get("since") ?? 0);
        return json({ docs: [...store.values()].filter((d) => d.seq > since), last: seq, more: false });
      }
      if (path.startsWith("/v1/live/")) return json(method === "GET" ? { utterances: live[path.split("/").at(-1)] ?? [] } : { ok: true });
      if (path === "/v1/bots" && method === "POST" && botFails) return json({ error: "fixture" }, 503);
      if (path === "/v1/bots" && method === "POST") return json({ id: "bot1", status: "joining", error: null });
      const fixed = {
        "/v1/me": { user: { id: "demo", email: gcal.account, role: "member", name: "高橋" } }, "/v1/usage": { botMinutes: 0 }, "/v1/vocabulary": { terms: [] }, "/v1/prefs": {}, "/v1/sync/stats": { files: false },
        "/v1/google/accounts": { accounts: [{ id: "demo", email: gcal.account, broken: null }], configured: true, errors: [] }, "/v1/google/calendars": { calendars: [gcal], errors: [] },
        "/v1/google/events": { events: Date.parse(u.searchParams.get("start")) <= +start && +start < Date.parse(u.searchParams.get("end")) ? [ev] : [] },
        "/v1/dir/events/lookup": { people: [], companies: [] }, "/v1/event-prep": prep,
      };
      return path in fixed ? json(fixed[path]) : json({ error: "fixture" }, 404);
    });
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(8000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript((noMic) => {
      localStorage.setItem("myrec.webToken", "fixture");
      localStorage.setItem("myrec.audioChecked", "1");
      const tone = () => { const c = new AudioContext(), o = c.createOscillator(), d = c.createMediaStreamDestination(); o.connect(d); o.start(); return d.stream; };
      if (!noMic) Object.defineProperty(window, "__myrecTestStreams", { get: () => (window.__s ??= { mic: tone(), browser: tone() }) });
      else {
        navigator.mediaDevices.getDisplayMedia = navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("denied", "NotAllowedError"); };
      }
    }, noMic);
    const active = () => [...store.values()].filter((d) => !d.deleted && d.data?.meeting.status === "active");
    await run({ page, calls, saves, ev, store, prep, active, go: (h) => page.goto(origin + "/#/" + h), shot: async (n) => reports && page.screenshot({ path: resolve(reports, n + ".png") }) });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
const noon = new Date(); noon.setHours(12, 0, 0, 0);
const linked = { v: 1, meeting: { id: "done1", title: "終わった会議", meetingUrl: null, startedAt: noon.toISOString(), endedAt: new Date(+noon + 1800_000).toISOString(), status: "ended" }, utterances: [], revisions: [], gaps: [], bot: null, runs: [],
  calendarEvent: { id: "g:one", uid: "one", calendarId: gcal.id, title: "ブラウザ版の打ち合わせ", start: noon.toISOString(), end: new Date(+noon + 3600_000).toISOString() } };
const openWebEvent = async (page) => {
  await page.locator(".cal-ev").filter({ hasText: "ブラウザ版の打ち合わせ" }).first().press("Enter");
  await panel(page).locator(".join-actions").waitFor();
};

test("ブラウザ版：予定から記録すると、告知の確認→会議1件・予定・参加者・議題の引き継ぎ。もう一度押しても増えない", { skip: !web }, () => openWeb(async ({ page, go, active, prep, calls, shot }) => {
  await go("calendar");
  await openWebEvent(page);
  const agenda = panel(page).locator('.memo-body[aria-label="議題"]');
  await agenda.click();
  await page.keyboard.insertText("見積もりの確認");
  await shot("web-before");
  await panel(page).locator(".join-actions").getByRole("button", { name: "記録する" }).click();
  await page.getByRole("button", { name: /伝えたので/ }).waitFor();
  assert.equal(active().length, 0, "確認の前には会議を作らない");
  assert.equal(prep.agenda.includes("見積もりの確認"), true, "書きかけの議題を先に保存した");
  await page.getByRole("button", { name: /伝えたので/ }).click();
  await page.locator("main.live").waitFor();
  await page.locator(".prep-preview").getByText("見積もりの確認").waitFor();
  const [d] = active();
  assert.equal(active().length, 1);
  assert.equal(d.data.meeting.title, "ブラウザ版の打ち合わせ");
  assert.equal(d.data.calendarEvent.uid, "one");
  assert.deepEqual(d.data.participants, [{ name: "佐藤", email: "sato@example.com" }]);
  assert.match(store0(active).prep.agenda, /見積もりの確認/);
  await shot("web-live");
  await page.evaluate(() => (location.hash = "#/calendar"));
  await openWebEvent(page);
  const again = panel(page).locator(".join-actions").getByRole("button", { name: "記録する" });
  if (await again.count()) { await again.click(); await page.locator("main.live").waitFor(); }
  assert.equal(active().length, 1);
  assert.ok(!calls.includes("POST /v1/bots"));
}));
const store0 = (active) => active()[0].data;

test("ブラウザ版：共有やマイクを断ったら、空の会議を残さない", { skip: !web }, () => openWeb(async ({ page, go, active, store }) => {
  await go("calendar");
  await openWebEvent(page);
  await panel(page).locator(".join-actions").getByRole("button", { name: "記録する" }).click();
  await page.getByRole("button", { name: /伝えたので/ }).click();
  await page.getByText(/記録を始められませんでした/).first().waitFor();
  await page.waitForTimeout(300);
  assert.equal(active().length, 0);
  assert.equal([...store.values()].filter((d) => !d.deleted).length, 0);
  assert.match(page.url(), /#\/calendar/);
}, { noMic: true }));

test("ブラウザ版：予定からボットを呼ぶ（このブラウザの録音は始めない）", { skip: !web }, () => openWeb(async ({ page, go, active, calls }) => {
  await go("calendar");
  await openWebEvent(page);
  await panel(page).getByRole("button", { name: "ほかの操作" }).click();
  await page.getByRole("menuitem", { name: /ボットを呼ぶ/ }).click();
  await page.locator("main.live").waitFor();
  assert.equal(active().length, 1);
  assert.equal(active()[0].data.runs.length, 0);
  assert.equal(calls.filter((c) => c === "POST /v1/bots").length, 1);
}));

const now = new Date().toISOString();
const remoteDoc = { v: 1, meeting: { id: "remote1", title: "ほかのMacの会議", meetingUrl: null, startedAt: now, endedAt: null, status: "active" }, utterances: [], revisions: [], gaps: [], bot: null,
  runs: [{ id: "r1", engine: "mac", startedMs: 0, stoppedMs: null, status: "running", tracks: [] }] };
const caption = (id, startMs, text) => ({ id, meetingId: "remote1", speaker: "browser", speakerName: null, startMs, endMs: startMs + 900, text, engine: "mac", finalizedAt: now, revision: 0, hidden: false });
const missed = { remote1: [caption("u1", 1000, "途中から開いても見える字幕")] };
test("ほかの端末で記録中の会議：知らせを聞き逃した字幕も、開くと出て、あとから増えた分も出る", { skip: !web }, () => openWeb(async ({ page, go, shot }) => {
  await go("meeting/remote1");
  await page.locator("main.live").getByText("途中から開いても見える字幕").waitFor();
  missed.remote1.push(caption("u2", 3000, "切れていたあいだの字幕"));
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.locator("main.live").getByText("切れていたあいだの字幕").waitFor();
  assert.equal(await page.locator("main.live").getByText("途中から開いても見える字幕").count(), 1);
  await shot("web-remote");
}, { docs: [remoteDoc], live: missed }));

test("会議中：複製した下書きは、「予定」をもう一度押しても黙って捨てない", { skip: !dist }, () => open(async ({ page, go }) => {
  await go("meeting/m-live");
  const toggle = page.locator("[data-event-toggle]");
  await toggle.click();
  await panel(page).getByRole("button", { name: "複製" }).click();
  await page.getByRole("dialog", { name: "新しい予定" }).waitFor();
  await toggle.click();
  await page.locator("dialog[open]").waitFor();
}));

test("カレンダー：予定から開いた会議は、Esc 1回で閉じ、予定の詳細は残る", { skip: !web }, () => openWeb(async ({ page, go }) => {
  await go("calendar");
  await openWebEvent(page);
  await panel(page).locator(".cal-record").getByRole("button", { name: "記録を開く" }).click();
  await page.locator(".mm-backdrop").waitFor();
  await page.waitForTimeout(300);
  await page.keyboard.press("Escape");
  await page.locator(".mm-backdrop").waitFor({ state: "detached" });
  assert.ok(await panel(page).isVisible());
}, { docs: [linked] }));

test("会議のあと：開いているあいだに Google で動いた予定を、古い日時に戻さない", { skip: !web }, () => openWeb(async ({ page, go, ev, saves }) => {
  await go("meeting/done1");
  await page.getByRole("button", { name: "予定を開く" }).first().click();
  const g = page.getByRole("group", { name: "予定の詳細" });
  await g.getByRole("textbox", { name: "題名" }).waitFor();
  const moved = { start: new Date(+new Date(ev.start) + 7200_000).toISOString(), end: new Date(+new Date(ev.end) + 7200_000).toISOString() };
  Object.assign(ev, moved, { location: "会議室Z" });
  await page.clock.install();
  await page.clock.setSystemTime(Date.now() + 120_000);
  await g.getByRole("textbox", { name: "題名" }).focus();
  await page.waitForFunction(() => document.querySelector('.event-edit [placeholder*="場所"]')?.value === "会議室Z");
  await g.getByRole("textbox", { name: "題名" }).fill("題名だけ直した");
  await g.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("button", { name: "送らない" }).click();
  await page.waitForTimeout(0);
  await page.clock.runFor(500);
  assert.equal(saves.length, 1);
  assert.deepEqual(Object.keys(saves[0]).sort(), ["calendarId", "id", "title"], "直した項目だけを送る");
  assert.equal(Date.parse(ev.start), Date.parse(moved.start));
  assert.equal(saves[0].title, "題名だけ直した");
}, { docs: [linked] }));

test("ブラウザ版：ボットを呼べなくても会議を開いて知らせる。録音中に保存だけ失敗しても、会議の画面に移る", { skip: !web }, async () => {
  await openWeb(async ({ page, go, active }) => {
    await go("calendar");
    await openWebEvent(page);
    await panel(page).getByRole("button", { name: "ほかの操作" }).click();
    await page.getByRole("menuitem", { name: /ボットを呼ぶ/ }).click();
    await page.locator("main.live").waitFor();
    await page.getByText("録音ボットを呼べませんでした").first().waitFor();
    assert.equal(active().length, 1);
  }, { botFails: true });
  await openWeb(async ({ page, go }) => {
    await go("calendar");
    await openWebEvent(page);
    await panel(page).locator(".join-actions").getByRole("button", { name: "記録する" }).click();
    await page.getByRole("button", { name: /伝えたので/ }).click();
    await page.locator("main.live").waitFor();
    await page.getByRole("button", { name: "一時停止" }).waitFor();
  }, { failPushAfter: 1 });
});

test("予定の日時を直してすぐ記録しても、会議は直したあとの日時に結び付く", { skip: !web }, () => openWeb(async ({ page, go, active, ev }) => {
  await go("calendar");
  await openWebEvent(page);
  await panel(page).getByRole("textbox", { name: "題名" }).fill("直した題名");
  await panel(page).locator(".join-actions").getByRole("button", { name: "記録する" }).click();
  await page.getByRole("button", { name: "送らない" }).click();
  await page.getByRole("button", { name: /伝えたので/ }).click();
  await page.locator("main.live").waitFor();
  assert.equal(ev.title, "直した題名");
  assert.equal(active()[0].data.meeting.title, "直した題名");
  assert.equal(active()[0].data.calendarEvent.title, "直した題名");
}));

test("会議のあと：取り込みの前に保存しても、外で動いた日時を残して画面も新しくする。読み直しを繰り返さない", { skip: !web }, () => openWeb(async ({ page, go, ev, saves, calls }) => {
  await go("meeting/done1");
  await page.getByRole("button", { name: "予定を開く" }).first().click();
  const g = page.getByRole("group", { name: "予定の詳細" });
  const title = g.getByRole("textbox", { name: "題名" });
  await title.waitFor();
  const at = +new Date(ev.start) + 7200_000;
  Object.assign(ev, { start: new Date(at).toISOString(), end: new Date(at + 3600_000).toISOString(), location: "会議室Y" });
  await title.fill("先に保存した");
  await g.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("button", { name: "送らない" }).click();
  await page.waitForFunction(() => document.querySelector('.event-edit [placeholder*="場所"]')?.value === "会議室Y");
  assert.equal(saves.length, 1);
  assert.equal("start" in saves[0], false);
  assert.equal(Date.parse(ev.start), at);
  await page.waitForTimeout(1500);
  const n = calls.length;
  await page.waitForTimeout(3000);
  assert.ok(calls.length - n <= 2, "読み直しを繰り返さない");
  assert.equal(await g.getByRole("button", { name: "保存", exact: true }).count(), 0, "保存済み");
}, { docs: [linked] }));
