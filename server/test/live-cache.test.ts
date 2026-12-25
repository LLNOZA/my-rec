import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SCHEMA, migrateStore } from "../src/store.ts";
import { cacheLive, clearLive, liveCaptures, liveHeads, liveRows } from "../src/liveCache.ts";

function setup(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(SCHEMA);
  migrateStore(db);
  return db;
}

const now = Date.parse("2026-11-01T12:00:00Z");
const ttl = 15 * 60_000;
const utt = { id: "u", speaker: "me", speakerName: "田中", startMs: 1000, endMs: 3000, text: "字幕", revision: 0, hidden: false };

test("未同期の会議でタイトル・状態・文字起こし・字幕を取得。通常同期と連番を分ける", t => {
  const db = setup(t);
  const startedAt = "2026-11-01T11:59:55Z";
  cacheLive(db, "a", "m", "title", { title: "以前" }, now);
  cacheLive(db, "a", "m", "title", { title: "会議" }, now);
  cacheLive(db, "a", "m", "status", { status: "active", startedAt }, now);
  cacheLive(db, "a", "m", "run", { state: "running", tracks: [{ device: "保存しない" }] }, now);
  cacheLive(db, "a", "m", "utterance", { ...utt, meetingId: "m", extra: "保存しない" }, now + 1);
  const [row] = liveRows(db, "a", "m", now + 1);
  const updatedAt = new Date(now + 1).toISOString();
  assert.deepEqual(row, { id: "u", speaker: "mic", speakerName: "田中", startMs: 1000, endMs: 3000,
    text: "字幕", revision: 0, hiddenReason: null, receivedAt: updatedAt, seq: row.seq });
  assert.deepEqual(liveHeads(db, "a", now + 1), [{ id: "m", title: "会議", status: "active", runStatus: "running", startedAt, updatedAt, seq: row.seq }]);
  assert.equal(db.prepare("SELECT 1 FROM live_cache WHERE value LIKE '%保存しない%'").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM sync_docs").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM counters WHERE name = 'sync_seq'").get(), undefined);
});

test("同時刻の遅着・訂正・再送を区別し、非表示後は本文を残さない", t => {
  const db = setup(t);
  const send = (changes: object) => cacheLive(db, "a", "m", "utterance", { ...utt, ...changes }, now);
  const read = () => liveRows(db, "a", "m", now);
  send({});
  const initial = read()[0].seq;
  send({});
  assert.equal(read()[0].seq, initial);
  send({ id: "late", startMs: 0, speaker: "browser" });
  send({ revision: 1, text: "訂正版", speakerName: undefined });
  const [late, revised] = read();
  assert.ok(late.seq > initial && revised.seq > late.seq);
  assert.equal(late.speaker, "browser");
  assert.equal(revised.speakerName, "田中");
  send({});
  assert.deepEqual(read(), [late, revised]);
  send({ revision: 1, hidden: true, text: "訂正版" });
  send({ revision: 1, hidden: false, text: "訂正版" });
  const hidden = read()[1];
  assert.ok(hidden.seq > revised.seq && hidden.hiddenReason);
  assert.equal(hidden.text, "");
  assert.equal(db.prepare("SELECT 1 FROM live_cache WHERE value LIKE '%訂正版%'").get(), undefined);
});

test("同一IDでもユーザーと会議で分離し、同期で所有者が確定した後や削除後に読ませない", t => {
  const db = setup(t);
  cacheLive(db, "a", "m", "utterance", utt, now);
  cacheLive(db, "a", "n", "utterance", utt, now);
  assert.deepEqual(liveRows(db, "b", "m", now), []);
  cacheLive(db, "b", "m", "utterance", { ...utt, text: "別人" }, now);
  assert.equal(liveRows(db, "a", "m", now)[0].text, "字幕");
  assert.deepEqual(liveHeads(db, "a", now).map(h => h.id), ["n", "m"]);
  db.exec("INSERT INTO sync_docs (id, seq, updated_at, user_id) VALUES ('m', 1, 'now', 'a')");
  assert.deepEqual(liveHeads(db, "b", now), []);
  assert.deepEqual(liveRows(db, "b", "m", now), []);
  cacheLive(db, "b", "m", "title", { title: "越境" }, now);
  assert.equal(db.prepare("SELECT 1 FROM live_cache WHERE value = '越境'").get(), undefined);
  assert.equal(liveRows(db, "a", "m", now).length, 1);
  db.exec("UPDATE sync_docs SET deleted = 1 WHERE id = 'm'");
  assert.deepEqual(liveRows(db, "a", "m", now), []);
  assert.deepEqual(liveHeads(db, "a", now).map(h => h.id), ["n"]);
  clearLive(db, "a", "m");
  cacheLive(db, "a", "m", "utterance", utt, now);
  assert.equal(db.prepare("SELECT 1 FROM live_cache WHERE user_id = 'a' AND meeting_id = 'm'").get(), undefined);
  assert.equal(liveRows(db, "a", "n", now).length, 1);
});

test("同期前にボットの持ち主が分かったときも、他人の会議を除外する", t => {
  const db = setup(t);
  cacheLive(db, "b", "m", "utterance", utt, now);
  db.exec(`INSERT INTO tokens (id, name, token_hash, created_at, user_id) VALUES ('t', '端末', 'test', 'now', 'a');
    INSERT INTO bots (id, token_id, user_id, meeting_id, meeting_url, bot_name, status, created_at, updated_at)
    VALUES ('bot', 't', 'a', 'm', '', 'テスト', 'recording', 'now', 'now')`);
  cacheLive(db, "a", "m", "utterance", utt, now);
  assert.deepEqual(liveHeads(db, "b", now), []);
  assert.deepEqual(liveRows(db, "b", "m", now), []);
  assert.equal(liveRows(db, "a", "m", now).length, 1);
});

test("受信から15分で行ごとに失効し、他ユーザーのアクセスでも掃除する。全削除後も連番を戻さない", t => {
  const db = setup(t);
  cacheLive(db, "a", "m", "utterance", utt, now);
  cacheLive(db, "a", "m", "title", { title: "継続中" }, now + 1);
  const seq = liveHeads(db, "a", now + 1)[0].seq;
  assert.equal(liveRows(db, "a", "m", now + ttl - 1).length, 1);
  assert.deepEqual(liveRows(db, "a", "m", now + ttl), []);
  assert.equal(liveHeads(db, "a", now + ttl).length, 1);
  liveHeads(db, "b", now + ttl + 1);
  assert.equal(db.prepare("SELECT 1 FROM live_cache").get(), undefined);
  cacheLive(db, "a", "m", "utterance", utt, now + ttl + 2);
  assert.ok(liveRows(db, "a", "m", now + ttl + 2)[0].seq > seq);
});

test("キャプチャは 1 枚 1 行で覚え、変わったものだけ連番を進める。形の違う項目・消えたもの・上限を超えたものは残さない", t => {
  const db = setup(t);
  const cap = (id: string, ms = 0, changes = {}) => ({ id, ms, file: `cap-${id}.jpg`, width: 10, height: 10, source: "Zoom", uploaded: false, ...changes });
  const send = (value: unknown, at = now, key = "captures") => cacheLive(db, "a", "m", "extra", { key, value }, at);
  const read = (at = now) => liveCaptures(db, "a", "m", at);
  send([cap("x")], now, "notes");
  send("x");
  send([null, 1, cap("a b"), cap("n", -1), cap("n", 1.5), cap("n", 0, { file: "../cap-n.jpg" }), cap("n", 0, { file: "cap-n.svg" }), cap("n", 0, { file: "bot-n.mp4" })]);
  assert.deepEqual(liveHeads(db, "a", now), []);

  cacheLive(db, "a", "m", "utterance", utt, now);
  send([cap("a", 1), cap("b", 2, { source: "長\n" + "い".repeat(600) })]);
  const [a, b] = read();
  assert.deepEqual(a, { id: "a", ms: 1, file: "cap-a.jpg", source: "Zoom", uploaded: false, seq: a.seq });
  assert.equal(b.source, "長 " + "い".repeat(126));
  assert.equal(liveRows(db, "a", "m", now).length, 1);
  assert.equal(liveHeads(db, "a", now)[0].seq, b.seq);
  send([cap("a", 1, { uploaded: true }), cap("b", 2, { source: b.source })]);
  const sent = read().find(c => c.id === "a")!;
  assert.ok(sent.uploaded && sent.seq > b.seq);
  assert.equal(read().find(c => c.id === "b")!.seq, b.seq);
  send([cap("a", 1)], now + 1);
  assert.deepEqual(read(), [sent]);
  assert.deepEqual(liveCaptures(db, "b", "m", now), []);
  assert.deepEqual(read(now + ttl), [sent]);
  assert.deepEqual(read(now + ttl + 1), []);

  cacheLive(db, "a", "m", "utterance", utt, now);
  send(Array.from({ length: 201 }, (_, i) => cap(`c${i}`, i)));
  assert.equal(read().length, 200);
  assert.equal(read()[0].id, "c1");
  assert.equal(liveRows(db, "a", "m", now).length, 1);
  send([]);
  assert.deepEqual(read(), []);
});

test("不正なデータや不要な通知は保存せず、件数の上限を超えたら古いものから除く", t => {
  const db = setup(t);
  for (const changes of [{ id: "" }, { id: "x".repeat(129) }, { meetingId: "n" }, { endMs: 0 },
    { text: "x".repeat(8193) }, { hidden: "true" }, { startMs: NaN }, { revision: -1 }]) {
    cacheLive(db, "a", "m", "utterance", { ...utt, ...changes }, now);
  }
  for (const kind of ["extra", "speaking", "gap", "run", "title", "status"]) cacheLive(db, "a", "m", kind, utt, now);
  assert.deepEqual(liveHeads(db, "a", now), []);
  for (let i = 0; i <= 512; i++) cacheLive(db, "a", "m", "utterance", { ...utt, id: String(i) }, now);
  const rows = liveRows(db, "a", "m", now);
  assert.equal(rows.length, 512);
  assert.equal(rows[0].id, "1");
  for (let i = 0; i < 16; i++) cacheLive(db, "a", String(i), "title", { title: "会議" }, now);
  assert.equal(liveHeads(db, "a", now).length, 16);
  assert.deepEqual(liveRows(db, "a", "m", now), []);
});
