// 論点整理モード（17.7）：会議中に論点を自動で整理し、会議を終えたら議事メモにする。Claude（Anthropic の API）を使う。
import { withAttachments, type ContentBlock } from "./prep.ts";
import Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "./service.ts";

export type IssueStatus = "decided" | "discussing" | "pending";
export interface Issue {
  id: string;
  title: string;
  status: IssueStatus;
  /** 何が話されたか・何が決まったか（1〜3文） */
  summary: string;
  todos: { text: string; owner: string }[];
  /** まだ決まっていないこと（なければ空） */
  open: string;
  /** 話し始めた時刻（利用者の時計の "13:28"） */
  at: string;
  /** 利用者が手で直した論点（Claude は名前と状態を変えない） */
  edited?: boolean;
}
export interface IssuesState {
  purpose: string;
  /** いま話している論点の id（なければ ""） */
  current: string;
  issues: Issue[];
}
export interface Minutes {
  purpose: string;
  decisions: { text: string; at: string }[];
  todos: { text: string; owner: string; due: string; done?: boolean; touched?: boolean }[];
  topics: { title: string; status: IssueStatus; body: string }[];
  pending: string[];
  next: string;
}

export interface IssuesInput {
  /** 17.37 予定・会議に付けた資料（「AI に渡す」もの） */
  attachments?: ContentBlock[];
  title: string;
  language: string;
  startedAt: string | null;
  tzOffsetMin: number;
  utterances: { ms: number; speaker: string; text: string }[];
  participants: { name: string; email: string | null }[];
  notes: string | null;
  previous: IssuesState | null;
  vocabulary: string[];
}

export const ISSUES_MODEL = "claude-sonnet-5-5";
export const MINUTES_MODEL = "claude-opus-5-5";
const MAX_UTTERANCES = 20_000;
/** 渡す字幕の量。超えたら古い方を省く（論点の一覧に前の経緯が残っている） */
const ISSUES_CHARS = 150_000;
/** 字幕を何行ずつの塊にするか。終わった塊は変わらないので、プロンプトのキャッシュが効く */
const CHUNK_LINES = 40;

const STATUSES: IssueStatus[] = ["decided", "discussing", "pending"];
const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

const person = (x: any) => {
  const name = str(x?.name, 80);
  const email = str(x?.email, 120) || null;
  return name || email ? { name: name || email!, email } : null;
};

/** 論点の一覧を整える（前回の一覧・モデルの答えの両方に使う） */
export function cleanIssues(raw: unknown): IssuesState {
  const r = (raw ?? {}) as Record<string, any>;
  const seen = new Set<string>();
  const issues: Issue[] = [];
  for (const x of Array.isArray(r.issues) ? r.issues.slice(0, 40) : []) {
    let id = str(x?.id, 40) || `i${issues.length + 1}`;
    while (seen.has(id)) id = `${id}x`;
    const title = str(x?.title, 60);
    if (!title) continue;
    seen.add(id);
    issues.push({
      id,
      title,
      status: STATUSES.includes(x?.status) ? x.status : "discussing",
      summary: str(x?.summary, 400),
      todos: (Array.isArray(x?.todos) ? x.todos : []).map((t: any) => ({ text: str(t?.text, 200), owner: str(t?.owner, 40) })).filter((t: { text: string }) => t.text).slice(0, 10),
      open: str(x?.open, 200),
      at: /^\d{1,2}:\d{2}$/.test(str(x?.at, 5)) ? str(x?.at, 5) : "",
      ...(x?.edited === true ? { edited: true } : {}),
    });
  }
  const current = str(r.current, 40);
  return { purpose: str(r.purpose, 200), current: issues.some((i) => i.id === current) ? current : "", issues };
}

export function parseIssuesInput(body: unknown): IssuesInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const raw = Array.isArray(b.utterances) ? b.utterances.slice(0, MAX_UTTERANCES) : [];
  const utterances = raw
    .map((u: any) => ({ ms: Number(u?.ms), speaker: str(u?.speaker, 60), text: typeof u?.text === "string" ? u.text.trim() : "" }))
    .filter((u) => Number.isFinite(u.ms) && u.text)
    .sort((a, c) => a.ms - c.ms);
  if (!utterances.length) throw new HttpError(400, "too_short", "字幕がまだないため、論点を整理できません");
  const tz = Number(b.tzOffsetMin);
  return {
    title: str(b.title, 200),
    language: str(b.language, 10) || "ja",
    startedAt: typeof b.startedAt === "string" && !Number.isNaN(Date.parse(b.startedAt)) ? b.startedAt : null,
    tzOffsetMin: Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 9 * 60,
    utterances,
    participants: (Array.isArray(b.participants) ? b.participants : []).map(person).filter((p): p is NonNullable<typeof p> => !!p).slice(0, 50),
    notes: typeof b.notes === "string" && b.notes.trim() ? b.notes.slice(0, 8000) : null,
    previous: b.previous ? cleanIssues(b.previous) : null,
    vocabulary: [],
  };
}

function clockOf(input: IssuesInput, ms: number): string {
  if (!input.startedAt) {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  return new Date(Date.parse(input.startedAt) + ms + input.tzOffsetMin * 60_000).toISOString().slice(11, 19);
}

function headOf(input: IssuesInput): string {
  const head: string[] = [];
  if (input.title) head.push(`会議名：${input.title}`);
  if (input.startedAt) head.push(`開始：${clockOf(input, 0).slice(0, 5)}`);
  if (input.participants.length) head.push(`参加者：${input.participants.map((p) => `${p.name}${p.email && p.email !== p.name ? ` <${p.email}>` : ""}`).join("、")}`);
  if (input.vocabulary.length) head.push(`用語集（この表記を使う）：${input.vocabulary.join("、")}`);
  return head.join("\n");
}

/** 字幕を塊に分ける。古い方を省くときも塊の切れ目で省く */
function transcriptChunks(input: IssuesInput): { chunks: string[]; cut: boolean } {
  let lines = input.utterances.map((u) => `${clockOf(input, u.ms)} ${u.speaker || "話者"}：${u.text}`);
  let total = lines.reduce((n, l) => n + l.length + 1, 0);
  let cut = false;
  while (total > ISSUES_CHARS && lines.length > CHUNK_LINES) {
    total -= lines.slice(0, CHUNK_LINES).reduce((n, l) => n + l.length + 1, 0);
    lines = lines.slice(CHUNK_LINES);
    cut = true;
  }
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += CHUNK_LINES) chunks.push(lines.slice(i, i + CHUNK_LINES).join("\n"));
  return { chunks, cut };
}

const ISSUES_SYSTEM = [
  "あなたは会議の書記です。会議の最中に、字幕（音声認識の結果）から論点を整理し続けます。利用者（字幕の「自分」）は会議に参加しながら、この一覧を横目で見ます。",
  "- 論点：会議で話し合われている事柄の単位（例：「設営の人数」「延長料金の扱い」）。名前は短く具体的に（20字以内）。雑談・あいさつ・段取りの確認は論点にしない。",
  "- status：decided＝結論が出た／discussing＝話し合っている・結論が出ていない／pending＝あとで決める・次回に持ち越し、とはっきり言われた。",
  "- summary：何が話され、何が決まったかを1〜3文で。決まったことは言い切る。数字・日付・担当は字幕どおりに残す。",
  "- todos：誰かがやると言ったこと（owner は「自分」か相手の名前。分からなければ空）。open：まだ決まっていないこと（なければ空）。at：その論点を話し始めた時刻（HH:MM）。",
  "- current：いま話している論点の id（直近の字幕から判断。論点でない話なら空）。purpose：この会議の目的を1文で（分からなければ空）。",
  "- 前回の論点の一覧が渡されたら、それを土台に更新する。同じ論点は同じ id のまま、新しい論点だけ新しい id（i1, i2… の続き）を付ける。話の順に並べる。edited: true の論点は、利用者が手で直したので title と status を変えない（summary 等は足してよい）。",
  "- 字幕は誤変換や言い間違いがある。用語集の表記を使い、意味の通る読み方で読む。字幕にないことは書かない。",
  "- 日本語で、敬語は使わず簡潔に（メモの文体）。",
].join("\n");

const ISSUE_ITEM = {
  type: "object",
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    status: { type: "string", enum: STATUSES },
    summary: { type: "string" },
    todos: { type: "array", items: { type: "object", properties: { text: { type: "string" }, owner: { type: "string" } }, required: ["text", "owner"], additionalProperties: false } },
    open: { type: "string" },
    at: { type: "string" },
    edited: { type: "boolean" },
  },
  required: ["id", "title", "status", "summary", "todos", "open", "at"],
  additionalProperties: false,
};
const ISSUES_SCHEMA = {
  type: "object",
  properties: { purpose: { type: "string" }, current: { type: "string" }, issues: { type: "array", items: ISSUE_ITEM } },
  required: ["purpose", "current", "issues"],
  additionalProperties: false,
};

type Block = { type: "text"; text: string; cache_control?: { type: "ephemeral" } };

/** 送る中身：字幕の塊（終わった塊の最後にキャッシュの印）と、前回の一覧・メモ・指示 */
export function buildIssuesRequest(input: IssuesInput): { system: string; content: Block[] } {
  const { chunks, cut } = transcriptChunks(input);
  const content: Block[] = [{ type: "text", text: `${headOf(input)}\n\n字幕${cut ? "（長いため、古い部分を省いています。前回の論点の一覧に経緯が残っています）" : ""}：` }];
  chunks.forEach((c) => content.push({ type: "text", text: c }));
  // 最後の塊はまだ伸びるので、その手前（終わった塊）にキャッシュの印を付ける
  const lastFull = chunks.length >= 2 ? chunks.length - 1 : 0;
  if (lastFull > 0) content[lastFull].cache_control = { type: "ephemeral" };
  const tail: string[] = [];
  if (input.notes) tail.push(`利用者のメモ：\n${input.notes}`);
  tail.push(input.previous && input.previous.issues.length ? `前回の論点の一覧：\n${JSON.stringify(input.previous)}` : "前回の論点の一覧：なし（初めての整理）");
  tail.push("この字幕までで、論点の一覧を更新してください。");
  content.push({ type: "text", text: tail.join("\n\n") });
  return { system: ISSUES_SYSTEM, content };
}

export type IssuesResult = { ok: true; state: IssuesState; model: string } | { ok: false; retryable: boolean; message: string };
export type MinutesResult = { ok: true; minutes: Minutes; text: string; model: string } | { ok: false; retryable: boolean; message: string };

function apiError(e: unknown): { ok: false; retryable: boolean; message: string } {
  if (e instanceof Anthropic.AuthenticationError) return { ok: false, retryable: false, message: "Claude の API キーが正しくありません" };
  if (e instanceof Anthropic.RateLimitError) return { ok: false, retryable: true, message: "Claude が混み合っています。少し待ってからもう一度試します" };
  if (e instanceof Anthropic.APIConnectionError) return { ok: false, retryable: true, message: "Claude につながりませんでした" };
  if (e instanceof Anthropic.APIError) return { ok: false, retryable: (e.status ?? 500) >= 500, message: `Claude が ${e.status} を返しました：${e.message.slice(0, 200)}` };
  throw e;
}

const parseJson = (text: string) => JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, ""));

export async function issuesWithClaude(key: string, input: IssuesInput, model: string = process.env.ISSUES_MODEL || ISSUES_MODEL): Promise<IssuesResult> {
  const r = buildIssuesRequest(input);
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 120_000 });
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages
      .stream({
        model,
        max_tokens: 16000,
        output_config: { effort: "low", format: { type: "json_schema", schema: ISSUES_SCHEMA } },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: r.system,
        messages: [{ role: "user", content: withAttachments(r.content, input.attachments) as Anthropic.Beta.BetaContentBlockParam[] | string }],
      })
      .finalMessage();
  } catch (e) {
    return apiError(e);
  }
  if (message.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude が論点の整理を断りました" };
  try {
    const state = cleanIssues(parseJson(message.content.map((b) => (b.type === "text" ? b.text : "")).join("")));
    // 手で直した論点の名前と状態は、前回のものを守る
    for (const p of input.previous?.issues ?? []) {
      if (!p.edited) continue;
      const i = state.issues.find((x) => x.id === p.id);
      if (i) Object.assign(i, { title: p.title, status: p.status, edited: true });
      else state.issues.push(p);
    }
    return { ok: true, state, model: message.model };
  } catch {
    return { ok: false, retryable: true, message: "論点の形が正しくありませんでした。次の更新でもう一度試します" };
  }
}

// ---- 議事メモ（会議を終えたとき） ----

const MINUTES_SYSTEM = [
  "あなたは会議の書記です。会議の字幕全体と、会議中に整理した論点の一覧から、社内外に共有できる議事メモを作ります。",
  "- purpose：会議の目的を1文で。",
  "- decisions：決定事項。言い切りで、根拠の時刻 at（HH:MM）を付ける。",
  "- todos：宿題。text・owner（「自分」か相手の名前、分からなければ空）・due（言われた期限。なければ空）。",
  "- topics：論点ごとの議論。title・status（decided/discussing/pending。終わった会議なので、結論が出なかったものは discussing）・body（経緯と結論を2〜4文）。会議中の論点の一覧を土台にし、字幕全体を読んで直す。edited: true の論点の名前と状態は変えない。",
  "- pending：保留・次回に持ち越すこと。next：次回の予定（言われていれば。なければ空）。",
  "- 字幕は誤変換がある。用語集の表記を使う。字幕にないことは書かない。日本語、常体で簡潔に。",
].join("\n");

const MINUTES_SCHEMA = {
  type: "object",
  properties: {
    purpose: { type: "string" },
    decisions: { type: "array", items: { type: "object", properties: { text: { type: "string" }, at: { type: "string" } }, required: ["text", "at"], additionalProperties: false } },
    todos: { type: "array", items: { type: "object", properties: { text: { type: "string" }, owner: { type: "string" }, due: { type: "string" } }, required: ["text", "owner", "due"], additionalProperties: false } },
    topics: { type: "array", items: { type: "object", properties: { title: { type: "string" }, status: { type: "string", enum: STATUSES }, body: { type: "string" } }, required: ["title", "status", "body"], additionalProperties: false } },
    pending: { type: "array", items: { type: "string" } },
    next: { type: "string" },
  },
  required: ["purpose", "decisions", "todos", "topics", "pending", "next"],
  additionalProperties: false,
};

export function cleanMinutes(raw: unknown): Minutes {
  const r = (raw ?? {}) as Record<string, any>;
  const arr = (v: unknown) => (Array.isArray(v) ? v : []);
  return {
    purpose: str(r.purpose, 300),
    decisions: arr(r.decisions).map((d: any) => ({ text: str(d?.text, 400), at: /^\d{1,2}:\d{2}$/.test(str(d?.at, 5)) ? str(d?.at, 5) : "" })).filter((d) => d.text).slice(0, 40),
    todos: arr(r.todos).map((t: any) => ({ text: str(t?.text, 300), owner: str(t?.owner, 40), due: str(t?.due, 40) })).filter((t) => t.text).slice(0, 40),
    topics: arr(r.topics).map((t: any) => ({ title: str(t?.title, 60), status: STATUSES.includes(t?.status) ? t.status : "discussing", body: str(t?.body, 1200) })).filter((t) => t.title).slice(0, 40),
    pending: arr(r.pending).map((p: unknown) => str(p, 300)).filter(Boolean).slice(0, 20),
    next: str(r.next, 300),
  };
}

const STATUS_JA: Record<IssueStatus, string> = { decided: "決定", discussing: "結論なし", pending: "保留" };

/** コピー・書き出し用の文（Markdown） */
export function minutesText(m: Minutes, title: string, when: string): string {
  return minutesTextUnder(`# ${title || "議事メモ"}${when ? `\n${when}` : ""}`, m);
}

/** 頭の行（題名・日時）はそのままで、中身から文を作り直す。app/ui/src/digest.ts の minutesMarkdown と同じ形 */
export function minutesTextUnder(head: string, m: Minutes): string {
  const out: string[] = [head.split(/\n+(?=## )/)[0]];
  if (m.purpose) out.push(`\n## 目的\n${m.purpose}`);
  if (m.decisions.length) out.push(`\n## 決定事項\n${m.decisions.map((d, i) => `${i + 1}. ${d.text}${d.at ? `（${d.at}）` : ""}`).join("\n")}`);
  if (m.todos.length) out.push(`\n## 宿題\n${m.todos.map((t) => `- [${t.done ? "x" : " "}] ${t.text}${t.owner ? `（${t.owner}${t.due ? `・${t.due}` : ""}）` : t.due ? `（${t.due}）` : ""}`).join("\n")}`);
  if (m.topics.length) out.push(`\n## 論点ごとの議論\n${m.topics.map((t, i) => `### ${i + 1}. ${t.title}【${STATUS_JA[t.status]}】\n${t.body}`).join("\n\n")}`);
  if (m.pending.length) out.push(`\n## 保留・次回\n${m.pending.map((p) => `- ${p}`).join("\n")}`);
  if (m.next) out.push(`\n## 次回\n${m.next}`);
  return out.join("\n");
}

export async function minutesWithClaude(key: string, input: IssuesInput, model: string = process.env.MINUTES_MODEL || MINUTES_MODEL): Promise<MinutesResult> {
  const r = buildIssuesRequest(input);
  // 最後の指示だけ議事メモ向けに替える
  r.content[r.content.length - 1] = {
    type: "text",
    text: [input.notes ? `利用者のメモ：\n${input.notes}` : "", input.previous ? `会議中に整理した論点の一覧：\n${JSON.stringify(input.previous)}` : "会議中の論点の一覧：なし", "会議は終わりました。議事メモを作ってください。"].filter(Boolean).join("\n\n"),
  };
  const client = new Anthropic({ apiKey: key, maxRetries: 1 });
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages
      .stream({
        model,
        max_tokens: 16000,
        thinking: { type: "adaptive" },
        output_config: { effort: "medium", format: { type: "json_schema", schema: MINUTES_SCHEMA } },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: MINUTES_SYSTEM,
        messages: [{ role: "user", content: withAttachments(r.content, input.attachments) as Anthropic.Beta.BetaContentBlockParam[] | string }],
      })
      .finalMessage();
  } catch (e) {
    return apiError(e);
  }
  if (message.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude が議事メモの作成を断りました" };
  if (message.stop_reason === "max_tokens") return { ok: false, retryable: true, message: "議事メモが長くなりすぎて途中で切れました。もう一度試してください" };
  try {
    const minutes = cleanMinutes(parseJson(message.content.map((b) => (b.type === "text" ? b.text : "")).join("")));
    const when = input.startedAt ? `${new Date(Date.parse(input.startedAt) + input.tzOffsetMin * 60_000).toISOString().slice(0, 16).replace("T", " ")}〜` : "";
    return { ok: true, minutes, text: minutesText(minutes, input.title, when), model: message.model };
  } catch {
    return { ok: false, retryable: true, message: "議事メモの形が正しくありませんでした。もう一度試してください" };
  }
}

// ---- 試験と画面確認用 ----

export async function issuesMock(_key: string, input: IssuesInput): Promise<IssuesResult> {
  const prev = input.previous?.issues ?? [];
  const last = input.utterances[input.utterances.length - 1];
  const n = prev.length + 1;
  const issue: Issue = { id: `i${n}`, title: `${last.text.replace(/[。、！？\s].*$/, "").slice(0, 12) || "論点"}（模擬）`, status: n % 2 ? "discussing" : "decided", summary: last.text.slice(0, 80), todos: [], open: "", at: clockOf(input, last.ms).slice(0, 5) };
  return { ok: true, state: { purpose: "（模擬）会議の目的", current: issue.id, issues: [...prev, issue] }, model: "mock" };
}

export async function minutesMock(_key: string, input: IssuesInput): Promise<MinutesResult> {
  const issues = input.previous?.issues ?? [];
  const minutes: Minutes = {
    purpose: input.previous?.purpose || "（模擬）会議の目的",
    decisions: issues.filter((i) => i.status === "decided").map((i) => ({ text: i.summary || i.title, at: i.at })),
    todos: issues.flatMap((i) => i.todos.map((t) => ({ ...t, due: "" }))),
    topics: issues.map((i) => ({ title: i.title, status: i.status, body: i.summary })),
    pending: issues.filter((i) => i.status === "pending").map((i) => i.title),
    next: "",
  };
  return { ok: true, minutes, text: minutesText(minutes, input.title, ""), model: "mock" };
}
