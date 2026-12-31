// ビルドした Mac 用 UI を Tauri の外で開き、組み込みの試験用データだけで確認する。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve, sep } from "node:path";

const dist = process.env.MYREC_MAC_DIST;
async function preview(browser, touch = false) {
  const page = await browser.newPage({ locale: "ja-JP", timezoneId: "Asia/Tokyo", viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 860 }, isMobile: touch, hasTouch: touch });
  const errors = [];
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => errors.push(e.message));
  const origin = "https://preview.invalid";
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const path = resolve(dist, url.pathname === "/" ? "index.html" : url.pathname.slice(1));
    assert.ok(path.startsWith(resolve(dist) + sep));
    return route.fulfill({ path });
  });
  await page.addInitScript(() => localStorage.setItem("myrec.audioChecked", "1"));
  const open = path => page.goto(origin + "/?notices=none&live=off#/" + path);
  const button = name => page.getByRole("button", { name, exact: true });
  const nav = name => page.getByRole("navigation", { name: "メインメニュー" }).getByRole("link", { name, exact: true });
  const resize = async (width, height = 820) => {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const fits = async selector => {
    const overflow = await page.locator(selector).evaluateAll(els => els.filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 2).map(e => e.className));
    assert.deepEqual(overflow, []);
  };
  return { page, errors, open, button, nav, resize, fits };
}

test("会議ノートの状態保持、カレンダー、会社・人、狭い画面での記録", { skip: !dist }, async () => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const { page, errors, open, button, nav, resize, fits } = await preview(browser);
    await open("");
    await page.locator(".meeting-note").waitFor();
    const modes = page.getByRole("group", { name: "ノートの表示" });
    const selectedMode = name => modes.getByRole("button", { name, exact: true, pressed: true }).waitFor();
    await selectedMode("横並び");
    assert.deepEqual(await modes.getByRole("button").allTextContents(), ["横並び", "まとめ・メモ", "字幕"]);
    // WebKit で画面が縦に長いほど「完了」まで伸びていた。小さい画面では中身だけをスクロールする。
    await page.setViewportSize({ width: 1280, height: 1112 });
    await button("表示する項目").click();
    const columns = page.getByRole("dialog", { name: "履歴に表示する項目" });
    assert.equal(await columns.getByRole("checkbox").count(), 4);
    assert.equal(await columns.evaluate(d => getComputedStyle(d).alignContent), "start");
    assert.ok((await columns.boundingBox()).height < 450);
    const done = columns.getByRole("button", { name: "完了" });
    assert.ok((await done.boundingBox()).height <= 48);
    await page.setViewportSize({ width: 390, height: 275 });
    assert.ok(await columns.evaluate(d => d.clientHeight <= innerHeight && d.scrollHeight > d.clientHeight));
    await done.click();
    await columns.waitFor({ state: "hidden" });
    await resize(1280);
    await page.locator(".memo-pane").getByRole("button", { name: "編集", exact: true }).click();
    const memo = page.getByRole("textbox", { name: "メモ", exact: true });
    await memo.fill("編集中のメモを保持する");
    // 横並びのまま幅を狭めたときだけまとめに退避し、幅を戻すと入力ごと復元する。
    await resize(840);
    await selectedMode("まとめ・メモ");
    assert.deepEqual(await modes.getByRole("button").allTextContents(), ["まとめ・メモ", "字幕"]);
    assert.equal(await page.locator(".meeting-note .detail-caps").isVisible(), false);
    await resize(1280);
    await selectedMode("横並び");
    await page.locator(".meeting-note .detail-caps").waitFor();
    assert.equal(await memo.innerText(), "編集中のメモを保持する");
    const seek = page.getByRole("slider", { name: "再生位置" });
    await seek.press("Home");
    await seek.press("ArrowRight");
    const position = await seek.inputValue();
    assert.ok(Number(position) > 0);
    await button("一覧を閉じる").click();
    await button("一覧を表示").click();
    assert.equal(await seek.inputValue(), position);
    assert.equal(await memo.innerText(), "編集中のメモを保持する");
    // 会議の「前提・議題」にだけ簡易エディタを出す。折りたたんでもメモと混ざらない。
    const prep = page.locator(".meeting-note .prep-box");
    await prep.locator("summary").click();
    const topic = prep.getByRole("textbox", { name: "議題", exact: true });
    await topic.fill("次回の日程を決める");
    await topic.press("ControlOrMeta+a");
    await prep.getByRole("button", { name: "太字", exact: true }).click();
    await topic.locator("strong").waitFor();
    const background = prep.getByRole("textbox", { name: "前提条件", exact: true });
    await background.fill("候補は来週の午後");
    await prep.locator("summary").click();
    await prep.locator("summary").click();
    await topic.locator("strong").waitFor();
    assert.equal(await topic.textContent(), "次回の日程を決める");
    assert.equal(await background.textContent(), "候補は来週の午後");
    assert.equal(await memo.innerText(), "編集中のメモを保持する");
    // 議題の画像はタイムラインに二重登録せず、転送中の別欄の入力も失わない。
    await topic.press("End");
    await topic.press("Enter");
    await topic.evaluate(el => {
      window.imagePastes = 0;
      document.addEventListener("paste", () => ++window.imagePastes, { once: true });
      const data = new DataTransfer();
      const encoded = document.createElement("canvas").toDataURL().split(",")[1];
      data.items.add(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], "画面.png", { type: "image/png" }));
      el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
    });
    await background.fill("来週の午後に変更");
    await topic.locator(".prep-image-thumb").waitFor();
    assert.equal(await page.evaluate(() => window.imagePastes), 0);
    assert.equal(await prep.locator(".prep-file").filter({ hasText: "画面.png" }).getByRole("checkbox").isChecked(), false);
    await prep.locator("summary").click();
    await prep.locator("summary").click();
    await topic.locator(".prep-image-thumb").waitFor();
    assert.equal(await background.textContent(), "来週の午後に変更");
    assert.equal(await memo.innerText(), "編集中のメモを保持する");
    await fits(".prep-fields, .prep-field, .prep-box .memo-ed, .prep-box .memo-scroll");
    await prep.getByRole("button", { name: "「画面.png」を外す" }).click();
    await page.locator(".confirm").getByRole("button", { name: "外す", exact: true }).click();
    await topic.locator(".prep-image").waitFor({ state: "detached" });
    assert.equal(await prep.locator(".prep-file").filter({ hasText: "画面.png" }).count(), 0);
    assert.equal(await background.textContent(), "来週の午後に変更");
    await prep.locator("summary").click();
    await button("横並び").click();
    await page.locator(".meeting-note.is-split").waitFor();
    await button("字幕を書き出す").click();
    const exports = await page.getByRole("group", { name: "書き出す形式" }).innerText();
    for (const format of ["SRT", "WebVTT", "Markdown"]) assert.ok(exports.includes(format), exports);
    await page.keyboard.press("Escape");
    await button("まとめ・メモ").click();
    await resize(840);
    await resize(1280);
    await modes.getByRole("button", { name: "横並び" }).waitFor();
    await selectedMode("まとめ・メモ");
    await page.getByRole("searchbox", { name: /会議名/ }).fill("この名前はない試験会議");
    await page.getByText(/に一致する会議はありません/).first().waitFor();
    await button("絞り込みを解除").first().click();
    await page.locator(".meeting-note").waitFor();
    await nav("カレンダー").click();
    const views = page.getByRole("group", { name: "カレンダーの表示" });
    await views.getByRole("button", { name: "週", pressed: true }).waitFor();
    await page.locator(".cal-week").waitFor();
    for (const name of ["日", "月", "リスト", "週"]) {
      await views.getByRole("button", { name, exact: true }).click();
      await views.getByRole("button", { name, exact: true, pressed: true }).waitFor();
    }
    await resize(390);
    await views.getByRole("button", { name: "日", pressed: true }).waitFor();
    await fits(".app-bar, .cal-page, .cal-bar, .nav");
    await resize(1280);
    await nav("会社・人").click();
    await page.locator(".dir-entry a").first().click();
    await page.locator(".dir-index .mm-item[aria-pressed=true]").waitFor();
    await page.locator(".dir-title").first().fill("会社名を編集中");
    await resize(390);
    assert.equal(await page.locator(".dir-title").first().inputValue(), "会社名を編集中");
    await open("meeting/m-live");
    await page.locator(".live-header").waitFor();
    for (const width of [320, 390, 768, 900, 1280]) {
      await resize(width);
      await fits(".app-bar, .nav, .live, .live-header, .live-actions");
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("スマホの会議ノートは縦でタブ、横で左右。回転しても議題・画像・字幕の編集を保持する", { skip: !dist }, async () => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const { page, errors, open, button, resize, fits } = await preview(browser, true);
    await open("meeting/m-1127");
    const modes = page.getByRole("group", { name: "ノートの表示" });
    const selected = name => modes.getByRole("button", { name, exact: true, pressed: true }).waitFor();
    const main = page.locator(".meeting-note .detail-main");
    const caps = page.locator(".meeting-note .detail-tx-scroll");
    const checkWidth = () => fits(".app-bar, .mh-actions, .meeting-note, .note-header, .note-modes, .detail-body, .detail-main, .detail-caps, .detail-tx-scroll, .tx-tools, .prep-fields, .prep-box .memo-ed, .prep-box .memo-scroll, .prep-file-list");
    await selected("まとめ・メモ");
    assert.deepEqual(await modes.getByRole("button").allTextContents(), ["まとめ・メモ", "字幕"]);
    assert.equal(await caps.isVisible(), false);
    const prep = main.locator(".prep-box");
    await prep.locator("summary").tap();
    const topic = prep.getByRole("textbox", { name: "議題", exact: true });
    const background = prep.getByRole("textbox", { name: "前提条件", exact: true });
    await background.fill("縦向きで書いた前提");
    await topic.fill("画像を確認する");
    const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
    const chooser = page.waitForEvent("filechooser");
    await button("議題に画像を挿入").tap();
    await (await chooser).setFiles({ name: "説明用の画面.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    const image = topic.locator(".prep-image-thumb");
    await image.waitFor();
    await checkWidth();
    await button("字幕").tap();
    await selected("字幕");

    for (const [width, height] of [[844, 390], [667, 375], [568, 320]]) {
      await resize(width, height);
      await selected("横並び");
      assert.deepEqual(await modes.getByRole("button").allTextContents(), ["横並び", "まとめ・メモ", "字幕"]);
      assert.equal(await page.locator("#mh-history").isVisible(), false);
      const left = await main.boundingBox();
      const right = await caps.boundingBox();
      assert.ok(left.x + left.width <= right.x && left.height >= 130 && right.height >= 130, JSON.stringify({ left, right }));
      await checkWidth();
      await main.evaluate(el => { el.scrollTop = 40; });
      await caps.evaluate(el => { el.scrollTop = 72; });
      assert.equal(await main.evaluate(el => el.scrollTop), 40);
      assert.equal(await caps.evaluate(el => el.scrollTop), 72);
    }

    await caps.evaluate(el => { el.scrollTop = 0; });
    await button("字幕の操作").tap();
    await caps.locator(".cap-strip").waitFor();
    await button("字幕の操作").tap();
    await caps.locator(".tx-edit-btn").first().tap();
    const draft = caps.getByRole("textbox", { name: "発言の本文" });
    await draft.fill("横向きで編集中の字幕");
    await background.fill("前提も横向きで変更");
    await image.scrollIntoViewIfNeeded();
    await image.tap();
    assert.equal(await page.locator(".prep-image-preview[open]").count(), 0);
    await button("画像を拡大").tap();
    await page.locator(".prep-image-preview[open] button").tap();
    await checkWidth();
    await resize(390, 844);
    await selected("字幕");
    assert.equal(await draft.inputValue(), "横向きで編集中の字幕");
    await button("まとめ・メモ").tap();
    await selected("まとめ・メモ");
    assert.equal(await background.textContent(), "前提も横向きで変更");
    assert.ok(await image.isVisible());
    await resize(844, 390);
    await selected("横並び");
    await button("字幕").tap();
    await resize(390, 844);
    await selected("まとめ・メモ");
    await resize(844, 390);
    await selected("字幕");
    assert.equal(await main.isVisible(), false);
    await button("横並び").tap();
    assert.ok(await image.isVisible());
    assert.equal(await draft.inputValue(), "横向きで編集中の字幕");
    await button("一覧を表示").tap();
    await page.locator("#mh-history").waitFor();
    await button("一覧を閉じる").tap();
    assert.equal(await draft.inputValue(), "横向きで編集中の字幕");
    await checkWidth();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
