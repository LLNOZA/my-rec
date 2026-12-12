import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { Directory, DIRECTORY_SCHEMA, DIR_WRITE_TOOLS, callDirTool, handleDirHttp } from "../src/directory.ts";
import type { SqlDb } from "../src/sql.ts";

const now = "2026-12-12T00:00:00.000Z";
function fixture() {
  const db = openDb(":memory:");
  const ai = new Directory(db, "test-user", { kind: "ai", tokenId: null }, now);
  const user = new Directory(db, "test-user", { kind: "user", tokenId: null }, "2026-12-12T01:00:00.000Z");
  const insert = db.prepare("INSERT INTO sync_docs (id, seq, deleted, data, updated_at, user_id, meta, started_at) VALUES (?, ?, ?, '{}', ?, ?, '{}', ?)");
  insert.run("own", 1, 0, now, "test-user", now);
  insert.run("foreign", 2, 0, now, "other-user", now);
  insert.run("deleted", 3, 1, now, "test-user", now);
  return { db, ai, user };
}

test("profile: lists share one user-scoped query per load and refresh after writes", () => {
  const { db, ai, user } = fixture();
  try {
    const c = ai.createCompany({ name: "試験会社", profile: { business: "事業" } }).company;
    const p = ai.createPerson({ name: "試験人物", companyId: c.id, profile: { hobbies: "読書" }, source_meeting_id: "own" }).person;
    ai.createPerson({ name: "プロフィールなし" });
    ai.createCompany({ name: "プロフィールなし会社" });
    ai.linkMeeting("own", [{ id: p.id }], [c.id]);
    // 同じ参照 ID の別ユーザー行でも混ざらない。
    db.prepare("INSERT INTO dir_profiles VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("other-user", "person", p.id, "hobbies", "別人の値", "ai", null, now, 0);
    let reads = 0;
    const counted: SqlDb = {
      exec: (sql) => db.exec(sql),
      prepare(sql) {
        const stmt = db.prepare(sql);
        return {
          run: (...params) => stmt.run(...params),
          get: (...params) => { if (/SELECT .*FROM dir_profiles\b/i.test(sql)) reads++; return stmt.get(...params); },
          all: (...params) => { if (/SELECT .*FROM dir_profiles\b/i.test(sql)) reads++; return stmt.all(...params); },
        };
      },
    };
    const dir = new Directory(counted, "test-user", { kind: "ai", tokenId: null }, now);
    const once = <T>(read: () => T): T => {
      reads = 0;
      const result = read();
      assert.equal(reads, 1);
      return result;
    };
    const people = once(() => dir.listPeople({ limit: 50, offset: 0 })).people;
    assert.deepEqual(people.find((x) => x.id === p.id)?.profileMeta, p.profileMeta);
    assert.deepEqual(people.find((x) => x.id === p.id)?.profile, p.profile);
    assert.equal(people.find((x) => x.name === "プロフィールなし")?.profile, undefined);
    assert.deepEqual(once(() => dir.listCompanies("", 50, 0)).companies.find((x) => x.id === c.id)?.profile, c.profile);
    const overview = once(() => dir.overview());
    assert.equal(overview.people.length, 2);
    assert.equal(overview.companies.length, 2);
    assert.deepEqual(once(() => dir.getCompany(c.id)).people[0].profile, p.profile);
    assert.deepEqual(once(() => dir.getMeeting("own")).companies[0].profileMeta, c.profileMeta);
    reads = 0;
    dir.meetingIndex();
    assert.equal(reads, 0);
    user.updatePerson(p.id, { profile: { hobbies: "" } });
    const updated = once(() => dir.getPerson(p.id)).person;
    assert.equal(updated.profile?.hobbies, "");
    assert.equal(updated.profileMeta?.hobbies.locked, true);
  } finally { db.close(); }
});

test("profile: HTTP/MCP nested patches, provenance, manual clear and protection", async () => {
  const { db, ai, user } = fixture();
  try {
    db.exec(DIRECTORY_SCHEMA); // Existing DB initialization is idempotent.
    const p = ai.createPerson({ name: "試験人物", profile: { hobbies: "読書", department: "開発" }, source_meeting_id: "own" }).person;
    assert.deepEqual(p.profileMeta?.hobbies, { source: "ai", meetingId: "own", updatedAt: now, locked: false });
    const patch = await handleDirHttp(user, "PATCH", `/v1/dir/people/${p.id}`, new URLSearchParams(), async () => ({ profile: { hobbies: "" } })) as ReturnType<Directory["updatePerson"]>;
    assert.deepEqual(patch.person.profile, { department: "開発", hobbies: "" });
    assert.equal(patch.person.profileMeta?.hobbies.locked, true);
    assert.equal(patch.person.profileMeta?.hobbies.source, "user");
    assert.throws(() => ai.updatePerson(p.id, { name: "変更されない", profile: { interests: "音楽", hobbies: "旅行" } }), /利用者/);
    assert.equal(ai.getPerson(p.id).person.name, "試験人物");
    assert.equal(ai.getPerson(p.id).person.profile?.interests, undefined);
    ai.updatePerson(p.id, { profile: { hobbies: "", interests: "音楽" } });
    assert.equal(ai.getPerson(p.id).person.profileMeta?.hobbies.source, "user");
    assert.throws(() => ai.deletePerson(p.id), /プロフィール/);
    const target = ai.createPerson({ name: "残す人物" }).person;
    assert.throws(() => ai.mergePeople(target.id, [p.id]), /プロフィール/);
    assert.ok(ai.getPerson(p.id));
    const co = callDirTool(ai, "create_company", { name: "試験会社", profile: { business: "製造" }, source_meeting_id: "own" })!;
    assert.equal(co.isError, false);
    const c = (co.structuredContent as ReturnType<Directory["createCompany"]>).company;
    assert.equal(c.profile?.business, "製造");
    assert.equal(callDirTool(ai, "update_company", { id: c.id, profile: { industry: "工業" } })!.isError, false);
    ai.linkMeeting("own", [{ id: p.id }], [c.id]);
    for (const [name, id] of [["get_person", p.id], ["get_company", c.id], ["get_meeting_links", "own"]]) {
      const r = callDirTool(ai, name, { id })!;
      assert.ok(r.structuredContent);
      assert.match(r.content[0].text, /profile|hobbies|business/);
      assert.match(r.content[0].text, /2026-12-12/);
    }
    const companyId = ai.createCompany({ name: "手動保護会社" }).company.id;
    user.updateCompany(companyId, { profile: { address: "" } });
    assert.throws(() => ai.updateCompany(companyId, { profile: { address: "推測値" } }), /利用者/);
    assert.throws(() => ai.deleteCompany(companyId), /プロフィール/);
    assert.throws(() => ai.mergeCompanies(c.id, [companyId]), /プロフィール/);
    for (const tool of DIR_WRITE_TOOLS.filter((t) => /^(create|update)_(person|company)$/.test(t.name))) {
      assert.ok("profile" in tool.inputSchema.properties);
      assert.ok("source_meeting_id" in tool.inputSchema.properties);
    }
  } finally { db.close(); }
});

test("profile: validation, ownership and atomic failures", () => {
  const { db, ai } = fixture();
  try {
    const p = ai.createPerson({ name: "試験人物" }).person;
    const c = ai.createCompany({ name: "試験会社" }).company;
    for (const profile of [null, [], "text", { unknown: "x" }, { hobbies: null }, { hobbies: 1 }, { hobbies: "x".repeat(2001) }, { legalName: "x" }]) {
      assert.throws(() => ai.updatePerson(p.id, { profile }));
      assert.equal(ai.getPerson(p.id).person.profile, undefined);
    }
    for (const id of ["foreign", "deleted", "missing", "", 1, null]) {
      assert.throws(() => ai.createCompany({ name: "残らない会社", profile: { website: "example.test" }, source_meeting_id: id }));
      assert.throws(() => ai.updatePerson(p.id, { name: "残らない変更", source_meeting_id: id }));
      if (typeof id === "string") assert.throws(() => ai.linkMeeting(id, [{ id: p.id }], [c.id]));
    }
    assert.equal(ai.listCompanies("残らない会社", 10, 0).total, 0);
    assert.equal(ai.getPerson(p.id).person.name, "試験人物");
    const other = new Directory(db, "other-user", { kind: "ai", tokenId: null }, now);
    assert.throws(() => other.getPerson(p.id));
    assert.throws(() => other.updateCompany(c.id, { profile: { website: "x" } }));
    assert.throws(() => other.linkMeeting("foreign", [{ id: p.id }], []));
    assert.throws(() => ai.updateCompany(c.id, { profile: { business: "一時値", unknown: "不正" } }));
    assert.equal(ai.getCompany(c.id).company.profile, undefined);
    ai.updatePerson(p.id, { profile: { hobbies: "x".repeat(2000) } });
  } finally { db.close(); }
});

test("profile: merge, delete and undo retain values, metadata and manual locks", () => {
  const { db, ai, user } = fixture();
  try {
    for (const kind of ["person", "company"] as const) {
      const create = (name: string, profile: Record<string, string>) => kind === "person" ? ai.createPerson({ name, profile }).person : ai.createCompany({ name, profile }).company;
      const field = kind === "person" ? "hobbies" : "business";
      const a = create(`残す${kind}`, { [field]: "残す情報" });
      const b = create(`まとめる${kind}`, { website: "example.test", [field]: "残す情報" });
      const get = (id: string) => kind === "person" ? ai.getPerson(id).person : ai.getCompany(id).company;
      const merge = kind === "person" ? ai.mergePeople(a.id, [b.id]) : ai.mergeCompanies(a.id, [b.id]);
      assert.deepEqual(get(a.id).profile, { [field]: "残す情報", website: "example.test" });
      ai.undo(merge.logId!);
      assert.deepEqual(get(b.id).profileMeta, b.profileMeta);
      assert.deepEqual(get(a.id).profile, a.profile);
      const del = kind === "person" ? ai.deletePerson(b.id) : ai.deleteCompany(b.id);
      assert.equal(db.prepare("SELECT 1 FROM dir_profiles WHERE ref_id = ?").get(b.id), undefined);
      ai.undo(del.logId!);
      assert.deepEqual(get(b.id).profile, b.profile);
      const update = kind === "person" ? ai.updatePerson(a.id, { profile: { [field]: "変更" }, profile_before: { [field]: "残す情報" } }) : ai.updateCompany(a.id, { profile: { [field]: "変更" }, profile_before: { [field]: "残す情報" } });
      const manual = kind === "person" ? user.updatePerson(a.id, { profile: { [field]: "" } }) : user.updateCompany(a.id, { profile: { [field]: "" } });
      assert.throws(() => ai.undo(update.logId!));
      assert.throws(() => ai.undo(manual.logId!));
      user.undo(manual.logId!);
      ai.undo(update.logId!);
      assert.deepEqual(get(a.id).profileMeta, a.profileMeta);
    }
  } finally { db.close(); }
});

test("profile: rollback across domains/merge and equal manual values acquire protection", () => {
  const { db, ai, user } = fixture();
  try {
    const a = ai.createCompany({ name: "試験A", domains: ["a.example"] }).company;
    const b = ai.createCompany({ name: "試験B", domains: ["b.example"], profile: { business: "事業" } }).company;
    assert.throws(() => ai.updateCompany(b.id, { profile: { address: "一時住所" }, addDomains: ["a.example"] }));
    assert.deepEqual(ai.getCompany(b.id).company.profile, b.profile);
    assert.deepEqual(ai.getCompany(b.id).company.domains, ["b.example"]);
    user.updateCompany(b.id, { profile: { business: "事業" } });
    assert.equal(ai.getCompany(b.id).company.profileMeta?.business.locked, true);
    assert.throws(() => ai.mergeCompanies(a.id, [b.id]), /プロフィール/);
    assert.deepEqual(ai.getCompany(a.id).company.domains, ["a.example"]);
    assert.deepEqual(ai.getCompany(b.id).company.domains, ["b.example"]);
    const manualMerge = user.mergeCompanies(a.id, [b.id]);
    assert.equal(ai.getCompany(a.id).company.profileMeta?.business.locked, true);
    assert.throws(() => ai.updateCompany(a.id, { profile: { business: "別事業" } }));
    user.undo(manualMerge.logId!);
    assert.equal(ai.getCompany(a.id).company.profile, undefined);
    assert.equal(ai.getCompany(b.id).company.profileMeta?.business.locked, true);
    const created = ai.createPerson({ name: "作成undo", profile: { interests: "音楽" } });
    ai.undo(created.logId!);
    assert.equal(db.prepare("SELECT 1 FROM dir_profiles WHERE ref_id = ?").get(created.person.id), undefined);
    assert.throws(() => ai.getPerson(created.person.id));
  } finally { db.close(); }
});

test("profile: HTTP/MCP compare patches reject stale values atomically and allow safe AI accumulation", async () => {
  const { db, ai, user } = fixture();
  try {
    const conflict = (e: unknown) => e instanceof Error && "status" in e && e.status === 409 && /再読込・再確認/.test(e.message);
    for (const kind of ["person", "company"] as const) {
      const field = kind === "person" ? "hobbies" : "business";
      const entity = kind === "person" ? ai.createPerson({ name: "比較人物", profile: { [field]: "初期" } }).person : ai.createCompany({ name: "比較会社", profile: { [field]: "初期" } }).company;
      const get = () => kind === "person" ? ai.getPerson(entity.id).person : ai.getCompany(entity.id).company;
      const patch = (dir: Directory, body: Record<string, unknown>) => handleDirHttp(dir, "PATCH", `/v1/dir/${kind === "person" ? "people" : "companies"}/${entity.id}`, new URLSearchParams(), async () => body);
      await assert.rejects(() => patch(ai, { profile: { [field]: "置換" } }), conflict);
      await patch(ai, { profile: { [field]: "初期\n追記", website: "example.test" } });
      const snapshot = get();
      const logs = ai.log(100);
      await assert.rejects(() => patch(ai, { name: "残らない", profile: { phone: "123", [field]: "置換" }, profile_before: { [field]: "初期" } }), conflict);
      assert.deepEqual(get(), snapshot);
      assert.deepEqual(ai.log(100), logs);
      // 空欄の読取値も比較する。既に希望値なら古い before でも冪等。
      await assert.rejects(() => patch(user, { profile: { website: "別URL" }, profile_before: { website: "" } }), conflict);
      await patch(ai, { profile: { [field]: "初期\n追記" }, profile_before: { [field]: "古い値" } });
      assert.deepEqual(get(), snapshot);
      const result = callDirTool(ai, `update_${kind}`, { id: entity.id, profile: { [field]: "置換", phone: "123" }, profile_before: { [field]: "初期\n追記", phone: "" } })!;
      assert.equal(result.isError, false);
      assert.equal(get().profile?.[field], "置換");
      assert.equal(callDirTool(ai, `update_${kind}`, { id: entity.id, profile: { [field]: "再置換" }, profile_before: { [field]: "初期\n追記" } })!.isError, true);
      for (const profile_before of [null, [], "bad", { unknown: "x" }, { [field]: 1 }, { [field]: "x".repeat(2001) }, { website: "example.test" }]) {
        await assert.rejects(() => patch(ai, { profile: { [field]: "置換" }, profile_before }));
      }
      await patch(user, { profile: { [field]: "手動" }, profile_before: { [field]: "置換" } });
      await assert.rejects(() => patch(ai, { profile: { [field]: "手動\n追記" }, profile_before: { [field]: "手動" } }), /利用者/);
      await patch(user, { profile: { [field]: "" } }); // 従来の HTTP は before 省略可。
      await assert.rejects(() => patch(ai, { profile: { [field]: "再入力" }, profile_before: { [field]: "" } }), /利用者/);
      const tool = DIR_WRITE_TOOLS.find((t) => t.name === `update_${kind}`)!;
      assert.ok("profile_before" in tool.inputSchema.properties);
    }
  } finally { db.close(); }
});

test("profile: conflicting person/company merges roll back all rows, then preserve equal manual values", () => {
  const { db, ai, user } = fixture();
  try {
    const snapshot = () => Object.fromEntries([
      "dir_people", "dir_companies", "dir_person_emails", "dir_company_domains", "dir_meeting_people", "dir_meeting_companies", "dir_meeting_hidden", "dir_profiles", "dir_log",
    ].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all().sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))]));
    for (const kind of ["person", "company"] as const) {
      const field = kind === "person" ? "hobbies" : "business";
      const create = (name: string, value: string, contact: string) => kind === "person"
        ? ai.createPerson({ name, emails: [contact], profile: { [field]: value } }).person
        : ai.createCompany({ name, domains: [contact], profile: { [field]: value } }).company;
      const a = create(`統合先${kind}`, "元の値", kind === "person" ? "a@merge.test" : "a.merge.test");
      const b = create(`統合元${kind}`, "別の値", kind === "person" ? "b@merge.test" : "b.merge.test");
      const extra = kind === "person" ? ai.createPerson({ name: "先に統合する人物", profile: { phone: "123" } }).person : ai.createCompany({ name: "先に統合する会社", profile: { phone: "123" } }).company;
      if (kind === "person") ai.linkMeeting("own", [{ id: b.id, label: "参加" }], []);
      else {
        ai.linkMeeting("own", [], [b.id]);
        ai.createPerson({ name: "移動される所属人物", companyId: b.id });
      }
      const merge = (dir: Directory) => kind === "person" ? dir.mergePeople(a.id, [extra.id, b.id]) : dir.mergeCompanies(a.id, [extra.id, b.id]);
      const get = (id: string) => kind === "person" ? ai.getPerson(id).person : ai.getCompany(id).company;
      const update = (dir: Directory, id: string, value: string) => kind === "person" ? dir.updatePerson(id, { profile: { [field]: value } }) : dir.updateCompany(id, { profile: { [field]: value } });
      for (const dir of [ai, user]) {
        const before = snapshot();
        assert.throws(() => merge(dir), (e: unknown) => e instanceof Error && "status" in e && e.status === 409 && /同じ内容に揃えて/.test(e.message));
        assert.deepEqual(snapshot(), before);
      }
      // 手動で空にした値も、未登録や他の値と混同しない。
      update(user, b.id, "");
      const before = snapshot();
      assert.throws(() => merge(user), /同じ内容に揃えて/);
      assert.deepEqual(snapshot(), before);
      update(user, a.id, "");
      const manual = get(b.id).profileMeta?.[field];
      const merged = merge(ai);
      assert.deepEqual(get(a.id).profileMeta?.[field], manual);
      assert.equal(get(a.id).profile?.phone, "123");
      assert.throws(() => update(ai, a.id, "AIで上書き"), /利用者/);
      ai.undo(merged.logId!);
      assert.equal(get(b.id).profile?.[field], "");
      assert.equal(get(extra.id).profile?.phone, "123");
      // 統合元だけが手動で同値でも、手動のメタデータを優先して引き継ぐ。
      const c = kind === "person" ? ai.createPerson({ name: "同値先人物", profile: { [field]: "同値" } }).person : ai.createCompany({ name: "同値先会社", profile: { [field]: "同値" } }).company;
      update(user, b.id, "同値");
      const sourceMeta = get(b.id).profileMeta?.[field];
      if (kind === "person") ai.mergePeople(c.id, [b.id]); else ai.mergeCompanies(c.id, [b.id]);
      assert.deepEqual(get(c.id).profileMeta?.[field], sourceMeta);
    }
  } finally { db.close(); }
});
