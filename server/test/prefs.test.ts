import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.ts";

const URL = "https://meet.google.com/abc-defg-hij";

test("17.41 ボットの名前は全端末で同じ。保存した名前で呼ぶ（端末が古い名前を送ってきても）", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    assert.deepEqual((await c.req("GET", "/v1/prefs")).json, { botName: null, updatedAt: null });
    // まだ決めていなければ、端末の送った名前
    await c.req("POST", "/v1/bots", { meetingId: "a", meetingUrl: URL, botName: "端末の名前", chatMessage: null });
    assert.equal(c.botNameOf("a"), "端末の名前");
    // ブラウザで変える → iPhone（別の端末）から読める
    const put = await c.req("PUT", "/v1/prefs", { botName: "  山田の録音  " });
    assert.equal(put.json.botName, "山田の録音");
    assert.equal((await c.req("GET", "/v1/prefs", undefined, c.newToken("iPhone"))).json.botName, "山田の録音");
    // 古い端末が前の名前を送っても、保存した名前で呼ぶ
    await c.req("POST", "/v1/bots", { meetingId: "b", meetingUrl: URL, botName: "myrec 録音", chatMessage: null });
    assert.equal(c.botNameOf("b"), "山田の録音");
    // ほかのユーザーには関係しない
    assert.equal((await c.req("GET", "/v1/prefs", undefined, c.otherUserToken())).json.botName, null);
    assert.equal((await c.req("PUT", "/v1/prefs", { botName: "  " })).status, 400);
  } finally { await c.close(); }
});
