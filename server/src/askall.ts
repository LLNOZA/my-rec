// すべての会議について Claude に質問する（17.12）。
// 1) 会議の目録（日時・会議名・参加者・要約の頭）から、質問に関係する会議を Claude に選ばせる
// 2) 選んだ会議の要約・メモ・字幕と目録を読ませて答えさせる。根拠は [#番号 13:28] の形で返し、画面がその会議・時刻へのリンクにする
// 目録は 2 回とも同じ文なので、プロンプトのキャッシュで 2 回目と続けての質問を安くする。
import Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "./service.ts";
import type { SqlDb } from "./sql.ts";

export const ASK_ALL_MODEL = "claude-sonnet-5-5";
const QUESTION_MAX = 2000;
/** 目録に入れる会議の数（新しい順） */
const INDEX_MAX = 400;
/** 詳しく読む会議の数 */
const PICK_MAX = 8;
/** 詳しく読む会議の文字数（全体） */
const DETAIL_CHARS = 360_000;

export interface AskAllInput {
  question: string;
  history: { q: string; a: string }[];
  tzOffsetMin: number;
}
export interface IndexEntry {
  id: string;
  title: string;
  startedAt: string;
  endedAt: string | null;
  people: string[];
  /** 要約の頭（なければ字幕の頭） */
  gist: string;
  utterances: number;
}
export interface DetailDoc {
  n: number;
  entry: IndexEntry;
  summary: string | null;
  minutes: string | null;
  notes: string | null;
  lines: { ms: number; speaker: string; text: string }[];
}
export interface AskAllSource {
  n: number;
  meetingId: string;
  title: string;
  startedAt: string;
}
export type AskAllResult = { ok: true; answer: string; sources: AskAllSource[]; model: string } | { ok: false; retryable: boolean; message: string };

export function parseAskAllInput(body: unknown): AskAllInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const question = typeof b.question === "string" ? b.question.trim().slice(0, QUESTION_MAX) : "";
  if (!question) throw new HttpError(400, "bad_request", "質問を入れてください");
  const history = (Array.isArray(b.history) ? b.history : [])
    .map((h: any) => ({ q: typeof h?.q === "string" ? h.q.slice(0, QUESTION_MAX) : "", a: typeof h?.a === "string" ? h.a.slice(0, 8000) : "" }))
    .filter((h) => h.q && h.a)
    .slice(-6);
  const tz = Number(b.tzOffsetMin);
  return { question, history, tzOffsetMin: Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 9 * 60 };
}

const parseJson = (s: unknown): any => {
  if (typeof s !== "string") return null;
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
};
const oneLine = (s: string) => s.replace(/^#+\s*/gm, "").replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => {
  const c = [...s];
  return c.length > n ? `${c.slice(0, n).join("")}…` : s;
};
function names(participants: unknown, organizer: unknown): string[] {
  const out: string[] = [];
  for (const p of [...(Array.isArray(participants) ? participants : []), organizer]) {
    const n = typeof p?.name === "string" && p.name.trim() ? p.name.trim() : typeof p?.email === "string" ? p.email.trim() : "";
    if (n && !out.includes(n)) out.push(n);
  }
  return out.slice(0, 8);
}

/** 会議の目録（新しい順）。重い字幕は読まず、JSON の中から要る所だけ取る */
export function loadIndex(db: SqlDb, uid: string): IndexEntry[] {
  const firstUtts = Array.from({ length: 8 }, (_, i) => `json_extract(data, '$.utterances[${i}].text')`).join(" || ' ' || ");
  const rows = db
    .prepare(
      `SELECT id, json_extract(data, '$.meeting.title') AS title, json_extract(data, '$.meeting.startedAt') AS startedAt, json_extract(data, '$.meeting.endedAt') AS endedAt,
        json_extract(data, '$.participants') AS participants, json_extract(data, '$.organizer') AS organizer,
        json_extract(data, '$.summaryData.overview') AS overview, substr(json_extract(data, '$.summary'), 1, 800) AS summary, substr(json_extract(data, '$.minutes.text'), 1, 800) AS minutes,
        substr(json_extract(data, '$.notes'), 1, 300) AS notes, json_array_length(data, '$.utterances') AS n, substr(COALESCE(${firstUtts}, ''), 1, 300) AS head
       FROM sync_docs WHERE user_id = ? AND deleted = 0 AND data IS NOT NULL
       ORDER BY json_extract(data, '$.meeting.startedAt') DESC LIMIT ${INDEX_MAX}`,
    )
    .all(uid) as any[];
  return rows
    .filter((r) => typeof r.startedAt === "string")
    .map((r) => {
      const gist = [r.overview, r.summary, r.minutes].find((x) => typeof x === "string" && x.trim());
      const notes = typeof r.notes === "string" && r.notes.trim() ? `メモ：${oneLine(r.notes)}` : "";
      const body = gist ? oneLine(gist) : typeof r.head === "string" && r.head.trim() ? `（字幕の頭）${oneLine(r.head)}` : "";
      return {
        id: String(r.id),
        title: String(r.title ?? "（名前なし）"),
        startedAt: r.startedAt,
        endedAt: typeof r.endedAt === "string" ? r.endedAt : null,
        people: names(parseJson(r.participants), parseJson(r.organizer)),
        gist: clip([body, notes].filter(Boolean).join(" ／ "), 260),
        utterances: Number(r.n) || 0,
      };
    });
}

/** 利用者の時計の日時（2026-11-30 19:00） */
function local(iso: string, tz: number, withDate = true): string {
  const d = new Date(Date.parse(iso) + tz * 60_000).toISOString();
  return withDate ? `${d.slice(0, 10)} ${d.slice(11, 16)}` : d.slice(11, 16);
}

export function indexText(index: IndexEntry[], tz: number): string {
  return index
    .map((e) => {
      const mins = e.endedAt ? Math.round((Date.parse(e.endedAt) - Date.parse(e.startedAt)) / 60000) : null;
      return `id=${e.id} | ${local(e.startedAt, tz)}${mins != null ? `（${mins}分）` : ""} | ${e.title}${e.people.length ? ` | 参加者：${e.people.join("、")}` : ""}${e.gist ? ` | ${e.gist}` : ""}`;
    })
    .join("\n");
}

/** 選んだ会議の中身を読む */
export function loadDetails(db: SqlDb, uid: string, picked: IndexEntry[]): DetailDoc[] {
  const out: DetailDoc[] = [];
  picked.forEach((entry, i) => {
    const r = db.prepare("SELECT data FROM sync_docs WHERE id = ? AND user_id = ? AND deleted = 0").get(entry.id, uid) as { data: string | null } | undefined;
    const d = parseJson(r?.data);
    if (!d) return;
    const lines = (Array.isArray(d.utterances) ? d.utterances : [])
      .filter((u: any) => !u?.hiddenReason && typeof u?.text === "string" && u.text.trim())
      .sort((a: any, b: any) => a.startMs - b.startMs)
      .map((u: any) => ({ ms: Number(u.startMs) || 0, speaker: String(u.speakerName || (u.speaker === "mic" ? "自分" : u.speaker === "browser" ? "相手" : u.speaker || "話者")), text: String(u.text).trim() }));
    const sd = d.summaryData;
    const summary =
      sd && typeof sd === "object"
        ? [sd.overview, ...(["decisions", "issues", "todos"] as const).flatMap((k) => (Array.isArray(sd[k]) ? sd[k].map((x: any) => `- ${x.text}${x.owner ? `（${x.owner}）` : ""}`) : []))].filter(Boolean).join("\n")
        : typeof d.summary === "string" && d.summary.trim()
          ? d.summary
          : null;
    out.push({
      n: i + 1,
      entry,
      summary,
      minutes: typeof d.minutes?.text === "string" && d.minutes.text.trim() ? d.minutes.text : null,
      notes: typeof d.notes === "string" && d.notes.trim() ? d.notes : null,
      lines,
    });
  });
  return out;
}

/** 字幕を n 文字に収める：頭の 4 割はそのまま、残りは全体から等間隔に拾う */
function fitLines(lines: string[], n: number): string[] {
  const total = lines.reduce((k, l) => k + l.length + 1, 0);
  if (total <= n) return lines;
  const out: string[] = [];
  let used = 0;
  let i = 0;
  for (; i < lines.length && used + lines[i].length < n * 0.4; i++) {
    out.push(lines[i]);
    used += lines[i].length + 1;
  }
  const rest = lines.slice(i);
  const restChars = rest.reduce((k, l) => k + l.length + 1, 0);
  const step = Math.max(1, Math.ceil(restChars / Math.max(1, n - used)));
  out.push("（長いため、ここから先は間引いています）");
  for (let j = 0; j < rest.length && used < n; j += step) {
    out.push(rest[j]);
    used += rest[j].length + 1;
  }
  return out;
}

export function detailText(docs: DetailDoc[], tz: number): string {
  const per = Math.floor(DETAIL_CHARS / Math.max(1, docs.length));
  return docs
    .map((d) => {
      const e = d.entry;
      const t0 = Date.parse(e.startedAt);
      const lines = d.lines.map((u) => `[${local(new Date(t0 + u.ms).toISOString(), tz, false)}] ${u.speaker}：${u.text}`);
      const head = [
        `## #${d.n} ${e.title}`,
        `日時：${local(e.startedAt, tz)}${e.endedAt ? `〜${local(e.endedAt, tz, false)}` : ""}`,
        e.people.length ? `参加者：${e.people.join("、")}` : "",
        d.minutes ? `議事メモ：\n${clip(d.minutes, 6000)}` : d.summary ? `要約：\n${clip(d.summary, 4000)}` : "",
        d.notes ? `利用者のメモ：\n${clip(d.notes, 3000)}` : "",
      ].filter(Boolean);
      const used = head.join("\n").length;
      return `${head.join("\n")}\n字幕：\n${lines.length ? fitLines(lines, Math.max(4000, per - used)).join("\n") : "（なし）"}`;
    })
    .join("\n\n");
}

const PICK_SCHEMA = {
  type: "object",
  properties: { ids: { type: "array", items: { type: "string" } } },
  required: ["ids"],
  additionalProperties: false,
};

function systemText(today: string): string {
  return [
    "あなたは利用者（myrec の利用者本人。字幕の「自分」）の会議の記録係です。利用者が残したすべての会議の記録をもとに、質問に答えます。",
    `今日は ${today}（利用者の時計）。「先週」「先月」などはこの日を基準に読む。`,
    "会議の目録（新しい順）の各行：id | 日時（長さ）| 会議名 | 参加者 | 要約の頭（なければ字幕の頭）とメモ。",
    "字幕は音声認識の結果で、誤変換や言い間違いがある。意味の通る読み方で読む。",
  ].join("\n");
}

export function buildPickMessages(input: AskAllInput, index: IndexEntry[], today: string) {
  const hist = input.history.map((h) => `前の質問：${h.q}\n前の答え：${clip(h.a, 1500)}`).join("\n\n");
  return {
    system: systemText(today),
    content: [
      { type: "text" as const, text: `会議の目録：\n${indexText(index, input.tzOffsetMin)}`, cache_control: { type: "ephemeral" as const } },
      {
        type: "text" as const,
        text: [
          hist ? `これまでのやりとり：\n${hist}` : "",
          `質問：${input.question}`,
          "",
          `この質問に答えるために中身（字幕・議事メモ）を詳しく読むべき会議を、関係が深い順に ${PICK_MAX} 件まで選び、id を返す。`,
          "- 相手の会社名・人名・話題・期間から選ぶ。会議名や要約に出ていなくても、参加者や時期から関係しそうなら選んでよい。",
          "- 目録だけで答えられる質問（回数・日付の一覧など）や、関係する会議がなければ、空でよい。",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ],
  };
}

export function buildAnswerMessages(input: AskAllInput, index: IndexEntry[], docs: DetailDoc[], today: string) {
  const messages: { role: "user" | "assistant"; content: any }[] = [];
  const indexBlock = { type: "text" as const, text: `会議の目録：\n${indexText(index, input.tzOffsetMin)}`, cache_control: { type: "ephemeral" as const } };
  const rules = [
    "答え方：",
    "- 会議の記録に書かれていることだけを根拠にする。記録にないことは「記録にはありません」と言う。推測するときは推測だと分かるように書く。",
    "- 根拠には必ず出どころを [#番号 13:28] の形で添える（番号は下の「詳しく読んだ会議」の #、時刻はその字幕の時:分）。時刻のない根拠（要約・メモ・目録）は [#番号] だけ。目録にしかない会議は会議名と日付で書く。",
    "- 会議をまたぐ答えは、日付の古い順か、相手ごとにまとめる。",
    "- 短く、要点から。前置きや質問の言い直しはしない。",
    "- 画面は Markdown を表示しないので、見出し（#）・太字（**）・表は使わない。箇条書きは行頭の「- 」だけにする。",
    "- 日本語で答える。",
  ].join("\n");
  const detail = docs.length ? `詳しく読んだ会議：\n\n${detailText(docs, input.tzOffsetMin)}` : "詳しく読んだ会議：なし（目録だけで答える）";
  input.history.forEach((h, i) => {
    messages.push({ role: "user", content: i === 0 ? [indexBlock, { type: "text", text: h.q }] : h.q });
    messages.push({ role: "assistant", content: h.a });
  });
  const last = `${rules}\n\n${detail}\n\n質問：${input.question}`;
  messages.push({ role: "user", content: messages.length ? last : [indexBlock, { type: "text", text: last }] });
  return { system: systemText(today), messages };
}

function apiError(e: unknown): AskAllResult | null {
  if (e instanceof Anthropic.AuthenticationError) return { ok: false, retryable: false, message: "Claude の API キーが正しくありません" };
  if (e instanceof Anthropic.RateLimitError) return { ok: false, retryable: true, message: "Claude が混み合っています。少し待ってからもう一度試してください" };
  if (e instanceof Anthropic.APIConnectionError) return { ok: false, retryable: true, message: "Claude につながりませんでした" };
  if (e instanceof Anthropic.APIError) return { ok: false, retryable: (e.status ?? 500) >= 500, message: `Claude が ${e.status} を返しました：${e.message.slice(0, 200)}` };
  return null;
}

export type AskAllFn = (key: string, input: AskAllInput, index: IndexEntry[], load: (picked: IndexEntry[]) => DetailDoc[], today: string) => Promise<AskAllResult>;

export const askAllWithClaude: AskAllFn = async (key, input, index, load, today) => {
  const model = process.env.ASK_ALL_MODEL || ASK_ALL_MODEL;
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 180_000 });
  try {
    // 1) 会議を選ぶ
    let picked: IndexEntry[] = [];
    if (index.length) {
      const p = buildPickMessages(input, index, today);
      const m = await client.beta.messages.create({
        model,
        max_tokens: 2000,
        output_config: { effort: "low", format: { type: "json_schema", schema: PICK_SCHEMA } },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: p.system,
        messages: [{ role: "user", content: p.content }],
      });
      const t = m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      const ids: string[] = (parseJson(t.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, ""))?.ids ?? []).filter((x: unknown) => typeof x === "string");
      const byId = new Map(index.map((e) => [e.id, e]));
      picked = [...new Set(ids)].map((id) => byId.get(id)).filter((e): e is IndexEntry => !!e).slice(0, PICK_MAX);
    }
    // 2) 答える
    const docs = load(picked);
    const a = buildAnswerMessages(input, index, docs, today);
    const m = await client.beta.messages.create({
      model,
      max_tokens: 8000,
      output_config: { effort: "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: a.system,
      messages: a.messages,
    });
    if (m.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude がこの質問に答えるのを断りました" };
    const answer = m.content.map((b) => (b.type === "text" ? b.text : "")).join("").trim();
    if (!answer) return { ok: false, retryable: true, message: "答えを作れませんでした。もう一度試してください" };
    return { ok: true, answer, sources: docs.map((d) => ({ n: d.n, meetingId: d.entry.id, title: d.entry.title, startedAt: d.entry.startedAt })), model: m.model };
  } catch (e) {
    const r = apiError(e);
    if (r) return r;
    throw e;
  }
};

/** 試験と画面確認用：質問の言葉を会議名・要約に含む会議を選び、最初の発言を根拠に返す */
export const askAllMock: AskAllFn = async (_key, input, index, load) => {
  const words = input.question.split(/[\s、。？?！!はをがのにとで]+/).filter((w) => w.length >= 2);
  const hits = index.filter((e) => words.some((w) => `${e.title} ${e.gist} ${e.people.join(" ")}`.includes(w))).slice(0, 3);
  const docs = load(hits.length ? hits : index.slice(0, 2));
  const lines = docs.map((d) => {
    const u = d.lines[0];
    const at = u ? new Date(Date.parse(d.entry.startedAt) + u.ms + input.tzOffsetMin * 60_000).toISOString().slice(11, 16) : null;
    return `- ${d.entry.title}${u ? `：「${clip(u.text, 40)}」[#${d.n} ${at}]` : ` [#${d.n}]`}`;
  });
  return {
    ok: true,
    answer: `（模擬の答え）「${input.question}」について、${index.length}件の会議から${docs.length}件を読みました。\n${lines.join("\n")}`,
    sources: docs.map((d) => ({ n: d.n, meetingId: d.entry.id, title: d.entry.title, startedAt: d.entry.startedAt })),
    model: "mock",
  };
};
