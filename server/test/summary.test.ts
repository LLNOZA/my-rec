import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanSuggestions, suggestVocabularyMock, vocabMaterial, buildVocabSuggestMessages, askMock, buildAskMessages, parseAskInput, buildSummaryMessages, buildTitleMessages, cleanTitle, parseSummaryInput, parseSummaryOutput, parseTitleInput, pastTitlesFor, summarizeMock, summaryText, titleMock, vocabularyPrompt } from "../src/summary.ts";
import { setup } from "./helpers.ts";

const utterances = [
  { ms: 1000, speaker: "自分", text: "来週の金曜までに見積もりを出します。" },
  { ms: 9000, speaker: "相手", text: "お願いします。価格はマイレックの標準プランで決めましょう。" },
  { ms: 20000, speaker: "自分", text: "導入時期はまだ決まっていません。" },
];

test("要約：字幕に行番号を付け、答えの行番号を時刻に直す", () => {
  const input = parseSummaryInput({ title: "商談", language: "ja", utterances, notes: "価格の話", highlights: [{ ms: 9000, text: "標準プラン" }] });
  input.vocabulary = ["myrec"];
  const m = buildSummaryMessages(input);
  assert.equal(m.lines, 3);
  assert.equal(m.truncated, false);
  assert.match(m.user, /\[2\] 00:09 相手：/);
  assert.match(m.user, /用語集：myrec/);
  assert.match(m.user, /印の付いた発言/);
  const out = parseSummaryOutput(JSON.stringify({
    overview: "見積もりと価格を話した。",
    decisions: [{ text: "価格は標準プラン", line: 2 }],
    issues: [{ text: "導入時期が未定", line: 3 }, { text: "", line: 1 }],
    todos: [{ text: "見積もりを出す", owner: "自分", due: "来週の金曜", line: 1 }, { text: "根拠なし", line: 99 }],
  }), input, m.lines)!;
  assert.equal(out.decisions[0].ms, 9000);
  assert.equal(out.issues.length, 1);
  assert.deepEqual(out.todos[0], { text: "見積もりを出す", owner: "自分", due: "来週の金曜", ms: 1000 });
  assert.equal(out.todos[1].ms, null);
  assert.match(summaryText(out), /【次にやること】\n・見積もりを出す（自分・来週の金曜）/);
  assert.equal(parseSummaryOutput("こんにちは", input, 3), null);
});

test("要約：合意がはっきりしないものは「要確認」、提案や却下案は拾わない決まりを伝える", () => {
  const input = parseSummaryInput({ title: "商談", language: "ja", utterances });
  const m = buildSummaryMessages(input);
  assert.match(m.system, /却下された案/);
  assert.match(m.system, /必ず日本語で書く/);
  assert.match(m.system, /数字・金額・日付は、字幕/);
  const out = parseSummaryOutput(JSON.stringify({
    overview: "x",
    decisions: [{ text: "標準プランで進める", line: 2, tentative: true }, { text: "確定", line: 2, tentative: false }],
    issues: [{ text: "課題", line: 3, tentative: true }],
    todos: [{ text: "見積もり", owner: null, due: null, line: 1, tentative: true }],
  }), input, m.lines)!;
  assert.equal(out.decisions[0].tentative, true);
  assert.equal(out.decisions[1].tentative, undefined);
  assert.equal(out.issues[0].tentative, undefined); // 課題には付けない
  assert.equal(out.todos[0].tentative, true);
  assert.match(summaryText(out), /標準プランで進める（要確認）/);
  assert.match(summaryText(out), /・見積もり（要確認）/);
});

test("要約：長すぎる字幕は途中まで読み、その旨を返す", () => {
  const many = Array.from({ length: 4000 }, (_, i) => ({ ms: i * 1000, speaker: "自分", text: "あ".repeat(100) }));
  const m = buildSummaryMessages({ ...parseSummaryInput({ utterances: many }), vocabulary: [] });
  assert.ok(m.truncated);
  assert.ok(m.lines < 4000 && m.lines > 1000);
});

test("単語登録のヒントは長くなりすぎない", () => {
  assert.equal(vocabularyPrompt([]), null);
  assert.ok(vocabularyPrompt(Array.from({ length: 200 }, (_, i) => `用語その${i}`))!.length <= 600);
});

test("POST /v1/summarize：キーがなければ 503、字幕がなければ 400、単語登録を要約に渡す", async () => {
  let seen: string[] = [];
  const c = await setup({ env: { RECALL_MODE: "mock" }, summarize: async (k, input, now) => { seen = input.vocabulary; return summarizeMock(k, input, now); } });
  try {
    // 差し替えがあるので、キーなしでも動く。字幕なしは 400
    const none = await c.req("POST", "/v1/summarize", { title: "t", utterances: [] });
    assert.equal(none.status, 400);
    assert.match(none.json.message, /字幕がない/);
    await c.req("PUT", "/v1/vocabulary", { terms: ["myrec", "ミライ工房"] });
    const r = await c.req("POST", "/v1/summarize", { title: "商談", language: "ja", utterances, highlights: [{ ms: 9000, text: "標準プラン" }] });
    assert.equal(r.status, 200);
    assert.deepEqual(seen, ["myrec", "ミライ工房"]);
    assert.equal(r.json.summary.v, 1);
    assert.equal(r.json.summary.decisions[0].ms, 1000);
    assert.equal(r.json.summary.issues[0].ms, 9000);
    assert.match(r.json.text, /【決まったこと】/);
    assert.equal((await c.req("POST", "/v1/summarize", { utterances }, null)).status, 401);
  } finally { await c.close(); }
  const c2 = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const r = await c2.req("POST", "/v1/summarize", { utterances });
    assert.equal(r.status, 503);
    assert.equal(r.json.error, "anthropic_not_configured");
    assert.match(r.json.message, /Claude の API キー/);
    // OpenAI のキーだけ入っていても、要約は Claude のキーを求める
    await c2.req("PUT", "/v1/config", { openaiApiKey: "sk-test_abcdefghijklmnopqrstuvwxyz0123" });
    assert.equal((await c2.req("POST", "/v1/summarize", { utterances })).status, 503);
    // Claude のキー：形を確かめて保存し、入っているかだけを返す
    assert.equal((await c2.req("PUT", "/v1/config", { anthropicApiKey: "sk-test_abcdefghijklmnopqrstuvwxyz0123" })).status, 400);
    const saved = await c2.req("PUT", "/v1/config", { anthropicApiKey: "sk-ant-test_abcdefghijklmnopqrstuvwxyz0123" });
    assert.equal(saved.json.anthropicKeySet, true);
    assert.equal(JSON.stringify(saved.json).includes("sk-ant-"), false);
    assert.equal((await c2.req("PUT", "/v1/config", { anthropicApiKey: null })).json.anthropicKeySet, false);
    assert.equal((await c2.req("POST", "/v1/config/test-anthropic")).json.ok, false);
  } finally { await c2.close(); }
});

test("単語登録：ユーザーごとに持ち、重なりと空を除く。文字起こしのヒントになる", async () => {
  let prompt: string | null | undefined;
  const c = await setup({ env: { RECALL_MODE: "mock" }, transcribe: async (_k, _w, _l, _m, p) => { prompt = p; return { ok: true as const, text: "ok" }; } });
  try {
    assert.deepEqual((await c.req("GET", "/v1/vocabulary")).json, { terms: [], updatedAt: null, seededAt: null });
    const put = await c.req("PUT", "/v1/vocabulary", { terms: [" myrec ", "myrec", "", "ミライ工房", 3] });
    assert.deepEqual(put.json.terms, ["myrec", "ミライ工房"]);
    assert.ok(put.json.updatedAt);
    assert.deepEqual((await c.req("GET", "/v1/vocabulary")).json.terms, ["myrec", "ミライ工房"]);
    // ほかのユーザーには見えない
    const other = c.otherUserToken();
    assert.deepEqual((await c.req("GET", "/v1/vocabulary", undefined, other)).json.terms, []);
    assert.equal((await c.req("PUT", "/v1/vocabulary", { terms: ["あ".repeat(51)] })).status, 400);
    assert.equal((await c.req("PUT", "/v1/vocabulary", { terms: "x" })).status, 400);
    const wav = new Uint8Array(44 + 3200);
    const wv = new DataView(wav.buffer);
    wav.set([0x52, 0x49, 0x46, 0x46], 0);
    wv.setUint32(4, 36 + 3200, true);
    wav.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
    wv.setUint32(16, 16, true);
    wv.setUint16(20, 1, true);
    wv.setUint16(22, 1, true);
    wv.setUint32(24, 16000, true);
    wv.setUint32(28, 32000, true);
    wv.setUint16(32, 2, true);
    wv.setUint16(34, 16, true);
    wav.set([0x64, 0x61, 0x74, 0x61], 36);
    wv.setUint32(40, 3200, true);
    const t = await fetch(c.base + "/v1/transcribe?language=ja-JP", { method: "POST", body: wav, headers: { Authorization: `Bearer ${c.token}` } });
    assert.equal(t.status, 200);
    assert.equal(prompt, "myrec、ミライ工房");
  } finally { await c.close(); }
});

test("会議名：「会社名 名前様｜テーマ」の形を伝え、参加者・予定の題名を渡す。長い字幕は頭を多めに間引く", () => {
  const long = Array.from({ length: 3000 }, (_, i) => ({ ms: i * 1000, speaker: "相手", text: `発言その${i}の中身をここに書きます。` }));
  const input = parseTitleInput({ title: "定例", utterances: long, participants: [{ name: "山田 太郎", email: "yamada@abc-shoji.example" }, { name: "" }], organizer: { name: "自分", email: null } });
  assert.equal(input.participants.length, 1);
  const m = buildTitleMessages(input);
  assert.match(m.system, /会社名 名前様｜テーマ/);
  assert.match(m.user, /今の会議名.*定例/);
  assert.match(m.user, /山田 太郎 <yamada@abc-shoji.example>/);
  assert.match(m.user, /発言その0の/);
  assert.match(m.user, /（中略）/);
  assert.ok(m.user.length < 30_000);
  assert.throws(() => parseTitleInput({ utterances: [{ ms: 0, text: "はい" }] }), /短い/);
});

test("会議名：答えを整える（かぎ括弧・改行・半角の区切り・長さ）", () => {
  assert.equal(cleanTitle("「ABC商事 | 導入相談」"), "ABC商事｜導入相談");
  assert.equal(cleanTitle("山田様｜契約\n条件"), "山田様｜契約 条件");
  assert.equal([...cleanTitle("あ".repeat(80))!].length, 50);
  assert.equal(cleanTitle("  "), null);
  assert.equal(cleanTitle(3), null);
});

test("POST /v1/title：会議名を返す。キーがなければ 503、字幕が短ければ 400", async () => {
  let seen: string[] = [];
  const c = await setup({ env: { RECALL_MODE: "mock" }, title: async (k, input) => { seen = input.vocabulary; return titleMock(k, input); } });
  try {
    const short = await c.req("POST", "/v1/title", { utterances: [{ ms: 0, speaker: "相手", text: "どうも" }] });
    assert.equal(short.status, 400);
    await c.req("PUT", "/v1/vocabulary", { terms: ["myrec"] });
    const body = { title: "15:00 の会議", utterances: [...utterances, ...utterances, ...utterances, ...utterances], participants: [{ name: "ABC商事", email: null }] };
    const r = await c.req("POST", "/v1/title", body);
    assert.equal(r.status, 200);
    assert.match(r.json.title, /^ABC商事｜/);
    assert.deepEqual(seen, ["myrec"]);
    assert.equal((await c.req("POST", "/v1/title", body, null)).status, 401);
  } finally { await c.close(); }
  const c2 = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const r = await c2.req("POST", "/v1/title", { utterances: [...utterances, ...utterances, ...utterances, ...utterances] });
    assert.equal(r.status, 503);
    assert.equal(r.json.error, "anthropic_not_configured");
  } finally { await c2.close(); }
});

test("質問：字幕に時刻（利用者の時計）を付け、これまでの質問と答えを会話として渡す", () => {
  const input = parseAskInput({
    question: "決まったことは？",
    startedAt: "2026-11-30T04:03:00.000Z",
    tzOffsetMin: 540,
    utterances: [{ ms: 0, speaker: "自分", text: "始めます" }, { ms: 65_000, speaker: "相手", text: "見積もりは来週" }],
    history: [{ q: "相手は？", a: "ABC商事です" }, { q: "", a: "x" }],
    summary: "要約の文",
  });
  input.vocabulary = ["myrec"];
  const m = buildAskMessages(input);
  assert.equal(m.messages.length, 3);
  assert.match(m.messages[0].content as string, /13:03:00 自分：始めます/);
  assert.match(m.messages[0].content as string, /13:04:05 相手：見積もりは来週/);
  assert.match(m.messages[0].content as string, /質問：相手は？/);
  assert.equal(m.messages[1].content, "ABC商事です");
  assert.match(m.messages[2].content as string, /質問：決まったことは？$/);
  assert.match(m.messages[2].content as string, /用語集：myrec/);
  assert.match(m.messages[2].content as string, /要約：\n要約の文/);
  assert.throws(() => parseAskInput({ question: "  " }), /質問を入れてください/);
});

test("POST /v1/ask：答えを返す。キーがなければ 503、質問がなければ 400", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, ask: askMock });
  try {
    assert.equal((await c.req("POST", "/v1/ask", { question: "" })).status, 400);
    const r = await c.req("POST", "/v1/ask", { question: "今の話は？", utterances });
    assert.equal(r.status, 200);
    assert.match(r.json.answer, /今の話は？/);
    assert.equal((await c.req("POST", "/v1/ask", { question: "x" }, null)).status, 401);
  } finally { await c.close(); }
  const c2 = await setup({ env: { RECALL_MODE: "mock" } });
  try {
    const r = await c2.req("POST", "/v1/ask", { question: "x", utterances });
    assert.equal(r.status, 503);
    assert.equal(r.json.error, "anthropic_not_configured");
  } finally { await c2.close(); }
});

test("単語の候補：会議の文書から材料を作り、登録済みと重なりを除く", () => {
  const docs = [{ meeting: { title: "ABC商事｜展示会の相談" }, participants: [{ name: "佐藤 花子", email: "hanako@abc-trading.example" }], notes: "大阪案件", utterances: [{ speaker: "browser", text: "未来幸房の件です", speakerName: "みさき" }, { speaker: "me", text: "x", hiddenReason: "echo" }] }];
  const m = vocabMaterial(docs);
  assert.equal(m.length, 1);
  assert.deepEqual(m[0].people, ["佐藤 花子 <hanako@abc-trading.example>", "みさき"]);
  assert.deepEqual(m[0].lines, ["みさき：未来幸房の件です"]);
  const msg = buildVocabSuggestMessages(m, ["myrec"]);
  assert.match(msg.user, /登録済みの語：myrec/);
  assert.match(msg.user, /## 会議1：ABC商事｜展示会の相談/);
  assert.deepEqual(cleanSuggestions([{ term: "myrec", reason: "" }, { term: " Mirai工房 ", reason: "誤変換" }, { term: "MIRAI工房", reason: "" }, { term: "", reason: "" }], ["MyRec"]), [{ term: "Mirai工房", reason: "誤変換" }]);
});

test("POST /v1/vocabulary/suggest：同期した会議から候補を返す。会議がなければ 400", async () => {
  const c = await setup({ env: { RECALL_MODE: "mock" }, suggestVocabulary: suggestVocabularyMock });
  try {
    assert.equal((await c.req("POST", "/v1/vocabulary/suggest", {})).status, 400);
    const data = { v: 1, meeting: { id: "m1", title: "ABC商事｜展示会の相談", meetingUrl: null, startedAt: "2026-11-30T03:00:00.000Z", endedAt: null, status: "ended" }, runs: [], utterances: [], revisions: [], gaps: [], bot: null, participants: [{ name: "佐藤 花子", email: null }] };
    await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 0, deleted: false, data }] });
    await c.req("PUT", "/v1/vocabulary", { terms: ["佐藤 花子"] });
    const r = await c.req("POST", "/v1/vocabulary/suggest", {});
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.terms.map((t: any) => t.term), ["ABC商事"]);
    assert.equal(r.json.meetings, 1);
    // 自動登録（apply）は字幕が少ないとしない
    assert.equal((await c.req("POST", "/v1/vocabulary/suggest", { apply: true })).status, 400);
    const long = { ...data, utterances: Array.from({ length: 100 }, (_, i) => ({ id: `u${i}`, speaker: "browser", startMs: i * 1000, endMs: i * 1000 + 900, text: "展示会のホテルの予約と延長料金について確認させてください。", revision: 0 })) };
    await c.req("POST", "/v1/sync/push", { docs: [{ id: "m1", baseSeq: 1, deleted: false, data: long }] });
    const a = await c.req("POST", "/v1/vocabulary/suggest", { apply: true });
    assert.equal(a.status, 200);
    assert.deepEqual(a.json.added, ["ABC商事"]);
    assert.deepEqual(a.json.vocabulary.terms, ["佐藤 花子", "ABC商事"]);
    const v = await c.req("GET", "/v1/vocabulary");
    assert.ok(v.json.seededAt);
    // 2回目は何もしない
    const again = await c.req("POST", "/v1/vocabulary/suggest", { apply: true });
    assert.equal(again.json.skipped, "already_seeded");
  } finally { await c.close(); }
});

test("会議名：同じ相手との過去の会議名を拾う（メール・社名のドメイン・名前）。どの会議にもいる人は手がかりにしない", () => {
  const input = parseTitleInput({
    title: "打ち合わせ",
    utterances: [{ ms: 0, speaker: "相手", text: "あ".repeat(200) }],
    participants: [{ name: "大山 太郎", email: "oyama@abc-shoji.example" }, { name: "自分", email: "me@myco.example" }],
  });
  const P = (ps: any[]) => JSON.stringify(ps);
  const me = { name: "自分", email: "me@myco.example" };
  const rows = [
    { title: "ABC商事 大山様｜在庫の相談", participants: P([me, { name: "大山 太郎", email: "oyama@abc-shoji.example" }]), organizer: null, titleSource: "ai" },
    { title: "ABC商事 鈴木様｜契約の確認", participants: P([me, { name: "鈴木", email: "suzuki@abc-shoji.example" }]), organizer: null, titleSource: "user" },
    { title: "XYZ｜別件", participants: P([me, { name: "田中", email: "tanaka@xyz.example" }]), organizer: null, titleSource: "ai" },
    { title: "社内定例｜週次", participants: P([me]), organizer: null, titleSource: "ai" },
    { title: "gmailの人｜相談", participants: P([me, { name: "佐藤", email: "sato@gmail.com" }]), organizer: null, titleSource: "ai" },
  ];
  const got = pastTitlesFor(input, rows);
  assert.deepEqual(got, ["ABC商事 鈴木様｜契約の確認", "ABC商事 大山様｜在庫の相談"]);
  input.pastTitles = got;
  assert.match(buildTitleMessages(input).user, /同じ相手との過去の会議名：\n- ABC商事 鈴木様/);
});
