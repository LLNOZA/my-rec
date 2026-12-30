// MYREC_MAC_DIST と MYREC_WEB_DIST にビルド結果を指定。Playwright の通信を全て試験用の応答に置き換える。
import { createRequire } from "node:module";
import { test } from "node:test";
import { resolve } from "node:path";
import assert from "node:assert/strict";

const { MYREC_MAC_DIST: mac, MYREC_WEB_DIST: web, MYREC_UI_REPORTS: reports } = process.env;
test("Speechmatics の本人用設定がブラウザと Mac で相互に反映される", { skip: !mac || !web }, async () => {
  const { chromium } = createRequire(import.meta.url)("playwright");
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: "ja-JP" });
  const errors = [];
  context.on("weberror", e => errors.push(e.error().message));
  await context.routeWebSocket("**/*", ws => ws.close());
  const account = { configured: false, verified: null, updatedAt: null };
  let updates = 0, checks = 0, copies = 0, pass = true, local = false;
  const save = present => Object.assign(account, { configured: present, updatedAt: String(++updates), verified: null });
  const verify = () => { checks++; account.verified = pass; return { ok: pass, message: "INTERNAL_RESULT_DO_NOT_DISPLAY" }; };
  const ui = async native => {
    const p = await context.newPage();
    p.setDefaultTimeout(5000);
    const url = native ? "https://mac.invalid" : "https://web.invalid";
    await p.route("**/*", async route => {
      const req = route.request(), path = new URL(req.url());
      if (path.origin !== url) return route.abort();
      const name = path.pathname;
      if (!name.startsWith("/v1/")) return route.fulfill({ path: resolve(native ? mac : web, name.slice(1) || "index.html") });
      if (name === "/v1/speechmatics" && req.method() === "PUT") save(Boolean(req.postDataJSON().key));
      const routes = {
        "/v1/me": { user: { id: "demo", email: "sample@example.invalid", role: "member", name: "テスト用メンバー" } },
        "/v1/usage": { botMinutes: 0 }, "/v1/vocabulary": { terms: [] }, "/v1/prefs": {}, "/v1/sync/stats": { files: false },
        "/v1/speechmatics": account,
      };
      if (name === "/v1/speechmatics/test" && req.method() === "POST") return route.fulfill({ json: verify() });
      if (name in routes) return route.fulfill({ json: routes[name] });
      return route.fulfill({ status: 404, json: { error: "fixture" } });
    });
    if (native) {
      await p.exposeFunction("nativeKey", (cmd, present) => {
        if (cmd === "speechmatics_status") return { ...account, scope: local ? "local" : "account", syncError: null, hasLocal: true, hasExisting: true, meetingId: null, active: false };
        if (cmd === "test_speechmatics_key") return verify();
        if (cmd === "set_speechmatics_key") save(present);
        if (cmd === "import_speechmatics_key") { copies++; save(true); }
      });
      await p.addInitScript(() => {
        let sequence = 0;
        window.__TAURI_INTERNALS__ = {
          metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
          transformCallback() { return ++sequence; },
          unregisterCallback() {},
          async invoke(cmd, args = {}) {
            if (cmd.includes("speechmatics")) return nativeKey(cmd, !!args.key);
            if (cmd === "plugin:event|listen") return args.handler;
            if (cmd === "plugin:event|unlisten") return;
            if (cmd === "get_settings") return { serverUrl: "https://web.invalid", serverTokenSet: true, accountEmail: "sample@example.invalid",
              accountName: "テスト用メンバー", defaultEngine: "mac", language: "ja-JP", botName: "myrec", browser: "Chrome", calendarEnabled: false };
            if (cmd === "get_sync_status") return { state: "idle" };
            if (cmd === "get_usage") return { botMinutes: 0 };
            if (cmd === "get_vocabulary" || cmd.startsWith("list_")) return [];
            if (cmd === "web_live_meeting") return null;
            throw new Error("試験用の未設定項目");
          },
        };
        window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
      });
    } else await p.addInitScript(() => localStorage.setItem("myrec.webToken", "fixture"));
    await p.goto(url + "/#/settings");
    const section = p.locator("section.speech-settings");
    const button = name => section.getByRole("button", { name, exact: true });
    const field = section.locator('input[type=password]');
    const wait = text => section.getByText(text, { exact: true }).waitFor();
    const focus = () => p.evaluate(() => window.dispatchEvent(new Event("focus")));
    const screenshot = async name => {
      if (reports) await p.screenshot({ path: resolve(reports, name + ".png") });
    };
    await p.locator(".settings-nav").getByRole("button", { name: "Speechmatics", exact: true }).click();
    await p.waitForTimeout(650);
    await field.waitFor();
    await p.locator(".settings-nav button.on", { hasText: "Speechmatics" }).waitFor();
    return { p, section, button, field, wait, focus, screenshot };
  };
  try {
    const w = await ui(false);
    await w.wait("未登録");
    await w.field.fill("synthetic-input-A");
    await w.field.press("Enter");
    assert.equal(updates, 0);
    await w.button("保存して接続を確認").click();
    await w.wait("認証OK");
    assert.equal(checks, 1);
    assert.equal(await w.field.inputValue(), "");
    await w.screenshot("web-member");
    const m = await ui(true);
    await m.wait("認証OK");
    await m.screenshot("mac-account");
    await w.field.fill("synthetic-input-B");
    pass = false;
    await m.field.fill("synthetic-input-C");
    await m.button("変更して接続を確認").click();
    await m.wait("認証を確認できませんでした");
    await w.focus();
    await w.wait("認証を確認できませんでした");
    assert.ok(await w.field.evaluate(el => el.value === "synthetic-input-B"));
    await w.button("変更して接続を確認").click();
    await w.section.getByText(/登録状況が変わりました/).waitFor();
    assert.equal(updates, 2);
    await w.field.fill("");
    pass = true;
    await w.button("接続を確認").click();
    await w.wait("認証OK");
    await w.button("キーを削除").click();
    await w.p.getByRole("button", { name: "削除する", exact: true }).click();
    await w.wait("未登録");
    await m.focus();
    await m.wait("未登録");
    assert.equal(copies, 0);
    await m.screenshot("mac-copy");
    await m.button("この Mac のキーをアカウントにコピー").click();
    await m.p.getByRole("button", { name: "コピーして接続を確認", exact: true }).click();
    await m.wait("認証OK");
    assert.equal(copies, 1);
    await w.focus();
    await w.wait("登録済み");
    await m.button("キーを削除").click();
    await m.p.getByRole("button", { name: "削除する", exact: true }).click();
    await m.wait("未登録");
    await w.focus();
    await w.wait("未登録");
    local = true;
    await m.focus();
    await m.wait("この Mac のみ");
    assert.equal(await m.button("この Mac のキーをアカウントにコピー").count(), 0);
    for (const screen of [m, w]) {
      const exposed = await screen.p.evaluate(() =>
        /synthetic-input|INTERNAL_RESULT_DO_NOT_DISPLAY/.test(document.body.innerText + JSON.stringify(localStorage) + JSON.stringify(sessionStorage)));
      assert.equal(exposed, false);
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
