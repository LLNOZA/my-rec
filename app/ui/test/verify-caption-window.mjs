// npm run build 後、Playwright + Chromium のある試験環境で MYREC_UI_DIST=dist node --test test/verify-caption-window.mjs
// 外部リクエストを遮断し、生成物と架空の IPC のみで表示を確認する。
import { test } from "node:test";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { resolve } from "node:path";
test("共有窓のビルド済みUI", { skip: !process.env.MYREC_UI_DIST }, async () => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const built = resolve(process.env.MYREC_UI_DIST);
  const browser = await chromium.launch({ headless: true });
  const errors = [];
  try {
    const context = await browser.newContext({ viewport: { width: 1120, height: 650 }, locale: "ja-JP" });
    context.on("weberror", e => errors.push(e.error().message));
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.hostname !== "tauri.localhost") return route.abort();
      return route.fulfill({ path: resolve(built, url.pathname.slice(1) || "index.html") });
    });
    const p = await context.newPage();
    p.setDefaultTimeout(5000);
    const files = [];
    p.on("request", req => files.push(req.url()));
    await p.addInitScript(() => {
      const initial = { epoch: 1, sequence: 1, state: "ready", theme: "dark", scale: "normal", rows: [] };
      window.calls = [];
      const flagged = window.name === "flag";
      if (flagged) window.__MYREC_CAPTION__ = true;
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: flagged ? "main" : "caption-123" } },
        transformCallback(fn) { window.deliver = fn; return 1; },
        async invoke(cmd, args) {
          window.calls.push(cmd);
          if (cmd !== "caption_ready" || args.channel.id !== 1) throw new Error("共有窓のコマンドが不正です");
          return initial;
        },
      };
      let index = 0;
      window.send = update => window.deliver({ index: index++, message: { ...initial, state: "live", ...update } });
    });
    await p.goto("https://tauri.localhost/?call=start#/meeting/secret");
    await p.waitForSelector(".center");
    assert.equal(await p.title(), "myrec 字幕");
    assert.deepEqual(await p.evaluate(() => calls), ["caption_ready"]);
    assert.ok(files.every(f => f.startsWith("https://tauri.localhost/") && !/mountApp|mock|WebLogin/.test(f)));
    const lines = [
      ["まずは何人で試せますか？", "How many people can join the trial?"],
      ["10名まで、2週間無料で試せます。", "Up to 10 people can try it free for two weeks."],
      ["来週の月曜に始められますか？", "Could we start next Monday?"],
      ["はい。金曜までに招待を送ります。", "Yes. I’ll send the invitations by Friday."],
      ["先にメールアドレスが必要ですか？", "Do you need our email addresses first?"],
      ["代表の方のアドレスだけで結構です。", "We just need the team lead’s email address."],
    ].map(([ja, en], i) => ({ rowKey: String(i), ja, en, who: i % 2 ? "A" : "B", from: i % 2 ? "ja" : "en", status: "ok" }));
    const send = data => p.evaluate(payload => window.send(payload), data);
    const fits = () => p.evaluate(() => {
      const area = document.querySelector(".rows").getBoundingClientRect();
      return [...document.querySelectorAll(".cell, .pair")].every(el => {
        const box = el.getBoundingClientRect();
        return box.top >= area.top - 1 && box.bottom <= area.bottom + 1 && box.left >= area.left - 1 &&
          box.right <= area.right + 1 && el.scrollWidth <= el.clientWidth + 1;
      });
    });
    await send({ sequence: 2, rows: lines });
    assert.equal(await p.locator(".pair").count(), 6);
    assert.equal(await p.locator("button,select,input,textarea,a").count(), 0);
    assert.ok(await fits());
    await p.setViewportSize({ width: 640, height: 480 });
    await p.waitForTimeout(120);
    assert.ok(await p.locator(".pair").count() >= 4);
    assert.ok(await fits());
    await send({ sequence: 3, rows: [{ ...lines[0], status: "pending" }] });
    assert.equal(await p.locator(".pending").textContent(), "翻訳中…");
    await send({ sequence: 4, rows: [{ ...lines[1], status: "error", ja: "<img src='bad'>", en: "secret" }] });
    assert.equal(await p.locator(".pending").textContent(), "Translation unavailable");
    assert.equal(await p.locator("img").count(), 0);
    assert.doesNotMatch(await p.locator("body").textContent(), /secret/);
    await send({ epoch: 2, sequence: 1, state: "hidden", rows: lines });
    await send({ epoch: 1, sequence: 7, rows: lines });
    await send({ epoch: 2, sequence: 1, rows: lines });
    assert.equal(await p.locator(".pair").count(), 0);
    assert.match(await p.locator("body").textContent(), /Captions paused/);
    await p.setViewportSize({ width: 480, height: 360 });
    await p.waitForTimeout(100);
    await p.clock.install();
    const ja = "当日の申し込みは4月30日が期限です。\n月額15,000円で利用できます。";
    const en = "The deadline is April 30.\nThe base fee is ¥15,000 per month.";
    const long = { ...lines[1], ja: ja.repeat(9), en: en.repeat(9) };
    await send({ epoch: 3, sequence: 1, theme: "light", scale: "large", rows: [long] });
    let japanese = "", english = "";
    for (let i = 0; i < 20 && japanese !== long.ja; i++) {
      assert.ok(await fits());
      assert.ok(await p.locator(".pair").evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
      japanese += await p.locator(".cell[lang=ja]").textContent();
      english += await p.locator(".cell[lang=en]").textContent();
      await p.clock.fastForward(4500);
    }
    assert.equal(japanese, long.ja);
    assert.equal(english, long.en);
    await send({ epoch: 4, sequence: 1, state: "ended" });
    await p.clock.fastForward(20000);
    assert.equal(await p.locator(".pair").count(), 0);
    assert.match(await p.locator("body").textContent(), /Captions ended/);
    await p.evaluate(() => { window.name = "flag"; });
    await p.reload();
    await p.waitForSelector(".center");
    assert.deepEqual(await p.evaluate(() => calls), ["caption_ready"]);
    assert.ok(files.every(f => f.startsWith("https://tauri.localhost/") && !/mountApp|mock|WebLogin/.test(f)));
    assert.deepEqual(errors, []);
    console.log("共有窓の分離・6組/4組以上・非表示後の遅着・長文の全ページ・終了を確認しました");
  } finally { await browser.close(); }
});
