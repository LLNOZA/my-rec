// MYREC_WEB_DIST / MYREC_MAC_DIST にビルド結果、任意で MYREC_UI_REPORTS に画像の保存先を指定。
// 実際のカレンダー・クリップボードには触れず、Web の HTTP と Mac の IPC を同じ合成データで置き換える。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";

const { MYREC_MAC_DIST: mac, MYREC_WEB_DIST: web, MYREC_UI_REPORTS: reports } = process.env;
const day = "2026-12-31";
const email = "takahashi@example.com";
const calendar = { id: "g:demo", title: email, account: email, accountId: "demo", kind: "google",
  color: "#c570df", writable: true, default: true, source: "google" };
const google = { accounts: [{ id: "demo", email, broken: null }], configured: true, errors: [] };
function event(id, title, date, hour, color) {
  return { id: "g:" + id, uid: id, title, calendarId: calendar.id, color,
    start: date + "T" + hour + ":00:00+09:00", end: date + "T" + (hour + 1) + ":00:00+09:00",
    allDay: false, location: "", notes: "", url: null, attendees: [], organizerIsSelf: true,
    recurring: false, writable: true, source: "google", htmlLink: "https://calendar.invalid/" + id };
}
const selected = {
  ...event("onboarding", "新システム導入打ち合わせ（佐藤さん・田中さん・高橋）", day, 15),
  attendees: ["sato@example.com", "tanaka@example.com", email].map(email => ({ name: "", email, response: "needsAction" })),
  url: "https://meet.google.com/abc-defg-hij", meet: "https://meet.google.com/abc-defg-hij",
};
const other = event("design", "企画レビュー", "2026-12-28", 16, "#809bea");
const events = [
  selected, other, event("team", "週次ミーティング", "2026-12-28", 10, "#69c097"),
  event("report", "月次報告", "2026-12-30", 11, "#75c3ca"), event("lunch", "ランチ", "2027-01-03", 12, "#c29be8"),
];
const agenda = "導入スケジュールと本番開始日の確認\n先行導入する部署と利用人数の決定\n既存データの移行手順と担当者の確認\n次回までの作業と期限のすり合わせ";
const premises = "先方は 4 月 1 日の全社導入を希望。\n2 月に営業部の 10 名で先行利用する案が出ている。\nデータ移行には最低 2 週間を見込んでおく。";
const file = { id: "proposal", name: "導入スケジュール案.pdf", type: "application/pdf", size: 143360, ai: true };

async function openCalendar(context, native, dist, writes, timetable = events) {
  const origin = native ? "https://mac.invalid" : "https://web.invalid";
  const preps = new Map([
    [selected.uid, { key: selected.uid, agenda, premises, files: [file], updatedAt: selected.start }],
    [other.uid, { key: other.uid, agenda: "企画案の確認", premises: "",
      files: [{ ...file, name: "企画書_" + "revision".repeat(18) + ".pdf" }], updatedAt: other.start }],
  ]);
  const read = keys => preps.get(keys.find(k => preps.has(k))) ?? { agenda: "", premises: "", files: [] };
  const save = (key, { agenda, premises }) => {
    writes.push({ key, agenda, premises });
    preps.set(key, { ...preps.get(key), agenda, premises });
    return preps.get(key);
  };
  const range = (start, end) => timetable.filter(e => Date.parse(start) <= Date.parse(e.start) && Date.parse(e.start) < Date.parse(end));
  const changeEvent = payload => {
    writes.push(payload);
    const index = timetable.findIndex(item => item.id === payload.event.id);
    assert.notEqual(index, -1, "既存予定の修正で予定が増えた");
    return timetable[index] = { ...timetable[index], ...payload.event };
  };
  await context.routeWebSocket("**/*", socket => socket.close());
  await context.route("**/*", async route => {
    const req = route.request(), { origin: target, pathname, searchParams: query } = new URL(req.url());
    if (target !== origin) return route.abort();
    if (!pathname.startsWith("/v1/")) return route.fulfill({ path: resolve(dist, pathname.slice(1) || "index.html") });
    if (pathname === "/v1/event-prep" && req.method() === "PUT")
      return route.fulfill({ json: save(query.get("key"), req.postDataJSON()) });
    if (pathname === "/v1/google/events" && req.method() === "POST")
      return route.fulfill({ json: { event: changeEvent(req.postDataJSON()) } });
    if (pathname.startsWith("/v1/google/") && req.method() !== "GET") writes.push(pathname);
    const routes = {
      "/v1/me": { user: { id: "demo", email, role: "member", name: "高橋" } },
      "/v1/usage": { botMinutes: 0 }, "/v1/vocabulary": { terms: [] }, "/v1/prefs": {}, "/v1/sync/stats": { files: false },
      "/v1/sync/pull": { docs: [], last: 0, more: false },
      "/v1/google/accounts": google, "/v1/google/calendars": { calendars: [calendar], errors: [] },
      "/v1/google/events": { events: range(query.get("start"), query.get("end")) },
      "/v1/dir/events/lookup": { people: [], companies: [] },
      "/v1/event-prep": read(query.getAll("key")),
    };
    if (pathname in routes) return route.fulfill({ json: routes[pathname] });
    return route.fulfill({ status: 404, json: { error: "fixture" } });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  await page.clock.setFixedTime(new Date(day + "T13:30:00+09:00"));
  if (native) await page.exposeFunction("fixtureInvoke", (cmd, args) => {
    if (cmd === "get_settings") return { serverUrl: origin, serverTokenSet: true, accountEmail: email,
      accountName: "高橋", defaultEngine: "mac", language: "ja-JP", botName: "myrec", browser: "Chrome", calendarEnabled: true };
    if (cmd === "get_sync_status") return { state: "idle" };
    if (cmd === "get_update_state") return { state: "idle", current: createRequire(import.meta.url)("../package.json").version };
    if (cmd === "directory" && args.path === "/v1/dir/events/lookup") return { people: [], companies: [] };
    if (cmd === "get_usage") return { botMinutes: 0 };
    if (cmd === "list_calendars") return { calendars: [calendar], hidden: [], primary: calendar.id, accountOrder: [], colors: {}, google, macReason: null };
    if (cmd === "save_event") return changeEvent(args);
    if (cmd === "list_events_range") return range(args.start, args.end);
    if (cmd === "event_prep") return read(args.keys);
    if (cmd === "set_event_prep") return save(args.key, args.prep);
    if (cmd === "get_vocabulary" || cmd.startsWith("list_")) return [];
    if (cmd === "web_live_meeting") return null;
    if (cmd.endsWith("_event")) writes.push(cmd);
    throw new Error("試験用の未設定項目");
  });
  await page.addInitScript(native => {
    Object.defineProperty(navigator, "clipboard", { value: { async writeText(t) { window.copied = t; } } });
    if (!native) return localStorage.setItem("myrec.webToken", "fixture");
    let seq = 0;
    window.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback() { return ++seq; }, unregisterCallback() {},
      async invoke(cmd, args = {}) {
        if (cmd === "plugin:event|listen") return args.handler;
        if (cmd === "plugin:event|unlisten") return;
        return window.fixtureInvoke(cmd, args);
      },
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  }, native);
  await page.goto(origin + "/?calview=week#/calendar/" + day);
  return page;
}

for (const [platform, dist] of [["web", web], ["mac", mac]]) {
  test(platform + " の予定詳細で議題・前提を編集して画面幅を切り替える", { skip: !dist }, async () => {
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1340, height: 780 }, locale: "ja-JP",
        timezoneId: "Asia/Tokyo", serviceWorkers: "block" });
      const errors = [], writes = [];
      context.on("weberror", e => errors.push(e.error().message));
      const p = await openCalendar(context, platform === "mac", dist, writes);
      const dialog = p.getByRole("dialog", { name: "予定の詳細" });
      const openEvent = async e => {
        await p.locator(".cal-ev").filter({ hasText: e.title }).click();
        await dialog.locator(".cal-event-title").filter({ hasText: e.title }).waitFor();
      };
      const button = name => dialog.getByRole("button", { name, exact: true });
      const prep = dialog.locator(".event-prep");
      const topics = prep.locator("textarea").nth(0), notes = prep.locator("textarea").nth(1);
      const resize = (width, height = 780) => p.setViewportSize({ width, height });
      const close = async () => {
        await dialog.locator(".cal-panel-head").getByRole("button", { name: "閉じる" }).click();
        await dialog.waitFor({ state: "hidden" });
      };
      const checkFits = async () => {
        // 非同期の人物・会社の読み込みで高さが変わる。ResizeObserver の位置補正を待つ。
        await p.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        const overflow = await dialog.evaluate(panel => {
          const r = panel.getBoundingClientRect();
          if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) return ["画面外", r.toJSON()];
          return [document.documentElement, panel, ...panel.querySelectorAll(".cal-panel-body, .cal-detail-pane, .cal-prep-pane, .event-prep, .prep-field textarea, .prep-file")]
            .filter(x => x.scrollWidth > x.clientWidth + 1).map(x => x.className || x.tagName);
        });
        assert.deepEqual(overflow, [], "予定詳細に横スクロールが発生");
      };
      const checkSplit = async () => {
        const left = dialog.locator(".cal-external"), right = dialog.locator(".cal-prep-pane .event-prep-split");
        await right.locator("textarea").first().waitFor();
        await left.waitFor();
        const [a, b] = await Promise.all([left.boundingBox(), right.boundingBox()]);
        assert.ok(a.x + a.width < b.x && b.y < a.y + a.height, "左に予定詳細、右に議題・前提");
        assert.equal(await button("議題・前提 ›").count(), 0);
        await checkFits();
      };
      const shot = async name => {
        if (!reports) return;
        await p.mouse.move(2, 2);
        await p.locator(".toast").waitFor({ state: "hidden" });
        await p.evaluate(() => document.fonts.ready);
        await p.screenshot({ path: resolve(reports, name + "-" + platform + ".png"), animations: "disabled" });
      };
      await openEvent(selected);
      await checkSplit();
      await dialog.getByRole("combobox", { name: "人物を追加", exact: true }).waitFor();
      await dialog.getByRole("combobox", { name: "会社を追加", exact: true }).waitFor();
      await prep.getByText(/AI にだけ伝える/).first().waitFor();
      await prep.getByText(file.name).waitFor();
      assert.ok(await prep.locator(".prep-file-ai input").isChecked());
      assert.ok(await button("議題をメールで送る").isEnabled());
      assert.equal(await topics.inputValue(), agenda);
      assert.equal(await notes.inputValue(), premises);
      await shot("wide");

      // 高さが足りない時も右だけをスクロールして最下部の操作に届く。
      await resize(1120, 500);
      await checkSplit();
      await button("議題をコピー").click();
      assert.ok(await dialog.locator(".cal-prep-pane").evaluate(x => x.scrollTop > 0));
      assert.equal(await dialog.locator(".cal-detail-pane").evaluate(x => x.scrollTop), 0);
      const copied = await p.evaluate(() => window.copied);
      for (const item of agenda.split("\n")) assert.ok(copied.includes(item));
      for (const secret of [...premises.split("\n"), file.name]) assert.ok(!copied.includes(secret));
      await close();

      await resize(1119);
      await openEvent(selected);
      await button("議題・前提 ›").waitFor();
      await dialog.getByRole("combobox", { name: "人物を追加", exact: true }).waitFor();
      assert.equal(await prep.isVisible(), false);
      await checkFits();
      await shot("narrow");
      await button("議題・前提 ›").click();
      await topics.waitFor();
      assert.equal(await dialog.locator(".cal-external").isVisible(), false);
      await checkFits();
      await shot("narrow-prep");
      const longAgenda = agenda + "\n" + "利用条件の再確認".repeat(40);
      const longPremises = premises + "\n" + "Confidential".repeat(30);
      await topics.fill(longAgenda);
      await resize(1120);
      await checkSplit();
      assert.equal(await topics.inputValue(), longAgenda);
      await notes.fill(longPremises);
      for (const field of [topics, notes]) assert.ok(await field.evaluate(x => x.scrollHeight > x.clientHeight));
      await resize(1119);
      await button("‹ 予定の詳細に戻る").waitFor();
      assert.equal(await notes.inputValue(), longPremises);
      await resize(390);
      await notes.waitFor();
      await checkFits();
      await resize(1119);
      await checkFits();
      await button("‹ 予定の詳細に戻る").click();
      await dialog.locator(".cal-external").waitFor();
      assert.equal(await prep.isVisible(), false);
      await resize(1340);
      await checkSplit();
      await prep.getByText("保存済み", { exact: true }).waitFor();
      assert.equal(await topics.inputValue(), longAgenda);
      assert.equal(await notes.inputValue(), longPremises);
      assert.deepEqual(writes.at(-1), { key: selected.uid, agenda: longAgenda, premises: longPremises });

      // 保存待ちのまま閉じて別の予定へ。前の予定の入力や保存先を引き継がない。
      await topics.fill("追加の議題");
      await close();
      await openEvent(other);
      await checkSplit();
      assert.equal(await topics.inputValue(), "企画案の確認");
      assert.equal(await notes.inputValue(), "");
      assert.ok(await prep.locator(".prep-file-name").evaluate(x => x.clientHeight > parseFloat(getComputedStyle(x).lineHeight) * 1.5));
      await close();
      await openEvent(selected);
      await checkSplit();
      assert.equal(await topics.inputValue(), "追加の議題");
      assert.equal(await notes.inputValue(), longPremises);
      await close();

      // 新規作成では題名が空の下書きに議題・前提を付けない。
      await p.locator('.cal-col[data-day="' + day + '"] .cal-add-strip').click();
      const draft = p.getByRole("dialog", { name: "新しい予定" });
      await draft.locator(".cal-panel-title").waitFor();
      assert.equal(await draft.locator(".cal-prep-pane, .event-prep").count(), 0);
      assert.equal(await draft.getByText("議題・前提 ›").count(), 0);
      await p.keyboard.press("Escape");
      await draft.waitFor({ state: "hidden" });
      assert.ok(writes.every(w => w.key === selected.uid), "予定本体や別の予定を更新した");
      assert.deepEqual(writes.at(-1), { key: selected.uid, agenda: "追加の議題", premises: longPremises });
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}

for (const [platform, dist] of [["web", web], ["mac", mac]]) {
  test(platform + " の左カレンダーと予定の直接編集、最後のゲストを外すときも確認", { skip: !dist }, async () => {
    const { chromium } = createRequire(import.meta.url)("playwright");
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1340, height: 900 }, locale: "ja-JP",
        timezoneId: "Asia/Tokyo", serviceWorkers: "block" });
      const errors = [], writes = [];
      context.on("weberror", e => errors.push(e.error().message));
      const guest = { email: "guest@example.test", response: "needsAction" };
      const first = { ...selected, attendees: [guest] };
      const locked = { ...event("locked", "別の主催者", day, 10), attendees: [guest], organizerIsSelf: false };
      const readonly = { ...event("readonly", "参照専用", day, 12), writable: false };
      const timetable = [first, locked, readonly];
      const page = await openCalendar(context, platform === "mac", dist, writes, timetable);
      const click = (name, root = page) => root.getByRole("button", { name, exact: true }).click();
      const rail = page.locator(".cal-rail");
      await rail.locator(".mini-day").first().waitFor();
      assert.ok((await rail.boundingBox()).x < 2);
      assert.ok((await rail.boundingBox()).width <= (await page.locator(".cal-week").boundingBox()).x);
      await click("カレンダーの一覧を折りたたむ");
      await rail.waitFor({ state: "hidden" });
      await click("月・カレンダーを選ぶ");
      await rail.waitFor();
      const dialog = page.getByRole("dialog", { name: "予定の詳細" });
      const field = name => dialog.getByLabel(name, { exact: true });
      const open = async item => {
        await page.locator(".cal-ev").filter({ hasText: item.title }).first().click();
        await field("題名").waitFor();
        assert.equal(await field("題名").inputValue(), item.title);
        assert.equal(await dialog.getByRole("button", { name: "予定を編集" }).count(), 0);
      };
      const close = async () => {
        await click("閉じる", dialog.locator(".cal-panel-head"));
        await dialog.waitFor({ state: "hidden" });
      };
      await open(readonly);
      assert.equal(await field("題名").isEditable(), false);
      assert.equal(await field("日付").isEditable(), false);
      await close();
      await open(locked);
      assert.equal(await field("始まり").isEditable(), false);
      assert.equal(await field("カレンダー（押すと変えられます）").isEnabled(), false);
      await close();
      await open(first);
      for (const name of ["題名", "場所", "日付", "始まり", "終了日", "終わり", "説明", "ゲストを追加", "人物を追加", "会社を追加"]) {
        await field(name).focus();
        assert.ok(await field(name).isEditable(), name);
      }
      assert.deepEqual(writes, [], "フォーカスだけでは更新しない");
      await click(guest.email + " を外す", dialog);
      await click("保存", dialog);
      const notice = page.locator("dialog.send-ask");
      await click("戻る", notice);
      await click("変更を取り消す", dialog);
      assert.deepEqual(writes, [], "通知を取りやめた変更は未保存");
      await field("題名").fill("会場と時間を変更");
      await field("場所").fill("会議室 A");
      await field("始まり").fill("15:30");
      await field("終わり").fill("16:45");
      await field("説明").fill("開始前に集合");
      await field("ゲストを追加").fill("new@example.test");
      await field("ゲストを追加").press("Enter");
      await dialog.getByRole("button", { name: "new@example.test を外す" }).waitFor();
      await page.setViewportSize({ width: 900, height: 720 });
      assert.equal(await field("場所").inputValue(), "会議室 A");
      await click("保存", dialog);
      await notice.waitFor();
      assert.deepEqual(writes, []);
      await click("送らない", notice);
      await dialog.waitFor({ state: "hidden" });
      assert.equal(writes.length, 1);
      const { event: saved, sendUpdates } = writes[0];
      assert.equal(sendUpdates, "none");
      assert.equal(saved.id, first.id);
      assert.equal(saved.title, "会場と時間を変更");
      assert.equal(saved.location, "会議室 A");
      assert.ok(saved.notes.includes("開始前に集合"));
      assert.equal(saved.attendees.length, 2);
      assert.equal(Date.parse(saved.start), Date.parse(day + "T15:30:00+09:00"));
      assert.equal(Date.parse(saved.end), Date.parse(day + "T16:45:00+09:00"));
      await page.setViewportSize({ width: 390, height: 800 });
      await click("月・カレンダーを選ぶ");
      const drawer = page.getByRole("dialog", { name: "月・カレンダーを選ぶ" });
      await drawer.waitFor();
      await drawer.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
      assert.ok((await drawer.boundingBox()).x < 2);
      await click("完了", drawer);
      await drawer.waitFor({ state: "hidden" });
      assert.deepEqual(errors, []);
    } finally { await browser.close(); }
  });
}
