// 会議の要約（Claude）と、ユーザーごとの単語登録（CONTRACTS.md 15章）
import { withAttachments, type ContentBlock } from "./prep.ts";
import Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "./service.ts";
import type { SqlDb } from "./sql.ts";

export interface SummaryInput {
  /** 17.37 予定・会議に付けた資料（「AI に渡す」もの）。サーバーが置き場から読んで入れる */
  attachments?: ContentBlock[];
  title: string;
  language: string;
  startedAt: string | null;
  utterances: { ms: number; speaker: string; text: string }[];
  notes: string | null;
  highlights: { ms: number; text: string | null }[];
  vocabulary: string[];
}
export interface SummaryItem { text: string; ms: number | null; /** 決まったこと・次にやること：はっきり合意されていない（要確認） */ tentative?: boolean }
export interface SummaryTodo extends SummaryItem { owner: string | null; due: string | null; /** 17.85 完了・利用者が触った */ done?: boolean; touched?: boolean }
export interface Summary {
  v: 1;
  overview: string;
  decisions: SummaryItem[];
  issues: SummaryItem[];
  todos: SummaryTodo[];
  generatedAt: string;
  model: string;
  /** 字幕が長すぎて、後ろを読まずに作った */
  truncated: boolean;
}
export type SummarizeResult = { ok: true; summary: Summary } | { ok: false; retryable: boolean; message: string };

const MAX_CHARS = 150_000;
const MAX_UTTERANCES = 20_000;
export const VOCAB_MAX_TERMS = 200;
export const VOCAB_MAX_LEN = 50;

const clock = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const p = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
};

export function parseSummaryInput(body: unknown): SummaryInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const raw = Array.isArray(b.utterances) ? b.utterances : [];
  if (raw.length > MAX_UTTERANCES) throw new HttpError(413, "too_large", "字幕が多すぎます");
  const utterances = raw
    .map((u: any) => ({ ms: Number(u?.ms), speaker: typeof u?.speaker === "string" ? u.speaker.slice(0, 60) : "", text: typeof u?.text === "string" ? u.text.trim() : "" }))
    .filter((u) => Number.isFinite(u.ms) && u.text)
    .sort((a, c) => a.ms - c.ms);
  if (!utterances.length) throw new HttpError(400, "no_transcript", "字幕がないため、要約を作れません");
  const highlights = (Array.isArray(b.highlights) ? b.highlights : [])
    .map((h: any) => ({ ms: Number(h?.ms), text: typeof h?.text === "string" ? h.text.slice(0, 500) : null }))
    .filter((h) => Number.isFinite(h.ms))
    .slice(0, 200);
  return {
    title: typeof b.title === "string" ? b.title.slice(0, 200) : "",
    language: typeof b.language === "string" ? b.language.slice(0, 10) : "ja",
    startedAt: typeof b.startedAt === "string" ? b.startedAt.slice(0, 40) : null,
    utterances,
    notes: typeof b.notes === "string" && b.notes.trim() ? b.notes.slice(0, 20_000) : null,
    highlights,
    vocabulary: [],
  };
}

/** モデルに渡す文。字幕には行番号を付け、根拠を行番号で答えさせる */
export function buildSummaryMessages(input: SummaryInput): { system: string; user: string; lines: number; truncated: boolean } {
  const en = input.language.toLowerCase().startsWith("en");
  const system = [
    "あなたは会議の記録係です。渡された字幕から、会議の要約を作ります。読むのは、その会議に出た人と、出られなかった同僚です。",
    "決まりごと：",
    "- 字幕・メモに書かれていないことは書かない。推測で担当者や期限を補わない（分からなければ null）。",
    "- 字幕は音声認識の結果で、誤変換がある。用語集があれば、その表記に合わせる。人名・社名・製品名・数字・金額・日付は、字幕（または用語集）の表記のまま書き、言い換えたり丸めたりしない。",
    "- decisions と todos に入れるのは、その場で合意されたこと・誰かが引き受けたことだけ。提案・案・仮定の話・却下された案・「検討する」「できたら」程度の話は入れない（必要なら issues に書く）。",
    "- 合意や担当がはっきりしないものを decisions・todos に入れるときは tentative を true にする（画面に「要確認」と出る）。はっきりしていれば false。",
    "- 話者名は音声認識の都合で取り違えていることがある。担当者（owner）は、字幕の中で本人が引き受けた・名指しされたときだけ入れる。",
    "- 「印の付いた発言」と「メモ」は、利用者が大事だと思った所。優先して拾う。",
    "- 各項目の line には、根拠になる字幕の行番号（[] の中の数字）を 1 つ入れる。根拠がなければ null。",
    "- overview は 2〜4 文。decisions（決まったこと）・issues（残った課題・懸念）・todos（次にやること）は、それぞれ多くて 8 件。なければ空の配列。",
    `- 文は必ず${en ? "英語" : "日本語"}で書く（字幕に別の言語が混じっていても）。短く言い切る。`,
  ].join("\n");
  const head: string[] = [];
  if (input.title) head.push(`会議名：${input.title}`);
  if (input.startedAt) head.push(`開始：${input.startedAt}`);
  if (input.vocabulary.length) head.push(`用語集：${input.vocabulary.join("、")}`);
  if (input.notes) head.push(`メモ：\n${input.notes}`);
  if (input.highlights.length) head.push(`印の付いた発言：\n${input.highlights.map((h) => `- ${clock(h.ms)} ${h.text ?? ""}`).join("\n")}`);
  let used = 0;
  let lines = 0;
  const out: string[] = [];
  for (const u of input.utterances) {
    const line = `[${lines + 1}] ${clock(u.ms)} ${u.speaker || "話者"}：${u.text}`;
    if (used + line.length > MAX_CHARS) break;
    out.push(line);
    used += line.length + 1;
    lines++;
  }
  return { system, user: `${head.join("\n")}\n\n字幕：\n${out.join("\n")}`, lines, truncated: lines < input.utterances.length };
}

/** モデルの答えを確かめて、行番号を時刻に直す */
export function parseSummaryOutput(text: string, input: SummaryInput, lines: number): Omit<Summary, "generatedAt" | "model" | "truncated"> | null {
  let v: any;
  try {
    v = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, ""));
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || typeof v.overview !== "string") return null;
  const ms = (line: unknown) => {
    const n = Number(line);
    return Number.isInteger(n) && n >= 1 && n <= lines ? input.utterances[n - 1].ms : null;
  };
  const str = (x: unknown, max: number) => (typeof x === "string" && x.trim() ? x.trim().slice(0, max) : null);
  const items = (a: unknown, withFlag = false) =>
    (Array.isArray(a) ? a : [])
      .map((x: any) => ({ text: str(x?.text, 500), ms: ms(x?.line), ...(withFlag && x?.tentative === true ? { tentative: true } : {}) }))
      .filter((x): x is SummaryItem => !!x.text)
      .slice(0, 12);
  const todos = (Array.isArray(v.todos) ? v.todos : [])
    .map((x: any) => ({ text: str(x?.text, 500), owner: str(x?.owner, 80), due: str(x?.due, 80), ms: ms(x?.line), ...(x?.tentative === true ? { tentative: true } : {}) }))
    .filter((x: any): x is SummaryTodo => !!x.text)
    .slice(0, 12);
  return { v: 1, overview: v.overview.trim().slice(0, 2000), decisions: items(v.decisions, true), issues: items(v.issues), todos };
}

/** 古い端末・ほかの AI（MCP）向けの、文だけの要約 */
export function summaryText(s: Pick<Summary, "overview" | "decisions" | "issues" | "todos">): string {
  const parts = [s.overview];
  const flag = (x: SummaryItem) => (x.tentative ? "（要確認）" : "");
  if (s.decisions.length) parts.push("【決まったこと】\n" + s.decisions.map((x) => `・${x.text}${flag(x)}`).join("\n"));
  if (s.issues.length) parts.push("【課題】\n" + s.issues.map((x) => `・${x.text}`).join("\n"));
  if (s.todos.length) parts.push("【次にやること】\n" + s.todos.map((x) => `・${x.done ? "（済み）" : ""}${x.text}${x.owner ? `（${x.owner}${x.due ? `・${x.due}` : ""}）` : x.due ? `（${x.due}）` : ""}${flag(x)}`).join("\n"));
  return parts.join("\n\n");
}

/** 要約に使うモデル。環境変数 SUMMARY_MODEL で替えられる */
export const SUMMARY_MODEL = "claude-opus-5-5";

/** 答えの形（構造化出力）。行番号は、あとで時刻に直す */
const item = { type: "object", properties: { text: { type: "string" }, line: { type: ["integer", "null"] } }, required: ["text", "line"], additionalProperties: false };
const flagged = { type: "object", properties: { text: { type: "string" }, line: { type: ["integer", "null"] }, tentative: { type: "boolean" } }, required: ["text", "line", "tentative"], additionalProperties: false };
const SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    overview: { type: "string" },
    decisions: { type: "array", items: flagged },
    issues: { type: "array", items: item },
    todos: {
      type: "array",
      items: {
        type: "object",
        properties: { text: { type: "string" }, owner: { type: ["string", "null"] }, due: { type: ["string", "null"] }, line: { type: ["integer", "null"] }, tentative: { type: "boolean" } },
        required: ["text", "owner", "due", "line", "tentative"],
        additionalProperties: false,
      },
    },
  },
  required: ["overview", "decisions", "issues", "todos"],
  additionalProperties: false,
};

/**
 * Claude（Anthropic の API）で要約を作る。キーはサーバーから出さない。
 * 字幕は長くなるので、ストリーミングで受けて最後のメッセージを使う（HTTP の待ち時間切れを避ける）。
 * Claude が安全上の理由で断ったときに備えて、サーバー側の代替モデルへの切り替え（fallbacks）を付ける。
 */
export async function summarizeWithClaude(key: string, input: SummaryInput, nowIso: string, model: string = process.env.SUMMARY_MODEL || SUMMARY_MODEL): Promise<SummarizeResult> {
  const m = buildSummaryMessages(input);
  const client = new Anthropic({ apiKey: key, maxRetries: 1 });
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages
      .stream({
        model,
        max_tokens: 16000,
        thinking: { type: "adaptive" },
        output_config: { effort: "medium", format: { type: "json_schema", schema: SUMMARY_SCHEMA } },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: m.system,
        messages: [{ role: "user", content: withAttachments(m.user, input.attachments) as Anthropic.Beta.BetaContentBlockParam[] | string }],
      })
      .finalMessage();
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, retryable: false, message: "Claude の API キーが正しくありません" };
    if (e instanceof Anthropic.PermissionDeniedError) return { ok: false, retryable: false, message: "この Claude の API キーでは、要約のモデルを使えません" };
    if (e instanceof Anthropic.RateLimitError) return { ok: false, retryable: true, message: "Claude が混み合っているか、利用上限に達しています。少し待ってからもう一度試してください" };
    if (e instanceof Anthropic.BadRequestError) return { ok: false, retryable: false, message: `Claude が要求を受け付けませんでした：${e.message.slice(0, 200)}` };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, retryable: true, message: "Claude につながりませんでした。もう一度試してください" };
    if (e instanceof Anthropic.APIError) {
      const retryable = (e.status ?? 500) >= 500;
      return { ok: false, retryable, message: retryable ? `Claude が混み合っています（${e.status}）` : `Claude が ${e.status} を返しました：${e.message.slice(0, 200)}` };
    }
    throw e;
  }
  if (message.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude がこの会議の要約を断りました（内容が安全上の基準に触れた可能性があります）" };
  if (message.stop_reason === "max_tokens") return { ok: false, retryable: true, message: "要約が長くなりすぎて途中で切れました。もう一度試してください" };
  const text = message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  const parsed = parseSummaryOutput(text, input, m.lines);
  if (!parsed) return { ok: false, retryable: true, message: "要約の形が正しくありませんでした。もう一度試してください" };
  // 代替モデルが答えたときは、実際に答えたモデルの名前が入る
  return { ok: true, summary: { ...parsed, generatedAt: nowIso, model: message.model, truncated: m.truncated } };
}

/** Claude のキーが使えるか確かめる（要約に使うモデルの情報を読む。料金はかからない） */
export async function testAnthropicKey(key: string, model: string = process.env.SUMMARY_MODEL || SUMMARY_MODEL): Promise<{ ok: boolean; message: string }> {
  try {
    const info = await new Anthropic({ apiKey: key, maxRetries: 0, timeout: 15000 }).models.retrieve(model);
    return { ok: true, message: `Claude につながりました（要約のモデル：${info.display_name}）` };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, message: "Claude の API キーが正しくありません" };
    if (e instanceof Anthropic.NotFoundError || e instanceof Anthropic.PermissionDeniedError) return { ok: false, message: `このキーでは、要約のモデル（${model}）を使えません` };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, message: "Claude につながりませんでした" };
    if (e instanceof Anthropic.APIError) return { ok: false, message: `Claude が ${e.status} を返しました` };
    throw e;
  }
}

/** 試験と画面確認用：字幕から決まった形の要約を作る */
export async function summarizeMock(_key: string, input: SummaryInput, nowIso: string): Promise<SummarizeResult> {
  const m = buildSummaryMessages(input);
  const first = input.utterances[0], last = input.utterances[Math.min(m.lines, input.utterances.length) - 1];
  return {
    ok: true,
    summary: {
      v: 1,
      overview: `模擬の要約：${input.utterances.length} 件の発言がありました。${input.vocabulary.length ? `用語集 ${input.vocabulary.length} 語。` : ""}`,
      decisions: [{ text: `決まったこと（模擬）：${first.text.slice(0, 40)}`, ms: first.ms }],
      issues: input.highlights.map((h) => ({ text: `印の付いた発言：${h.text ?? ""}`, ms: h.ms })).slice(0, 3),
      todos: [{ text: `次にやること（模擬）：${last.text.slice(0, 40)}`, owner: null, due: null, ms: last.ms }],
      generatedAt: nowIso,
      model: "mock",
      truncated: m.truncated,
    },
  };
}

// ---- 単語登録（ユーザーごと。app_config の vocab:<ユーザー ID>）----

export interface Vocabulary { terms: string[]; updatedAt: string | null; /** これまでの会議から自動で登録した時刻（まだなら null） */ seededAt?: string | null }

export function cleanTerms(input: unknown): string[] {
  if (!Array.isArray(input)) throw new HttpError(400, "bad_request", "terms が必要です");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of input) {
    if (typeof t !== "string") continue;
    const s = t.replace(/[\r\n\t,、]/g, " ").trim();
    if (!s || seen.has(s)) continue;
    if (s.length > VOCAB_MAX_LEN) throw new HttpError(400, "term_too_long", `1 語は ${VOCAB_MAX_LEN} 文字までです：${s.slice(0, 20)}…`);
    seen.add(s);
    out.push(s);
  }
  if (out.length > VOCAB_MAX_TERMS) throw new HttpError(400, "too_many", `登録できるのは ${VOCAB_MAX_TERMS} 語までです`);
  return out;
}

export function getVocabulary(db: SqlDb, userId: string): Vocabulary {
  const seed = db.prepare("SELECT value FROM app_config WHERE key = ?").get(`vocab-seeded:${userId}`) as { value: string } | undefined;
  const seededAt = seed?.value ?? null;
  const r = db.prepare("SELECT value, updated_at FROM app_config WHERE key = ?").get(`vocab:${userId}`) as { value: string; updated_at: string } | undefined;
  if (!r) return { terms: [], updatedAt: null, seededAt };
  try {
    const terms = JSON.parse(r.value);
    return { terms: Array.isArray(terms) ? terms.filter((t) => typeof t === "string") : [], updatedAt: r.updated_at, seededAt };
  } catch {
    return { terms: [], updatedAt: null, seededAt };
  }
}

/** これまでの会議から自動で登録したことを記録する（null で消す：失敗したときにやり直せるように） */
export function setVocabularySeeded(db: SqlDb, userId: string, at: string | null) {
  if (at === null) db.prepare("DELETE FROM app_config WHERE key = ?").run(`vocab-seeded:${userId}`);
  else db.prepare("INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(`vocab-seeded:${userId}`, at, at);
}

export function putVocabulary(db: SqlDb, userId: string, terms: string[], nowIso: string): Vocabulary {
  db.prepare("INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(`vocab:${userId}`, JSON.stringify(terms), nowIso);
  return { ...getVocabulary(db, userId), terms, updatedAt: nowIso };
}

/** 音声認識に渡すヒント（OpenAI の prompt）。長くなりすぎないように切る */
export function vocabularyPrompt(terms: string[]): string | null {
  if (!terms.length) return null;
  let s = "";
  for (const t of terms) {
    if (s.length + t.length + 1 > 600) break;
    s += (s ? "、" : "") + t;
  }
  return s;
}

// ---- 会議名を AI で付ける（17.5）：相手とテーマが分かる短い名前 ----

export interface TitleInput {
  /** 今の会議名（予定の題名のことがある） */
  title: string;
  language: string;
  utterances: { ms: number; speaker: string; text: string }[];
  participants: { name: string; email: string | null }[];
  organizer: { name: string; email: string | null } | null;
  notes: string | null;
  vocabulary: string[];
  /** 同じ相手との過去の会議名（呼び方をそろえる）。サーバーが入れる */
  pastTitles: string[];
}
export type TitleResult = { ok: true; title: string; model: string } | { ok: false; retryable: boolean; message: string };

/** 会議名に使うモデル。短い答えなので Sonnet・effort low で十分。環境変数 TITLE_MODEL で替えられる */
export const TITLE_MODEL = "claude-sonnet-5-5";
export const TITLE_MAX = 50;
/** 名前を付けるのに読む字幕の量。頭の方に議題が出ることが多いので、頭を多めに、残りは間引いて読む */
const TITLE_CHARS = 24_000;
/** これより短い字幕では名前を付けない（中身が分からない） */
export const TITLE_MIN_CHARS = 120;

const person = (x: any) => {
  const name = typeof x?.name === "string" ? x.name.trim().slice(0, 80) : "";
  const email = typeof x?.email === "string" && x.email.trim() ? x.email.trim().slice(0, 120) : null;
  return name || email ? { name: name || email!, email } : null;
};

export function parseTitleInput(body: unknown): TitleInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const raw = Array.isArray(b.utterances) ? b.utterances.slice(0, MAX_UTTERANCES) : [];
  const utterances = raw
    .map((u: any) => ({ ms: Number(u?.ms), speaker: typeof u?.speaker === "string" ? u.speaker.slice(0, 60) : "", text: typeof u?.text === "string" ? u.text.trim() : "" }))
    .filter((u) => Number.isFinite(u.ms) && u.text)
    .sort((a, c) => a.ms - c.ms);
  const chars = utterances.reduce((n, u) => n + u.text.length, 0);
  if (chars < TITLE_MIN_CHARS) throw new HttpError(400, "too_short", "字幕が短いため、会議名を付けられません");
  return {
    title: typeof b.title === "string" ? b.title.slice(0, 200) : "",
    language: typeof b.language === "string" ? b.language.slice(0, 10) : "ja",
    utterances,
    participants: (Array.isArray(b.participants) ? b.participants : []).map(person).filter((p): p is NonNullable<typeof p> => !!p).slice(0, 50),
    organizer: person(b.organizer),
    notes: typeof b.notes === "string" && b.notes.trim() ? b.notes.slice(0, 4000) : null,
    vocabulary: [],
    pastTitles: [],
  };
}

/** 社名にしないメールのドメイン（フリーメール・携帯） */
const FREE_MAIL = /(^|\.)(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|docomo|ezweb|au|softbank|i\.softbank|nifty|biglobe|ocn|so-net)\.|\.(ne\.jp)$/i;
const domainOf = (email: string | null) => {
  const d = email?.split("@")[1]?.toLowerCase().trim();
  return d && !FREE_MAIL.test(d) ? d : null;
};

export interface PastMeetingRow {
  title: string | null;
  participants: string | null;
  organizer: string | null;
  titleSource: string | null;
}

/**
 * 同じ相手との過去の会議名を拾う（会社名・呼び方をそろえるため）：参加者・主催者のメールアドレスか、
 * 社名のドメインか、名前が重なる会議。本人が直した名前を先に。新しい順に並んだ行を渡す
 */
export function pastTitlesFor(input: TitleInput, rows: PastMeetingRow[], max = 8): string[] {
  const parse = (j: string | null): any => {
    try {
      return j ? JSON.parse(j) : null;
    } catch {
      return null;
    }
  };
  const people = [...input.participants, ...(input.organizer ? [input.organizer] : [])];
  const emails = new Set(people.map((p) => p.email?.toLowerCase()).filter((e): e is string => !!e));
  const domains = new Set(people.map((p) => domainOf(p.email)).filter((d): d is string => !!d));
  const names = new Set(people.map((p) => p.name.replace(/\s+/g, "")).filter((n) => n.length >= 2 && !/@/.test(n)));
  // 自分（利用者本人）はどの会議にもいるので、半分以上の会議に出てくる人・ドメインは手がかりにしない
  const counts = new Map<string, number>();
  const metas = rows.map((r) => {
    const ps = [...(Array.isArray(parse(r.participants)) ? parse(r.participants) : []), parse(r.organizer)].map(person).filter((p): p is NonNullable<typeof p> => !!p);
    const keys = new Set<string>();
    for (const p of ps) {
      if (p.email) keys.add(`e:${p.email.toLowerCase()}`);
      const d = domainOf(p.email);
      if (d) keys.add(`d:${d}`);
      const n = p.name.replace(/\s+/g, "");
      if (n.length >= 2 && !/@/.test(n)) keys.add(`n:${n}`);
    }
    for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
    return { title: (r.title ?? "").trim(), user: r.titleSource === "user", keys };
  });
  const common = (k: string) => rows.length >= 4 && (counts.get(k) ?? 0) > rows.length / 2;
  const want = new Set([...[...emails].map((e) => `e:${e}`), ...[...domains].map((d) => `d:${d}`), ...[...names].map((n) => `n:${n}`)].filter((k) => !common(k)));
  if (!want.size) return [];
  const hits = metas.filter((m) => m.title && m.title !== input.title.trim() && [...m.keys].some((k) => want.has(k)) && /｜/.test(m.title));
  const ordered = [...hits.filter((m) => m.user), ...hits.filter((m) => !m.user)];
  const out: string[] = [];
  for (const m of ordered) if (!out.includes(m.title) && out.length < max) out.push(m.title);
  return out;
}

/** 字幕を TITLE_CHARS に収める：頭の 6 割はそのまま、残りは全体から等間隔に拾う */
function sampleLines(utts: TitleInput["utterances"]): string[] {
  const lines = utts.map((u) => `${clock(u.ms)} ${u.speaker || "話者"}：${u.text}`);
  const total = lines.reduce((n, l) => n + l.length + 1, 0);
  if (total <= TITLE_CHARS) return lines;
  const out: string[] = [];
  let used = 0;
  let i = 0;
  for (; i < lines.length && used + lines[i].length < TITLE_CHARS * 0.6; i++) {
    out.push(lines[i]);
    used += lines[i].length + 1;
  }
  const rest = lines.slice(i);
  const restChars = rest.reduce((n, l) => n + l.length + 1, 0);
  const step = Math.max(1, Math.ceil(restChars / (TITLE_CHARS - used)));
  out.push("（中略）");
  for (let j = 0; j < rest.length && used < TITLE_CHARS; j += step) {
    out.push(rest[j]);
    used += rest[j].length + 1;
  }
  return out;
}

export function buildTitleMessages(input: TitleInput): { system: string; user: string } {
  const en = input.language.toLowerCase().startsWith("en");
  const system = [
    "あなたは会議の記録係です。会議の一覧で見分けやすい、短い会議名を 1 つ付けます。",
    "形：「会社名 名前様｜テーマ」。",
    "- 相手：会議の相手を「会社名（団体名） 名前様」で書く（会社名と名前のあいだは半角スペース 1 つ）。例：「ABC商事 山田様」。",
    "  - 相手が何人かいるときは、主に話している人（いなければ最初の人）を 1 人書き、「ほか」を付ける。例：「ABC商事 山田様ほか」。",
    "  - 会社名が分からなければ「山田様」、名前が分からなければ「ABC商事」だけにする。",
    "  - 社外の相手がいなければ（社内の会議・一人のメモなど）、相手は書かずに「テーマ」だけにする。チーム名があれば「営業チーム定例｜…」のように書いてよい。",
    "- テーマ：何の会議か。具体的に（「打ち合わせ」「MTG」「会議」だけにしない）。例：「新機能の見積もり相談」「4月の採用計画」「契約更新の条件確認」。",
    "- 例：「ABC商事 山田様｜在庫管理システムの導入相談」「さくら会計事務所 佐藤様ほか｜決算資料の確認」「田中様｜業務委託契約の条件確認」「営業チーム定例｜第3四半期の目標見直し」。",
    `- 全体で ${TITLE_MAX} 文字以内。長くなるときはテーマを短くする（相手は削らない）。日付・時刻・「の会議」は付けない（一覧に日時は別に出る）。`,
    "- 「自分」は利用者本人なので相手にしない。予定の題名・参加者・メールアドレスの社名（ドメイン）・字幕の中の名乗りから相手を読む。フリーメール（gmail など）のドメインは社名にしない。",
    "- 字幕は音声認識の結果で誤変換がある。用語集があればその表記を使う。字幕・参加者・予定の題名に出てこない社名や人名を作らない。分からなければ相手は書かない。",
    "- 「同じ相手との過去の会議名」があれば、会社名・人の名前の書き方（正式名か略称か、漢字かカナか）はそれにそろえる。テーマは今回の中身で付ける。",
    "- 予定の題名がすでに相手とテーマを表していれば、それを活かしてよい。ただし形は「会社名 名前様｜テーマ」にそろえる（予定の題名に会社名がなくても、参加者のメールアドレスの社名や字幕の名乗りから分かれば足す）。",
    `- ${en ? "英語" : "日本語"}で書く。`,
  ].join("\n");
  const head: string[] = [];
  if (input.title) head.push(`今の会議名（予定の題名のことがある）：${input.title}`);
  if (input.organizer) head.push(`主催者：${input.organizer.name}${input.organizer.email ? ` <${input.organizer.email}>` : ""}`);
  if (input.participants.length) head.push(`参加者：${input.participants.map((p) => `${p.name}${p.email && p.email !== p.name ? ` <${p.email}>` : ""}`).join("、")}`);
  if (input.vocabulary.length) head.push(`用語集：${input.vocabulary.join("、")}`);
  if (input.pastTitles.length) head.push(`同じ相手との過去の会議名：\n${input.pastTitles.map((t) => `- ${t}`).join("\n")}`);
  if (input.notes) head.push(`メモ：\n${input.notes}`);
  return { system, user: `${head.join("\n")}\n\n字幕：\n${sampleLines(input.utterances).join("\n")}` };
}

/** モデルの答えを会議名に整える */
export function cleanTitle(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let t = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim().replace(/^[「『"']+|[」』"']+$/g, "").trim();
  t = t.replace(/\s*[|│]\s*/g, "｜");
  if (!t) return null;
  const chars = [...t];
  return chars.length > TITLE_MAX ? chars.slice(0, TITLE_MAX).join("") : t;
}

const TITLE_SCHEMA = { type: "object", properties: { title: { type: "string" } }, required: ["title"], additionalProperties: false };

export async function titleWithClaude(key: string, input: TitleInput, model: string = process.env.TITLE_MODEL || TITLE_MODEL): Promise<TitleResult> {
  const m = buildTitleMessages(input);
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 60_000 });
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages.create({
      model,
      max_tokens: 4000,
      output_config: { effort: "low", format: { type: "json_schema", schema: TITLE_SCHEMA } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: m.system,
      messages: [{ role: "user", content: m.user }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, retryable: false, message: "Claude の API キーが正しくありません" };
    if (e instanceof Anthropic.RateLimitError) return { ok: false, retryable: true, message: "Claude が混み合っています。少し待ってからもう一度試してください" };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, retryable: true, message: "Claude につながりませんでした" };
    if (e instanceof Anthropic.APIError) {
      const retryable = (e.status ?? 500) >= 500;
      return { ok: false, retryable, message: `Claude が ${e.status} を返しました：${e.message.slice(0, 200)}` };
    }
    throw e;
  }
  if (message.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude が会議名を付けるのを断りました" };
  const text = message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  let title: string | null = null;
  try {
    title = cleanTitle(JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "")).title);
  } catch {
    title = null;
  }
  if (!title) return { ok: false, retryable: true, message: "会議名を作れませんでした。もう一度試してください" };
  return { ok: true, title, model: message.model };
}

/** 試験と画面確認用：参加者と字幕の頭から決まった名前を作る */
export async function titleMock(_key: string, input: TitleInput): Promise<TitleResult> {
  const who = input.participants[0]?.name ?? input.organizer?.name;
  const theme = input.utterances[0].text.replace(/[。、！？\s].*$/, "").slice(0, 16) || "会議";
  return { ok: true, title: cleanTitle(`${who ? `${who}｜` : ""}${theme}（模擬）`)!, model: "mock" };
}

// ---- 会議について Claude に質問する（17.6）：会議中でも、終わったあとでも ----

export interface AskInput {
  /** 17.37 予定・会議に付けた資料（「AI に渡す」もの）。サーバーが置き場から読んで入れる */
  attachments?: ContentBlock[];
  title: string;
  language: string;
  /** 会議の開始時刻（ISO）と、利用者の時差（分）。字幕に時刻（13:28 など）を付けるため */
  startedAt: string | null;
  tzOffsetMin: number;
  utterances: { ms: number; speaker: string; text: string }[];
  participants: { name: string; email: string | null }[];
  organizer: { name: string; email: string | null } | null;
  notes: string | null;
  /** 要約があれば（終わった会議） */
  summary: string | null;
  question: string;
  /** 17.88 答えを利用者のメモにそのまま入れる（Markdown で書かせる） */
  memo?: boolean;
  /** この会議でのこれまでの質問と答え（古い順） */
  history: { q: string; a: string }[];
  vocabulary: string[];
}
export type AskResult = { ok: true; answer: string; model: string } | { ok: false; retryable: boolean; message: string };

/** 質問に使うモデル。会議中に待たせないよう Sonnet・effort low。環境変数 ASK_MODEL で替えられる */
export const ASK_MODEL = "claude-sonnet-5-5";
/** 読む字幕の量。超えたら新しい方を残す（会議中は「今の話」を聞くことが多い） */
const ASK_CHARS = 200_000;
export const ASK_QUESTION_MAX = 2000;

export function parseAskInput(body: unknown): AskInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const question = typeof b.question === "string" ? b.question.trim().slice(0, ASK_QUESTION_MAX) : "";
  if (!question) throw new HttpError(400, "bad_request", "質問を入れてください");
  const raw = Array.isArray(b.utterances) ? b.utterances.slice(0, MAX_UTTERANCES) : [];
  const utterances = raw
    .map((u: any) => ({ ms: Number(u?.ms), speaker: typeof u?.speaker === "string" ? u.speaker.slice(0, 60) : "", text: typeof u?.text === "string" ? u.text.trim() : "" }))
    .filter((u) => Number.isFinite(u.ms) && u.text)
    .sort((a, c) => a.ms - c.ms);
  const history = (Array.isArray(b.history) ? b.history : [])
    .map((h: any) => ({ q: typeof h?.q === "string" ? h.q.slice(0, ASK_QUESTION_MAX) : "", a: typeof h?.a === "string" ? h.a.slice(0, 8000) : "" }))
    .filter((h) => h.q && h.a)
    .slice(-10);
  const tz = Number(b.tzOffsetMin);
  return {
    title: typeof b.title === "string" ? b.title.slice(0, 200) : "",
    language: typeof b.language === "string" ? b.language.slice(0, 10) : "ja",
    startedAt: typeof b.startedAt === "string" && !Number.isNaN(Date.parse(b.startedAt)) ? b.startedAt : null,
    tzOffsetMin: Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 9 * 60,
    utterances,
    participants: (Array.isArray(b.participants) ? b.participants : []).map(person).filter((p): p is NonNullable<typeof p> => !!p).slice(0, 50),
    organizer: person(b.organizer),
    notes: typeof b.notes === "string" && b.notes.trim() ? b.notes.slice(0, 8000) : null,
    summary: typeof b.summary === "string" && b.summary.trim() ? b.summary.slice(0, 20_000) : null,
    question,
    memo: b.memo === true,
    history,
    vocabulary: [],
  };
}

/** 字幕の時刻：開始時刻があれば利用者の時計（13:28:21）、なければ経過（00:12:34） */
function askClock(input: AskInput, ms: number): string {
  if (!input.startedAt) return clock(ms);
  const d = new Date(Date.parse(input.startedAt) + ms + input.tzOffsetMin * 60_000);
  return d.toISOString().slice(11, 19);
}

export function buildAskMessages(input: AskInput): { system: string; messages: { role: "user" | "assistant"; content: string }[] } {
  const en = input.language.toLowerCase().startsWith("en");
  const system = [
    "あなたは会議の記録を手元に持つアシスタントです。利用者（字幕の「自分」）からの、この会議についての質問に答えます。会議はまだ続いていることもあります。",
    "- 答えは字幕・メモ・要約に書かれていることを根拠にする。会議で出ていないことは「会議では出ていません」と言い、推測するときは推測だと分かるように書く。",
    "- 根拠になった発言の時刻を [13:28] のように添える（字幕の時刻を時:分で）。",
    "- 字幕は音声認識の結果で、誤変換や言い間違いがある。用語集があればその表記を使い、意味の通る読み方で読む。",
    ...(input.memo
      ? [
          "- 答えは、そのまま利用者の会議メモの続きに入る。メモの本文だけを書く（前置き・結び・「以下にまとめます」などは書かない）。",
          "- Markdown で書く。見出しは「## 」、箇条書きは「- 」、やることは「- [ ] 内容（担当・期限）」、大事な語だけ「**太字**」。表・画像・HTML は使わない。",
          "- 利用者のメモにもう書いてあることは繰り返さない。あとで読んで分かるように、短い言い切りの文で書く。",
        ]
      : ["- 短く、要点から。前置きや質問の言い直しはしない。", "- 画面は Markdown を表示しないので、見出し（#）・太字（**）・表は使わない。箇条書きは行頭の「- 」だけにする。"]),
    "- 会議の内容と関係のない質問（一般的な知識、文章の下書きなど）にも答えてよいが、会議の内容を使える場面では使う。",
    `- ${en ? "英語" : "日本語"}で答える。`,
  ].join("\n");
  const head: string[] = [];
  if (input.title) head.push(`会議名：${input.title}`);
  if (input.startedAt) head.push(`開始：${askClock(input, 0).slice(0, 5)}`);
  if (input.organizer) head.push(`主催者：${input.organizer.name}${input.organizer.email ? ` <${input.organizer.email}>` : ""}`);
  if (input.participants.length) head.push(`参加者：${input.participants.map((p) => `${p.name}${p.email && p.email !== p.name ? ` <${p.email}>` : ""}`).join("、")}`);
  if (input.vocabulary.length) head.push(`用語集：${input.vocabulary.join("、")}`);
  if (input.notes) head.push(`利用者のメモ：\n${input.notes}`);
  if (input.summary) head.push(`要約：\n${input.summary}`);
  let lines = input.utterances.map((u) => `${askClock(input, u.ms)} ${u.speaker || "話者"}：${u.text}`);
  let total = lines.reduce((n, l) => n + l.length + 1, 0);
  let cut = false;
  while (total > ASK_CHARS && lines.length > 1) {
    total -= lines[0].length + 1;
    lines = lines.slice(1);
    cut = true;
  }
  const record = `${head.join("\n")}\n\n字幕${cut ? "（長いため、古い部分を省いています）" : ""}：\n${lines.length ? lines.join("\n") : "（まだありません）"}`;
  const messages: { role: "user" | "assistant"; content: string }[] = [];
  input.history.forEach((h, i) => {
    messages.push({ role: "user", content: i === 0 ? `${record}\n\n質問：${h.q}` : h.q });
    messages.push({ role: "assistant", content: h.a });
  });
  messages.push({ role: "user", content: messages.length ? `（字幕は最新のものです）\n${record}\n\n質問：${input.question}` : `${record}\n\n質問：${input.question}` });
  return { system, messages };
}

export async function askWithClaude(key: string, input: AskInput, model: string = process.env.ASK_MODEL || ASK_MODEL): Promise<AskResult> {
  const m = buildAskMessages(input);
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 120_000 });
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages.create({
      model,
      max_tokens: 8000,
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: m.system,
      messages: m.messages.map((x, i) => (i === 0 && x.role === "user" ? { ...x, content: withAttachments(x.content, input.attachments) as Anthropic.Beta.BetaContentBlockParam[] | string } : x)),
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, retryable: false, message: "Claude の API キーが正しくありません" };
    if (e instanceof Anthropic.RateLimitError) return { ok: false, retryable: true, message: "Claude が混み合っています。少し待ってからもう一度試してください" };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, retryable: true, message: "Claude につながりませんでした" };
    if (e instanceof Anthropic.APIError) {
      const retryable = (e.status ?? 500) >= 500;
      return { ok: false, retryable, message: `Claude が ${e.status} を返しました：${e.message.slice(0, 200)}` };
    }
    throw e;
  }
  if (message.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude がこの質問に答えるのを断りました" };
  const answer = message.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
  if (!answer) return { ok: false, retryable: true, message: "答えを作れませんでした。もう一度試してください" };
  return { ok: true, answer, model: message.model };
}

/** 試験と画面確認用：質問と最後の発言をそのまま返す */
export async function askMock(_key: string, input: AskInput): Promise<AskResult> {
  const last = input.utterances[input.utterances.length - 1];
  if (input.memo) return { ok: true, answer: `## まとめ（模擬）\n- ${last?.text ?? "まだありません"}\n- [ ] ${input.question}`, model: "mock" };
  return { ok: true, answer: `（模擬の答え）「${input.question}」について：最後の発言は ${last ? `[${askClock(input, last.ms).slice(0, 5)}]「${last.text}」` : "まだありません"} です。`, model: "mock" };
}

// ---- 単語登録の候補（15章）：これまでの会議から、固有名詞・専門用語の候補を Claude に挙げてもらう ----

export interface VocabMeeting {
  title: string;
  people: string[];
  notes: string | null;
  /** 字幕（話者：文）。長い会議は間引く */
  lines: string[];
}
export type VocabSuggestResult = { ok: true; terms: { term: string; reason: string }[]; model: string } | { ok: false; retryable: boolean; message: string };

const VOCAB_SUGGEST_CHARS = 160_000;
const VOCAB_SUGGEST_MAX = 60;

/** 同期で置いた会議の文書から、候補づくりに使う材料を取り出す（新しい会議から、全体で VOCAB_SUGGEST_CHARS まで） */
export function vocabMaterial(docs: unknown[]): VocabMeeting[] {
  const out: VocabMeeting[] = [];
  let used = 0;
  for (const raw of docs) {
    const d = (raw ?? {}) as Record<string, any>;
    const people: string[] = [];
    for (const p of [...(Array.isArray(d.participants) ? d.participants : []), d.organizer]) {
      if (p && typeof p.name === "string" && p.name.trim()) people.push(p.email && p.email !== p.name ? `${p.name.trim()} <${p.email}>` : p.name.trim());
    }
    const utts = (Array.isArray(d.utterances) ? d.utterances : []).filter((u: any) => typeof u?.text === "string" && u.text.trim() && !u.hiddenReason);
    for (const u of utts) if (typeof u.speakerName === "string" && u.speakerName.trim() && !people.includes(u.speakerName.trim())) people.push(u.speakerName.trim());
    let lines = utts.map((u: any) => `${u.speakerName || (u.speaker === "me" ? "自分" : "相手")}：${String(u.text).trim()}`);
    // 1 会議は 12,000 字まで（等間隔に拾う）
    const chars = lines.reduce((n: number, l: string) => n + l.length + 1, 0);
    if (chars > 12_000) {
      const step = Math.ceil(chars / 12_000);
      lines = lines.filter((_: string, i: number) => i % step === 0);
    }
    const m: VocabMeeting = { title: String(d.meeting?.title ?? "").slice(0, 200), people: people.slice(0, 30), notes: typeof d.notes === "string" && d.notes.trim() ? d.notes.slice(0, 2000) : null, lines };
    const size = m.title.length + m.people.join("、").length + (m.notes?.length ?? 0) + lines.reduce((n: number, l: string) => n + l.length + 1, 0);
    if (used + size > VOCAB_SUGGEST_CHARS && out.length) break;
    used += size;
    out.push(m);
  }
  return out;
}

export function buildVocabSuggestMessages(meetings: VocabMeeting[], existing: string[]): { system: string; user: string } {
  const system = [
    "あなたは日本語の会議の文字起こしを手伝っています。利用者のこれまでの会議の記録から、「単語登録」に入れるとよい語を選びます。単語登録した語は、音声認識のヒントと要約の表記に使われます。",
    "- 選ぶ語：社名・団体名、人名（姓、または姓名）、製品・サービス名、案件名・イベント名、地名・施設名、社内や業界の専門用語・略語で、音声認識が間違えやすいもの。",
    "- 表記は正しいものにする。字幕は音声認識の結果で誤変換がある。参加者の名前・メールアドレス・会議名・メモと照らし、同じものを指す誤変換は正しい表記にまとめる（例：字幕に「ミライ工房」「未来幸房」とあり、メールのドメインが mirai-kobo なら「ミライ工房」）。分からないものは字幕どおりにせず、選ばない。",
    "- 選ばない語：一般的な言葉（会議・見積もり・ホテルなど）、誰でも正しく認識される語、文や句、敬称（様・さん）、メールアドレスそのもの、すでに登録済みの語。",
    `- 大事なもの（何度も出る・間違えると困る）から、最大 ${VOCAB_SUGGEST_MAX} 語。1 語は 50 文字以内。`,
    "- reason には、どこに出てきたか・なぜ選んだかを短く（例：「参加者・3つの会議」「字幕で『未来幸房』と誤変換」）。",
  ].join("\n");
  const body = meetings
    .map((m, i) => [`## 会議${i + 1}：${m.title || "（名前なし）"}`, m.people.length ? `参加者：${m.people.join("、")}` : "", m.notes ? `メモ：${m.notes}` : "", m.lines.length ? `字幕：\n${m.lines.join("\n")}` : ""].filter(Boolean).join("\n"))
    .join("\n\n");
  return { system, user: `${existing.length ? `登録済みの語：${existing.join("、")}\n\n` : ""}${body}` };
}

const VOCAB_SCHEMA = {
  type: "object",
  properties: { terms: { type: "array", items: { type: "object", properties: { term: { type: "string" }, reason: { type: "string" } }, required: ["term", "reason"], additionalProperties: false } } },
  required: ["terms"],
  additionalProperties: false,
};

/** モデルの候補を整える：空・長すぎ・登録済み・重なりを除く */
export function cleanSuggestions(raw: unknown, existing: string[]): { term: string; reason: string }[] {
  const have = new Set(existing.map((t) => t.toLowerCase()));
  const out: { term: string; reason: string }[] = [];
  for (const x of Array.isArray(raw) ? raw : []) {
    const term = typeof x?.term === "string" ? x.term.replace(/[\r\n\t,、]/g, " ").trim() : "";
    if (!term || term.length > VOCAB_MAX_LEN || have.has(term.toLowerCase())) continue;
    have.add(term.toLowerCase());
    out.push({ term, reason: typeof x?.reason === "string" ? x.reason.trim().slice(0, 80) : "" });
    if (out.length >= VOCAB_SUGGEST_MAX) break;
  }
  return out;
}

export async function suggestVocabularyWithClaude(key: string, meetings: VocabMeeting[], existing: string[], model: string = process.env.VOCAB_MODEL || ASK_MODEL): Promise<VocabSuggestResult> {
  const m = buildVocabSuggestMessages(meetings, existing);
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 150_000 });
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages.create({
      model,
      max_tokens: 8000,
      output_config: { effort: "low", format: { type: "json_schema", schema: VOCAB_SCHEMA } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: m.system,
      messages: [{ role: "user", content: m.user }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, retryable: false, message: "Claude の API キーが正しくありません" };
    if (e instanceof Anthropic.RateLimitError) return { ok: false, retryable: true, message: "Claude が混み合っています。少し待ってからもう一度試してください" };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, retryable: true, message: "Claude につながりませんでした" };
    if (e instanceof Anthropic.APIError) return { ok: false, retryable: (e.status ?? 500) >= 500, message: `Claude が ${e.status} を返しました：${e.message.slice(0, 200)}` };
    throw e;
  }
  if (message.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude が候補づくりを断りました" };
  const text = message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  try {
    return { ok: true, terms: cleanSuggestions(JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "")).terms, existing), model: message.model };
  } catch {
    return { ok: false, retryable: true, message: "候補を作れませんでした。もう一度試してください" };
  }
}

/** 試験と画面確認用：参加者の名前と会議名を候補にする */
export async function suggestVocabularyMock(_key: string, meetings: VocabMeeting[], existing: string[]): Promise<VocabSuggestResult> {
  const raw = meetings.flatMap((m) => [...m.people.map((p) => ({ term: p.replace(/\s*<.*>$/, ""), reason: "参加者（模擬）" })), { term: m.title.split("｜")[0], reason: "会議名（模擬）" }]);
  return { ok: true, terms: cleanSuggestions(raw, existing), model: "mock" };
}
