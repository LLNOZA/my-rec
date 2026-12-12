import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { Directory, DIR_READ_TOOLS, DIR_WRITE_TOOLS, callDirTool, handleDirHttp } from "../src/directory.ts";

const now = "2026-12-12T01:00:00.000Z";
const event = { id: "web", calendarId: "g:work", uid: "series@example.test", start: "2026-12-12T10:00:00+09:00" };
const mac = { ...event, id: "mac", calendarId: "local", start: now };
const next = { ...event, start: "2026-12-19T01:00:00Z" };

function fixture(t: { after(fn: () => void): void }) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const user = new Directory(db, "owner", { kind: "user", tokenId: null }, now);
  const ai = new Directory(db, "owner", { kind: "ai", tokenId: null }, now);
  const other = new Directory(db, "other", { kind: "user", tokenId: null }, now);
  const c = user.createCompany({ name: "TestCo" }).company.id;
  const p = user.createPerson({ name: "Test One", emails: ["one@test.example"], companyId: c, profile: { hobbies: "散歩" } }).person.id;
  const p2 = user.createPerson({ name: "Test Two" }).person.id;
  let seq = 0;
  const record = (id: string, calendarEvent: unknown, participants: unknown[] = []) => {
    const doc = { calendarEvent, participants, meeting: { title: "同名定例" } };
    db.prepare("INSERT OR REPLACE INTO sync_docs (id, seq, deleted, data, updated_at, user_id, meta, started_at) VALUES (?, ?, 0, ?, ?, 'owner', '{}', ?)").run(id, ++seq, JSON.stringify(doc), now, now);
    user.indexDoc(id, doc);
  };
  return { db, user, ai, other, c, p, p2, record };
}

test("private event links: HTTP lookup, edit, replay, owner isolation, no calendar or meeting mutation", async t => {
  const { user, other, c, p, p2, db } = fixture(t);
  const http = (method: string, path: string, data: unknown) => handleDirHttp(user, method, "/v1/dir/events/" + path, new URLSearchParams(), async () => data);
  const before = JSON.stringify(event);
  const data = { event, personIds: [p, p, p2], companyIds: [c] };
  await http("POST", "links", data);
  const linked = user.getEventLinks(mac);
  assert.equal(linked.people.length, 2);
  assert.equal(linked.people.find(x => x.id === p)?.profile?.hobbies, "散歩");
  assert.equal(linked.companies[0].id, c);
  assert.deepEqual(await http("POST", "lookup", { event }), linked);
  assert.equal((await http("POST", "links", data) as {logId: number | null}).logId, null);
  assert.equal(JSON.stringify(event), before);
  assert.equal(db.prepare("SELECT * FROM sync_docs").all().length, 0);
  assert.deepEqual(other.getEventLinks(event), { people: [], companies: [] });
  assert.throws(() => other.changeEventLinks(event, [p], [], false));
  assert.throws(() => user.changeEventLinks(event, [p], ["bad"], true));
  assert.deepEqual(user.getEventLinks(event), linked);
  await http("DELETE", "links", { event, personIds: [p], companyIds: [c] });
  assert.deepEqual(user.getEventLinks(event).people.map(x => x.id), [p2]);
  assert.deepEqual(user.getEventLinks(event).companies, []);
});

test("only the explicitly linked occurrence inherits, even on late link, duplicate sync, detach, and relink", t => {
  const { user, p, p2, c, record } = fixture(t);
  user.changeEventLinks(event, [p], [c], false);
  record("first", mac);
  record("second", next);
  record("other", { ...event, uid: "unrelated" });
  record("none", null);
  record("first", mac);
  assert.deepEqual(user.meetingIndex(), { first: { people: [p], companies: [{ id: c, name: "TestCo" }] } });
  assert.equal(user.getPerson(p).meetings.length, 1);
  user.linkMeeting("first", [{ id: p2 }], []);
  record("first", { detached: true });
  assert.deepEqual(user.getMeeting("first").people.map(x => x.id), [p2]);
  record("none", mac);
  assert.equal(user.getMeeting("none").people[0].id, p);
  record("none", next);
  assert.equal(user.getMeeting("none").people.length, 0);
  user.changeEventLinks(next, [p], [], false);
  assert.equal(user.getCompany(c).meetings.length, 2);
  record("second", next, [{ name: "Test One", email: "one@test.example" }]);
  assert.equal(user.getMeeting("second").people.length, 1);
  user.changeEventLinks(next, [p], [], true);
  assert.equal(user.getMeeting("second").people.length, 1); // 独立したメール一致は残る
  assert.equal(user.getMeeting("none").people.length, 0);
});

test("meeting overrides, MCP user locks and undo survive sync and never re-add a manual exclusion", t => {
  const { user, ai, p, p2, c, record } = fixture(t);
  user.changeEventLinks(event, [p], [c], false);
  record("first", event);
  assert.throws(() => ai.unlinkMeeting("first", [p], []));
  assert.throws(() => ai.unlinkMeeting("first", [], [c]));
  assert.throws(() => ai.changeEventLinks(mac, [p], [], true));
  const hidden = user.unlinkMeeting("first", [p], [c]);
  record("first", event);
  assert.deepEqual(user.meetingIndex(), {});
  assert.equal(user.getEventLinks(event).people.length, 1);
  user.undo(hidden.logId!);
  assert.equal(user.getMeeting("first").people[0].id, p);
  const removed = user.changeEventLinks(mac, [p], [], true);
  assert.throws(() => ai.changeEventLinks(event, [p2, p], [], false));
  assert.equal(user.getEventLinks(event).people.length, 0);
  user.undo(removed.logId!);
  assert.equal(user.getEventLinks(mac).people.length, 1);
});

test("MCP event tools use directory write permissions, change logs and a scoped fallback ID", t => {
  const { ai, user, c, p } = fixture(t);
  assert.ok(DIR_READ_TOOLS.some(x => x.name === "get_event_links"));
  assert.ok(["link_event", "unlink_event"].every(name => DIR_WRITE_TOOLS.some(x => x.name === name)));
  const args = { id: "id1", calendarId: "local", start: now, person_ids: [p], company_ids: [c] };
  const writes: string[] = [];
  const call = (tool: string) => callDirTool(ai, tool, args, name => writes.push(name))!;
  assert.equal(call("link_event").isError, false);
  assert.deepEqual(call("get_event_links").structuredContent, user.getEventLinks(args));
  assert.equal(user.getEventLinks({ ...args, calendarId: "other" }).people.length, 0);
  assert.equal(call("unlink_event").isError, false);
  assert.deepEqual(writes, ["link_event", "unlink_event"]);
  assert.equal(user.getEventLinks(args).people.length, 0);
  for (const invalid of [{ start: now }, { uid: "abc" }, { ...args, start: "invalid" }, { ...args, detached: true }]) {
    assert.throws(() => user.getEventLinks(invalid));
  }
});

test("legacy meetings, directory merge, delete and undo keep event links consistent", t => {
  const { db, user, c, p, p2, record } = fixture(t);
  record("old", event);
  db.prepare("DELETE FROM dir_meeting_events").run();
  user.changeEventLinks(event, [p], [c], false);
  assert.equal(user.getMeeting("old").people[0].id, p);
  const merge = user.mergePeople(p2, [p]);
  assert.equal(user.getEventLinks(event).people[0].id, p2);
  user.undo(merge.logId!);
  assert.equal(user.getEventLinks(event).people[0].id, p);
  const drop = user.deleteCompany(c);
  assert.equal(user.getEventLinks(event).companies.length, 0);
  user.undo(drop.logId!);
  assert.equal(user.getEventLinks(event).companies[0].id, c);
});
