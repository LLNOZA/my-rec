import { test } from "node:test";
import assert from "node:assert/strict";
import { setup } from "./helpers.ts";
import { companyKey, personKey, namesOfDoc, Directory } from "../src/directory.ts";
import { openDb } from "../src/db.ts";
import { createUser } from "../src/users.ts";

const doc = (id: string, title: string, startedAt: string, extra: Record<string, unknown> = {}, baseSeq = 0) => ({
  id, baseSeq, deleted: false,
  data: { v: 1, meeting: { id, title, startedAt, endedAt: new Date(Date.parse(startedAt) + 30 * 60000).toISOString(), status: "ended" }, utterances: [], ...extra },
});
async function rpc(base: string, path: string, body: unknown) {
  const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
  return (await r.json()) as any;
}
async function mcpOf(c: Awaited<ReturnType<typeof setup>>, write: boolean) {
  const issued = await c.req("POST", "/v1/mcp-tokens", { name: write ? "Claude" : "読むだけ", write });
  const path = new URL(issued.json.url).pathname;
  return {
    tools: async () => (await rpc(c.base, path, { jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools.map((t: any) => t.name) as string[],
    call: async (name: string, args: Record<string, unknown> = {}) => (await rpc(c.base, path, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } })).result,
  };
}

test("会社・人：名前の見分け方（法人の種類・全角半角・空白・敬称を無視）と、文書からの名前の取り出し", () => {
  assert.equal(companyKey("株式会社 ＡＢＣ商事"), companyKey("ABC商事"));
  assert.equal(companyKey("ABC商事（株）"), companyKey("㈱ABC商事"));
  assert.equal(companyKey("Acme, Inc."), companyKey("ACME"));
  assert.notEqual(companyKey("ABC商事"), companyKey("ABC物産"));
  assert.ok(companyKey("株式会社"), "法人の種類だけでも空にしない");
  assert.equal(personKey("山田　太郎 様"), personKey("山田太郎"));
  const names = namesOfDoc({
    organizer: { name: "自分", email: "Me@A.example" },
    participants: [{ name: "山田 太郎", email: "yamada@abc.example" }, { name: "佐藤" }, { name: "", email: "x@abc.example" }, { name: "山田 太郎", email: "YAMADA@abc.example" }, { name: "壊れ", email: "not-an-email" }],
    utterances: [{ speakerName: "佐藤" }, { speakerName: "鈴木" }, { speakerName: "消えた人", hiddenReason: "deleted" }, { speaker: "mic" }],
  });
  assert.deepEqual(names, [
    { name: "自分", email: "me@a.example", kind: "organizer" },
    { name: "山田 太郎", email: "yamada@abc.example", kind: "participant" },
    { name: "佐藤", kind: "participant" },
    { name: "x@abc.example", email: "x@abc.example", kind: "participant" },
    { name: "壊れ", kind: "participant" },
    { name: "鈴木", kind: "speaker" },
  ]);
});

test("会社・人：メールアドレスのある参加者は自動で人につながる。会社はドメインで入る。ほかの人のものは見えない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    await c.req("POST", "/v1/sync/push", { docs: [
      doc("m1", "ABC商事 山田様｜導入相談", "2026-11-20T01:00:00Z", { participants: [{ name: "山田 太郎", email: "Yamada@abc.example" }, { name: "佐藤" }] }),
      doc("m2", "ABC商事 定例", "2026-11-27T01:00:00Z", { participants: [{ name: "yamada@abc.example", email: "yamada@abc.example" }, { name: "田中 花子", email: "tanaka@abc.example" }, { name: "個人の人", email: "someone@gmail.com" }] }),
      doc("m3", "ひとりの録音", "2026-11-28T01:00:00Z"),
    ] });
    const other = c.otherUserToken();
    await c.req("POST", "/v1/sync/push", { docs: [doc("x1", "ほかの人の会議", "2026-11-26T05:00:00Z", { participants: [{ name: "山田 太郎", email: "yamada@abc.example" }] })] }, other);

    const ov = (await c.req("GET", "/v1/dir/overview")).json;
    assert.equal(ov.companies.length, 0);
    assert.deepEqual(ov.people.map((p: any) => [p.name, p.emails, p.meetings, p.createdBy]).sort(), [
      ["個人の人", ["someone@gmail.com"], 1, "auto"],
      ["山田 太郎", ["yamada@abc.example"], 2, "auto"],
      ["田中 花子", ["tanaka@abc.example"], 1, "auto"],
    ]);
    assert.equal(ov.unlinked, 3);
    assert.equal((await c.req("GET", "/v1/dir/overview", undefined, other)).json.people.length, 1, "ほかの人のマスタは別");
    const yamada = ov.people.find((p: any) => p.name === "山田 太郎");
    // 会議のひもづけ：メールアドレスのない「佐藤」は、まだつないでいない名前
    const m1 = (await c.req("GET", "/v1/dir/meetings/m1")).json;
    assert.deepEqual(m1.people.map((p: any) => [p.id, p.source, p.label]), [[yamada.id, "auto", "山田 太郎"]]);
    assert.deepEqual(m1.unresolved, [{ name: "佐藤", kind: "participant" }]);
    assert.equal((await c.req("GET", "/v1/dir/meetings/x1")).status, 404, "ほかの人の会議は見えない");
    assert.equal((await c.req("GET", `/v1/dir/people/${yamada.id}`, undefined, other)).status, 404);

    // 会社を作ってドメインを付ける → そのドメインの人が入る。だれでも使えるドメインは断る
    assert.equal((await c.req("POST", "/v1/dir/companies", { name: "個人", domains: ["gmail.com"] })).status, 400);
    assert.equal((await c.req("POST", "/v1/dir/companies", { name: "", domains: [] })).status, 400);
    const abc = (await c.req("POST", "/v1/dir/companies", { name: "株式会社ABC商事", domains: ["@ABC.example"] })).json;
    assert.deepEqual(abc.company.domains, ["abc.example"]);
    assert.deepEqual(abc.people.map((p: any) => p.name).sort(), ["山田 太郎", "田中 花子"]);
    assert.deepEqual(abc.meetings.map((m: any) => m.id), ["m2", "m1"]);
    // 同じ会社の二重登録（表記ゆれ）は断って、今あるものを教える
    const dup = await c.req("POST", "/v1/dir/companies", { name: "ＡＢＣ商事" });
    assert.equal(dup.status, 409);
    assert.ok(dup.json.message.includes(abc.company.id));
    // これから出てくる同じドメインの人も、その会社に入る
    await c.req("POST", "/v1/sync/push", { docs: [doc("m4", "ABC商事 追加の相談", "2026-12-01T01:00:00Z", { participants: [{ name: "新しい人", email: "new@abc.example" }] })] });
    const m4 = (await c.req("GET", "/v1/dir/meetings/m4")).json;
    assert.deepEqual(m4.companies.map((x: any) => [x.name, x.source]), [["株式会社ABC商事", "derived"]]);
    assert.equal(m4.needs, false);
    // 会議の一覧の絞り込み用
    const idx = (await c.req("GET", "/v1/dir/meeting-index")).json.meetings;
    assert.deepEqual(idx.m1.companies.map((x: any) => x.name), ["株式会社ABC商事"]);
    assert.equal(idx.m3, undefined);

    // 参加者から外した人の自動のひもづけは外れる。会議を消すと、ひもづけも消える
    const seq = (await c.req("GET", "/v1/sync/pull?since=0")).json.docs.find((x: any) => x.id === "m2").seq;
    await c.req("POST", "/v1/sync/push", { docs: [doc("m2", "ABC商事 定例", "2026-11-27T01:00:00Z", { participants: [{ name: "田中 花子", email: "tanaka@abc.example" }] }, seq)] });
    assert.deepEqual((await c.req("GET", "/v1/dir/meetings/m2")).json.people.map((p: any) => p.name), ["田中 花子"]);
    const seq4 = (await c.req("GET", "/v1/sync/pull?since=0")).json.docs.find((x: any) => x.id === "m4").seq;
    await c.req("POST", "/v1/sync/push", { docs: [{ id: "m4", baseSeq: seq4, deleted: true }] });
    assert.equal((await c.req("GET", `/v1/dir/companies/${abc.company.id}`)).json.meetings.length, 2);
  } finally {
    await c.close();
  }
});

test("会社・人：AI（MCP）が整える。利用者が決めたものは守る。変更は元に戻せる", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    await c.req("POST", "/v1/sync/push", { docs: [
      doc("m1", "ABC商事 山田様｜導入相談", "2026-11-20T01:00:00Z", { participants: [{ name: "山田", email: "yamada@abc.example" }, { name: "佐藤" }] }),
      doc("m2", "ABC商事 定例", "2026-11-27T01:00:00Z", { participants: [{ name: "Taro Yamada", email: "taro.yamada@gmail.com" }], utterances: [{ id: "u", speaker: "browser", speakerName: "佐藤さん", startMs: 0, endMs: 1, text: "こんにちは" }] }),
      doc("m3", "社内の雑談", "2026-11-28T01:00:00Z"),
    ] });
    const ro = await mcpOf(c, false);
    const ai = await mcpOf(c, true);
    const roTools = await ro.tools();
    assert.ok(roTools.includes("list_companies") && roTools.includes("list_unlinked_meetings") && !roTools.includes("create_company"));
    assert.equal((await ro.call("create_company", { name: "X" })).isError, true, "読むだけの URL では書けない");
    assert.ok((await ai.tools()).includes("merge_people"));

    // 未整理の会議を見る
    const un = (await ai.call("list_unlinked_meetings")).structuredContent;
    assert.deepEqual(un.meetings.map((m: any) => m.id), ["m3", "m2", "m1"]);
    assert.deepEqual(un.meetings[1].unresolved, [{ name: "佐藤さん", kind: "speaker" }]);
    const people = (await ai.call("list_people")).structuredContent.people;
    const yamada = people.find((p: any) => p.name === "山田"), taro = people.find((p: any) => p.name === "Taro Yamada");

    // 会社を作る → ドメインの人が入る。二重は断られる
    const abc = (await ai.call("create_company", { name: "株式会社ABC商事", domains: ["abc.example"] })).structuredContent.company;
    assert.equal((await ai.call("create_company", { name: "ABC商事" })).isError, true);
    assert.equal((await ai.call("list_companies", { query: "ａｂｃ" })).structuredContent.companies[0].id, abc.id, "全角でも探せる");
    // 別のメールアドレスの同じ人をまとめ、名前をそろえる
    const merged = await ai.call("merge_people", { keep_id: yamada.id, merge_ids: [taro.id] });
    assert.deepEqual(merged.structuredContent.person.emails, ["taro.yamada@gmail.com", "yamada@abc.example"]);
    assert.deepEqual(merged.structuredContent.meetings.map((m: any) => m.id), ["m2", "m1"]);
    assert.equal((await ai.call("get_person", { id: taro.id })).isError, true, "まとめられた人はいなくなる");
    await ai.call("update_person", { id: yamada.id, name: "山田 太郎", title: "部長" });
    // メールアドレスのない「佐藤」を作って、2 つの会議に付ける（label で、その会議での呼ばれ方を伝える）
    const sato = (await ai.call("create_person", { name: "佐藤 次郎", company_id: abc.id })).structuredContent.person;
    await ai.call("link_meeting", { meeting_id: "m1", people: [{ id: sato.id, label: "佐藤" }] });
    const l2 = (await ai.call("link_meeting", { meeting_id: "m2", people: [{ id: sato.id, label: "佐藤さん" }] })).structuredContent;
    assert.deepEqual(l2.unresolved, []);
    assert.deepEqual(l2.companies.map((x: any) => x.name), ["株式会社ABC商事"]);
    assert.equal((await ai.call("link_meeting", { meeting_id: "nope", people: [{ id: sato.id }] })).isError, true);
    await ai.call("mark_meetings_reviewed", { meeting_ids: ["m3"] });
    assert.equal((await ai.call("list_unlinked_meetings")).structuredContent.total, 0);
    // 会議の一覧を会社・人で絞れる。会議の詳細に相手の会社が出る
    assert.deepEqual((await ai.call("list_meetings", { company_id: abc.id })).structuredContent.meetings.map((m: any) => m.id), ["m2", "m1"]);
    assert.deepEqual((await ai.call("list_meetings", { person_id: sato.id })).structuredContent.meetings.map((m: any) => m.companies), [["株式会社ABC商事"], ["株式会社ABC商事"]]);
    assert.match((await ai.call("get_meeting", { id: "m1" })).content[0].text, /相手の会社: 株式会社ABC商事/);
    // 次の同期で、まとめた人が分かれたり、付けたものが消えたりしない
    const seq = (await c.req("GET", "/v1/sync/pull?since=0")).json.docs.find((x: any) => x.id === "m2").seq;
    await c.req("POST", "/v1/sync/push", { docs: [doc("m2", "ABC商事 定例（題名を直した）", "2026-11-27T01:00:00Z", { participants: [{ name: "Taro Yamada", email: "taro.yamada@gmail.com" }] }, seq)] });
    assert.deepEqual((await c.req("GET", "/v1/dir/meetings/m2")).json.people.map((p: any) => p.name).sort(), ["佐藤 次郎", "山田 太郎"]);

    // 利用者が画面で決めたものは、AI は変えられない
    await c.req("PATCH", `/v1/dir/people/${yamada.id}`, { name: "山田 太郎（ABC）" });
    assert.equal((await c.req("GET", `/v1/dir/people/${yamada.id}`)).json.person.nameLocked, true);
    const refused = await ai.call("update_person", { id: yamada.id, name: "山田太郎" });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /利用者が決めた/);
    assert.equal((await ai.call("update_person", { id: yamada.id, title: "本部長" })).isError, false, "ほかの項目は直せる");
    assert.equal((await ai.call("delete_person", { id: yamada.id })).isError, true);
    const mine = (await c.req("POST", "/v1/dir/people", { name: "鈴木", companyId: abc.id })).json.person;
    await c.req("POST", "/v1/dir/meetings/m1/links", { personIds: [mine.id] });
    assert.equal((await ai.call("unlink_meeting", { meeting_id: "m1", person_ids: [mine.id] })).isError, true, "利用者が付けたものは外せない");
    assert.deepEqual((await ai.call("set_people_company", { person_ids: [mine.id, sato.id] })).structuredContent.skipped.map((s: any) => s.name), ["鈴木"]);
    // 利用者が外した自動のひもづけは、次の同期でも戻らないし、AI も付け直せない
    await c.req("DELETE", "/v1/dir/meetings/m1/links", { personIds: [yamada.id] });
    const seq1 = (await c.req("GET", "/v1/sync/pull?since=0")).json.docs.find((x: any) => x.id === "m1").seq;
    await c.req("POST", "/v1/sync/push", { docs: [doc("m1", "ABC商事 山田様｜導入相談", "2026-11-20T01:00:00Z", { participants: [{ name: "山田", email: "yamada@abc.example" }, { name: "佐藤" }], notes: "x" }, seq1)] });
    assert.ok(!(await c.req("GET", "/v1/dir/meetings/m1")).json.people.some((p: any) => p.id === yamada.id));
    assert.equal((await ai.call("link_meeting", { meeting_id: "m1", people: [{ id: yamada.id }] })).isError, true);

    // 記録と、元に戻す
    const log = (await c.req("GET", "/v1/dir/log")).json.log;
    assert.ok(log.some((l: any) => l.by === "Claude" && /まとめた/.test(l.summary)) && log.some((l: any) => l.by === "自分"));
    const mergeLog = log.find((l: any) => l.op === "merge_people");
    // あとから同じ人を変えているので、まとめたことは先に戻せない（新しいほうから）
    const blocked = await c.req("POST", `/v1/dir/log/${mergeLog.id}/undo`, {});
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error, "undo_blocked");
    // 会社をまとめて、元に戻す
    const xyz = (await ai.call("create_company", { name: "XYZ", domains: ["xyz.example"] })).structuredContent.company;
    const p0 = (await ai.call("create_person", { name: "XYZ の人", emails: ["a@xyz.example"] })).structuredContent.person;
    assert.equal(p0.companyId, xyz.id, "メールアドレスのドメインで会社に入る");
    const mc = (await ai.call("merge_companies", { keep_id: abc.id, merge_ids: [xyz.id] })).structuredContent;
    assert.deepEqual(mc.company.domains, ["abc.example", "xyz.example"]);
    assert.equal((await ai.call("get_company", { id: xyz.id })).isError, true);
    const changes = (await ai.call("list_directory_changes", { limit: 5 })).structuredContent.log;
    assert.equal(changes[0].op, "merge_companies");
    assert.equal((await ai.call("undo_directory_change", { id: changes[0].id })).isError, false);
    const back = (await ai.call("get_company", { id: xyz.id })).structuredContent;
    assert.deepEqual([back.company.domains, back.people.map((p: any) => p.name)], [["xyz.example"], ["XYZ の人"]]);
    assert.deepEqual((await ai.call("get_company", { id: abc.id })).structuredContent.company.domains, ["abc.example"]);
    assert.equal((await ai.call("undo_directory_change", { id: changes[0].id })).isError, true, "二度は戻せない");
    // AI が書いたことは「AI が書いたことの記録」にも残る
    assert.ok((await c.req("GET", "/v1/mcp-writes")).json.writes.some((w: any) => w.tool === "merge_companies"));
  } finally {
    await c.close();
  }
});

test("会社・人：断った書き込みは何も残さない。AI は回り道でも利用者の決定を変えられない。戻せないものは戻さない", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const push = (id: string, people: { name: string; email?: string }[], baseSeq = 0) => c.req("POST", "/v1/sync/push", { docs: [doc(id, `会議 ${id}`, "2026-11-20T01:00:00Z", { participants: people }, baseSeq)] });
    const seqOf = async (id: string) => (await c.req("GET", "/v1/sync/pull?since=0")).json.docs.find((x: any) => x.id === id).seq;
    await push("m1", [{ name: "山田", email: "yamada@abc.example" }, { name: "田中", email: "tanaka@abc.example" }]);
    const ai = await mcpOf(c, true);
    const logCount = async () => (await c.req("GET", "/v1/dir/log")).json.log.length;
    const ov = async () => (await c.req("GET", "/v1/dir/overview")).json;
    const abc = (await c.req("POST", "/v1/dir/companies", { name: "ABC商事", domains: ["abc.example"] })).json.company;
    const people0 = (await ov()).people;
    const y = people0.find((p: any) => p.name === "山田"), t = people0.find((p: any) => p.name === "田中");

    // 1. 途中で断ったら、何も残らない
    let n = await logCount();
    assert.equal((await c.req("POST", "/v1/dir/companies", { name: "XYZ", domains: ["abc.example"] })).status, 409);
    assert.equal((await c.req("POST", "/v1/dir/people", { name: "幽霊", emails: ["yamada@abc.example"] })).status, 409);
    assert.equal((await c.req("PATCH", `/v1/dir/people/${t.id}`, { name: "変わらない", emails: ["yamada@abc.example"] })).status, 409);
    assert.equal((await c.req("POST", `/v1/dir/companies/${abc.id}/people`, { personIds: [t.id, "p_nope"] })).status, 404);
    const o1 = await ov();
    assert.deepEqual([o1.companies.map((x: any) => x.name), o1.people.map((x: any) => x.name).sort(), await logCount()], [["ABC商事"], ["山田", "田中"], n]);
    assert.equal((await c.req("POST", "/v1/dir/companies", { name: "XYZ" })).status, 200, "断られた名前は、あとで使える");
    assert.equal((await c.req("GET", "/v1/dir/companies/%E0%A4%A")).status, 404);

    // 2. AI は、利用者の変更を元に戻せない
    const xyz = (await ai.call("create_company", { name: "Acme" })).structuredContent.company;
    await c.req("PATCH", `/v1/dir/companies/${xyz.id}`, { name: "Acme Japan" });
    const renameLog = (await c.req("GET", "/v1/dir/log")).json.log[0];
    assert.equal((await ai.call("undo_directory_change", { id: renameLog.id })).isError, true);
    assert.equal((await c.req("GET", `/v1/dir/companies/${xyz.id}`)).json.company.name, "Acme Japan");

    // 3. 利用者が外したものは、AI が「外す→付ける」でも戻せない
    await c.req("DELETE", "/v1/dir/meetings/m1/links", { companyIds: [abc.id], personIds: [y.id] });
    assert.equal((await ai.call("unlink_meeting", { meeting_id: "m1", company_ids: [abc.id] })).isError, false);
    assert.equal((await ai.call("link_meeting", { meeting_id: "m1", company_ids: [abc.id] })).isError, true);
    assert.equal((await ai.call("link_meeting", { meeting_id: "m1", people: [{ id: y.id }] })).isError, true);

    // 4. AI は、利用者が作った・直したものを「まとめる」で消せない。逆向き（利用者のものを残す）はできる
    const mine = (await c.req("POST", "/v1/dir/people", { name: "鈴木" })).json.person;
    await c.req("PATCH", `/v1/dir/people/${mine.id}`, { companyId: null, companyLocked: true });
    const aiP = (await ai.call("create_person", { name: "鈴木 一郎", company_id: xyz.id })).structuredContent.person;
    assert.equal((await ai.call("merge_people", { keep_id: aiP.id, merge_ids: [mine.id] })).isError, true);
    assert.equal((await ai.call("merge_companies", { keep_id: (await ai.call("create_company", { name: "AiCo" })).structuredContent.company.id, merge_ids: [xyz.id] })).isError, true, "名前に鍵のある会社は消せない");
    const merged = (await ai.call("merge_people", { keep_id: mine.id, merge_ids: [aiP.id] })).structuredContent.person;
    assert.equal(merged.companyId, null, "利用者が「会社なし」と決めた人に、AI は会社を入れない");

    // 5. 利用者が外した印は、まとめても・AI が消そうとしても残る（次の同期でまたつながらない）
    assert.equal((await ai.call("delete_person", { id: y.id })).isError, true);
    const y2 = (await ai.call("create_person", { name: "山田 太郎" })).structuredContent.person;
    assert.equal((await ai.call("merge_people", { keep_id: y2.id, merge_ids: [y.id] })).isError, false);
    await push("m1", [{ name: "山田", email: "yamada@abc.example" }, { name: "田中", email: "tanaka@abc.example" }, { name: "増えた", email: "new@other.example" }], await seqOf("m1"));
    assert.ok(!(await c.req("GET", "/v1/dir/meetings/m1")).json.people.some((p: any) => p.id === y2.id), "外した人は、まとめたあとの同期でも戻らない");

    // 6. 消したあとに同期で作り直された人：消したことは戻せない（二重にしない）
    await push("m2", [{ name: "佐々木", email: "sasaki@d.example" }]);
    const sasaki = (await ov()).people.find((p: any) => p.name === "佐々木");
    const del = (await c.req("DELETE", `/v1/dir/people/${sasaki.id}`)).json;
    await push("m2", [{ name: "佐々木", email: "sasaki@d.example" }, { name: "x" }], await seqOf("m2"));
    const blocked = await c.req("POST", `/v1/dir/log/${del.logId}/undo`, {});
    assert.equal([blocked.status, blocked.json.error].join(), "409,undo_blocked");
    assert.equal((await ov()).people.filter((p: any) => p.name === "佐々木").length, 1);

    // 7. 作った会社をあとの変更が使っていたら、作ったことは戻せない（指す先のない所属を残さない）
    const tmp = (await ai.call("create_company", { name: "Tmp" })).structuredContent;
    await ai.call("set_people_company", { company_id: tmp.company.id, person_ids: [t.id] });
    // 田中は ABC商事 にドメインで入っている（鍵なし）ので、AI が移せる
    assert.equal((await c.req("GET", `/v1/dir/people/${t.id}`)).json.person.companyId, tmp.company.id);
    n = await logCount();
    const createLog = (await c.req("GET", "/v1/dir/log")).json.log.find((l: any) => l.op === "create_company" && /Tmp/.test(l.summary));
    assert.equal((await c.req("POST", `/v1/dir/log/${createLog.id}/undo`, {})).status, 409);
    assert.equal((await c.req("GET", `/v1/dir/companies/${tmp.company.id}`)).status, 200, "断った「元に戻す」は何も変えない");
  } finally {
    await c.close();
  }
});

test("会社・人：これまでの会議は何回かに分けて読み込む。変更の記録は利用者ごとに数える", () => {
  const db = openDb(":memory:");
  const now = "2026-12-01T00:00:00.000Z";
  const u1 = createUser(db, { email: "a@example.com", password: "password-1", role: "member" }, now).id;
  const u2 = createUser(db, { email: "b@example.com", password: "password-1", role: "member" }, now).id;
  // 前からある会議が 170 件：1 回の呼び出しでは 150 件まで。残りは次の呼び出しで入る
  const ins = db.prepare("INSERT INTO sync_docs (id, seq, deleted, data, updated_at, user_id, meta, started_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?)");
  for (let i = 0; i < 170; i++) ins.run(`b${i}`, i + 1, JSON.stringify({ meeting: { id: `b${i}` }, participants: [{ name: `人${i}`, email: `p${i}@many.example` }] }), now, u1, JSON.stringify({ title: `会議 ${i}` }), now);
  const dir = new Directory(db, u1, { kind: "user", tokenId: null }, now);
  const first = dir.overview();
  assert.deepEqual([first.pending, first.people.length], [20, 150]);
  const second = dir.overview();
  assert.deepEqual([second.pending, second.people.length], [0, 170]);
  // ほかの人がたくさん変えても、自分の記録は消えない
  const mine = dir.createCompany({ name: "自分の会社" }).logId;
  const other = new Directory(db, u2, { kind: "user", tokenId: null }, now);
  db.exec("BEGIN");
  for (let i = 0; i < 3010; i++) other.createCompany({ name: `会社${i}` });
  db.exec("COMMIT");
  dir.createCompany({ name: "もう 1 つ" });
  assert.ok(dir.log(10).some((l) => l.id === mine));
  assert.equal(other.log(5000).length, 3000, "記録は新しいほうから 3000 件");
  db.close();
});

test("会社・人：会社を選ぶときのおすすめ（ドメイン・会議の相手）と、件数を絞った検索", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const abc = (await c.req("POST", "/v1/dir/companies", { name: "株式会社ABC商事", domains: ["abc.example"] })).json.company;
    const xyz = (await c.req("POST", "/v1/dir/companies", { name: "XYZ工業", domains: ["xyz.example"] })).json.company;
    for (let i = 0; i < 30; i++) await c.req("POST", "/v1/dir/companies", { name: `テスト会社${String(i).padStart(2, "0")}` });
    await c.req("POST", "/v1/sync/push", { docs: [
      doc("m1", "XYZ 打ち合わせ", "2026-12-01T01:00:00Z", { participants: [{ name: "鈴木", email: "suzuki@xyz.example" }, { name: "佐藤" }] }),
      doc("m2", "XYZ 2 回目", "2026-12-02T01:00:00Z", { participants: [{ name: "鈴木", email: "suzuki@xyz.example" }, { name: "佐藤" }] }),
    ] });
    const sato = (await c.req("POST", "/v1/dir/people", { name: "佐藤" })).json.person;
    for (const m of ["m1", "m2"]) await c.req("POST", `/v1/dir/meetings/${m}/links`, { personIds: [sato.id] });

    // 会社の決まっていない人：その人の会議の相手の会社がおすすめに出る
    const s1 = (await c.req("POST", "/v1/dir/company-suggestions", { personId: sato.id })).json.suggestions;
    assert.deepEqual(s1.map((x: any) => [x.company.id, x.reason]), [[xyz.id, "この人の会議の相手（2 回）"]]);
    // メールのドメインが合う会社がいちばん上。だれでも使えるドメインからは出さない
    const s2 = (await c.req("POST", "/v1/dir/company-suggestions", { personId: sato.id, emails: ["sato@abc.example", "sato@gmail.com"] })).json.suggestions;
    assert.deepEqual(s2.map((x: any) => x.company.id), [abc.id, xyz.id]);
    assert.equal(s2[0].reason, "メールのドメイン（abc.example）");
    // 今の会社はおすすめに出さない
    await c.req("PATCH", `/v1/dir/people/${sato.id}`, { companyId: xyz.id });
    assert.deepEqual((await c.req("POST", "/v1/dir/company-suggestions", { personId: sato.id })).json.suggestions, []);
    // 人がまだいない（作る前）：打ったメールアドレスだけで出す
    assert.deepEqual((await c.req("POST", "/v1/dir/company-suggestions", { emails: ["x@xyz.example"] })).json.suggestions.map((x: any) => x.company.id), [xyz.id]);
    assert.equal((await c.req("POST", "/v1/dir/company-suggestions", { personId: "p_none" })).status, 404);
    // 予定の参加者のメールアドレスに合う人
    const suzuki = (await c.req("GET", "/v1/dir/people?q=suzuki")).json.people[0];
    assert.deepEqual((await c.req("POST", "/v1/dir/person-suggestions", { emails: ["Suzuki@xyz.example", "nobody@xyz.example"] })).json.suggestions.map((x: any) => [x.person.id, x.reason]), [[suzuki.id, "予定の参加者"]]);
    // タブの数字だけ（全件の中身は返さない）
    const counts = (await c.req("GET", "/v1/dir/counts")).json;
    assert.deepEqual([counts.companies, counts.people], [32, 2]);
    assert.equal(counts.list, undefined);
    // 一覧の検索は、メモ・プロフィールの値も、空白区切りの全部の語で探す（カタカナとひらがなの違いは無視）
    await c.req("PATCH", `/v1/dir/companies/${xyz.id}`, { note: "工場の見学に行った", profile: { industry: "金属加工" } });
    assert.deepEqual((await c.req("GET", "/v1/dir/companies?q=" + encodeURIComponent("金属 見学"))).json.companies.map((x: any) => x.id), [xyz.id]);
    assert.equal((await c.req("GET", "/v1/dir/companies?q=" + encodeURIComponent("金属 東京"))).json.total, 0);
    await c.req("PATCH", `/v1/dir/people/${sato.id}`, { title: "ぶちょう" });
    assert.deepEqual((await c.req("GET", "/v1/dir/people?q=" + encodeURIComponent("ブチョウ"))).json.people.map((x: any) => x.id), [sato.id]);
    // 検索は上位だけ返し、全部で何件かも返す
    const r = (await c.req("GET", "/v1/dir/companies?q=" + encodeURIComponent("テスト会社") + "&limit=20")).json;
    assert.equal(r.companies.length, 20);
    assert.equal(r.total, 30);
  } finally {
    await c.close();
  }
});
