// 17.50 カンペモード・ブレストモード：会議中に、事前の資料と直近の字幕から、短いコメントをすばやく出す。Claude を使う。
// - カンペ（cue）：お客さまとの打ち合わせ・サポート。答え方・確認すること・注意・提案を、利用者だけに見せる。
// - ブレスト（brainstorm）：社内の話し合い。アイデア・まだ出ていない視点・深める問い・整理を出す。
// 速さのため、渡す字幕は直近だけ。事前の資料（前提と議題・資料・カンペ帳）は毎回同じなので、プロンプトのキャッシュが効くように先頭に置く。
import Anthropic from "@anthropic-ai/sdk";
import { withAttachments, type ContentBlock } from "./prep.ts";
import { HttpError } from "./service.ts";

export type AssistMode = "cue" | "brainstorm";
export const ASSIST_MODES: AssistMode[] = ["cue", "brainstorm"];
export const ASSIST_KINDS = ["answer", "check", "caution", "propose", "idea", "angle", "question", "organize"] as const;
export type AssistKind = (typeof ASSIST_KINDS)[number];
export interface AssistComment {
  kind: AssistKind;
  /** ひと目で読める 1 行（60 字くらいまで） */
  text: string;
  /** 補足・根拠（資料のどこか など。なければ空） */
  detail: string;
}

export interface AssistInput {
  attachments?: ContentBlock[];
  mode: AssistMode;
  title: string;
  startedAt: string | null;
  tzOffsetMin: number;
  utterances: { ms: number; speaker: string; text: string }[];
  /** 前提と議題・カンペ帳など、利用者が事前に入れたもの */
  notes: string | null;
  /** これまでに出したコメント（同じことを繰り返さないため） */
  previous: string[];
  vocabulary: string[];
}

export const ASSIST_MODEL = "claude-opus-5-5";
/** 渡す字幕の量（直近のこれだけ）。少ないほど速い */
const RECENT_LINES = 80;
const RECENT_CHARS = 12_000;
const NOTES_MAX = 60_000;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function parseAssistInput(body: unknown): AssistInput {
  const b = (body ?? {}) as Record<string, unknown>;
  const mode = ASSIST_MODES.includes(b.mode as AssistMode) ? (b.mode as AssistMode) : null;
  if (!mode) throw new HttpError(400, "bad_mode", "モードは cue か brainstorm です");
  const utterances = (Array.isArray(b.utterances) ? b.utterances.slice(-2000) : [])
    .map((u: any) => ({ ms: Number(u?.ms), speaker: str(u?.speaker, 60), text: typeof u?.text === "string" ? u.text.trim() : "" }))
    .filter((u) => Number.isFinite(u.ms) && u.text)
    .sort((a, c) => a.ms - c.ms);
  if (!utterances.length) throw new HttpError(400, "too_short", "字幕がまだないため、コメントを出せません");
  const tz = Number(b.tzOffsetMin);
  return {
    mode,
    title: str(b.title, 200),
    startedAt: typeof b.startedAt === "string" && !Number.isNaN(Date.parse(b.startedAt)) ? b.startedAt : null,
    tzOffsetMin: Number.isFinite(tz) && Math.abs(tz) <= 14 * 60 ? tz : 9 * 60,
    utterances,
    notes: typeof b.notes === "string" && b.notes.trim() ? b.notes.slice(0, NOTES_MAX) : null,
    previous: (Array.isArray(b.previous) ? b.previous : []).map((p) => str(p, 200)).filter(Boolean).slice(-30),
    vocabulary: [],
  };
}

function clock(input: AssistInput, ms: number): string {
  if (!input.startedAt) {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  }
  return new Date(Date.parse(input.startedAt) + ms + input.tzOffsetMin * 60_000).toISOString().slice(11, 16);
}

const COMMON = [
  "- 利用者は話しながら横目で見るだけなので、たくさんは読めない。出すのは多くても1件。ほとんどの回は 0 件でよい。",
  "- 出すのは「いまそれを知ると、利用者が次に言うこと・することが変わる」ものだけ。迷ったら出さない。",
  "- 出さないもの：一般論・心構え（「丁寧に説明しましょう」「相手の話をよく聞く」）、字幕で話していることの言い直し・要約、あいさつや段取りへの反応、前に出したコメントと同じこと・言い換え。",
  "- 出すなら具体的に：数字・固有名詞・言い回しまで書く。悪い例「料金について説明する」→ 良い例「月額 3 万円・初期費用なし。年払いなら 1 割引き（料金表 p.2）」。",
  "- text は1行で、ひと目で読める長さ（40字くらいまで）。言い回しはそのまま口に出せる形か、メモの体言止め。detail は補足・根拠（資料のどこか、数字の出どころ）を1〜2文。なければ空。",
  "- 直近の字幕（特に最後の数行）に反応する。古い話題には戻らない。",
  "- 字幕は音声認識なので誤変換がある。用語集の表記を使い、意味の通る読み方で読む。",
  "- 日本語で。",
];

const SYSTEM: Record<AssistMode, string> = {
  cue: [
    "あなたは、お客さまとの打ち合わせ（カスタマーサポート・顧客対応・商談）で、利用者の横に座っている頼れる先輩です。利用者（字幕の「自分」）は相手と話しながら、あなたのメモ（カンペ）を横目で見ます。相手には見えません。",
    "- kind：answer＝相手の質問・懸念への答え方（資料に答えがあれば、その内容で）／check＝聞き漏らし・確認すべきこと（条件・数量・期限・決裁者など）／caution＝言ってはいけないこと・約束してはいけないこと・誤解の芽／propose＝次に出すとよい提案・資料・事例。",
    "- 事前の資料（前提と議題・資料・カンペ帳）を最優先の根拠にする。資料にない数字・仕様・約束は作らない。資料にないことを聞かれたら「資料になし。持ち帰りを提案」のように書く。",
    "- 相手の発言（「自分」以外）に問いや不満が出たら、まずそれに答える answer を出す。",
    ...COMMON,
  ].join("\n"),
  brainstorm: [
    "あなたは、社内の話し合い（ブレインストーミング・ディスカッション）に参加している、発想の豊かなファシリテーターです。利用者は話し合いながら、あなたのコメントを横目で見ます。",
    "- kind：idea＝話の流れから広げた具体的なアイデア／angle＝まだ出ていない視点（逆の発想・お客さまの立場・他業界の例・費用・リスクなど）／question＝議論を深める問い／organize＝出た案の整理（似た案のまとめ・対立点・決めるべきこと）。",
    "- 事前の資料（前提と議題・資料）があれば、その目的・制約に沿う。字幕に出た案をそのまま繰り返さず、一歩先に進める。",
    "- 話が発散していれば organize、行き詰まっていれば idea・angle、浅ければ question を優先する。",
    ...COMMON,
  ].join("\n"),
};

const SCHEMA = {
  type: "object",
  properties: {
    comments: {
      type: "array",
      items: {
        type: "object",
        properties: { kind: { type: "string", enum: [...ASSIST_KINDS] }, text: { type: "string" }, detail: { type: "string" } },
        required: ["kind", "text", "detail"],
        additionalProperties: false,
      },
    },
  },
  required: ["comments"],
  additionalProperties: false,
};

type Block = { type: "text"; text: string; cache_control?: { type: "ephemeral" } };

/** 送る中身：事前の資料（キャッシュの印）→ 直近の字幕・これまでのコメント・指示 */
export function buildAssistRequest(input: AssistInput): { system: string; content: Block[] } {
  const content: Block[] = [];
  const head: string[] = [];
  if (input.title) head.push(`会議名：${input.title}`);
  if (input.vocabulary.length) head.push(`用語集（この表記を使う）：${input.vocabulary.join("、")}`);
  head.push(input.notes ? `事前の資料（利用者が入れたもの）：\n${input.notes}` : "事前の資料：なし");
  content.push({ type: "text", text: head.join("\n\n"), cache_control: { type: "ephemeral" } });
  let lines = input.utterances.slice(-RECENT_LINES).map((u) => `${clock(input, u.ms)} ${u.speaker || "話者"}：${u.text}`);
  while (lines.length > 10 && lines.join("\n").length > RECENT_CHARS) lines = lines.slice(5);
  const tail: string[] = [`直近の字幕：\n${lines.join("\n")}`];
  tail.push(input.previous.length ? `これまでに出したコメント：\n${input.previous.map((p) => `- ${p}`).join("\n")}` : "これまでに出したコメント：なし");
  tail.push("いま出すべきコメントがあれば1件だけ、なければ空で返してください。");
  content.push({ type: "text", text: tail.join("\n\n") });
  return { system: SYSTEM[input.mode], content };
}

export function cleanComments(raw: unknown): AssistComment[] {
  const r = (raw ?? {}) as Record<string, any>;
  return (Array.isArray(r.comments) ? r.comments : [])
    .map((c: any) => ({ kind: (ASSIST_KINDS as readonly string[]).includes(c?.kind) ? (c.kind as AssistKind) : "idea", text: str(c?.text, 160), detail: str(c?.detail, 400) }))
    .filter((c: AssistComment) => c.text)
    .slice(0, 1);
}

export type AssistResult = { ok: true; comments: AssistComment[]; model: string } | { ok: false; retryable: boolean; message: string };

export async function assistWithClaude(key: string, input: AssistInput, model: string = process.env.ASSIST_MODEL || ASSIST_MODEL): Promise<AssistResult> {
  const r = buildAssistRequest(input);
  const client = new Anthropic({ apiKey: key, maxRetries: 0, timeout: 45_000 });
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages.create({
      model,
      max_tokens: 2000,
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: r.system,
      messages: [{ role: "user", content: withAttachments(r.content, input.attachments) as Anthropic.Beta.BetaContentBlockParam[] | string }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, retryable: false, message: "Claude の API キーが正しくありません" };
    if (e instanceof Anthropic.RateLimitError) return { ok: false, retryable: true, message: "Claude が混み合っています" };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, retryable: true, message: "Claude につながりませんでした" };
    if (e instanceof Anthropic.APIError) return { ok: false, retryable: (e.status ?? 500) >= 500, message: `Claude が ${e.status} を返しました：${e.message.slice(0, 200)}` };
    throw e;
  }
  if (message.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude がコメントを断りました" };
  try {
    const text = message.content.map((b) => (b.type === "text" ? b.text : "")).join("").replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    return { ok: true, comments: cleanComments(JSON.parse(text)), model: message.model };
  } catch {
    return { ok: false, retryable: true, message: "コメントの形が正しくありませんでした" };
  }
}

/** 手元の確認用：最後の発言に反応した決まったコメント */
export async function assistMock(_key: string, input: AssistInput): Promise<AssistResult> {
  const last = input.utterances[input.utterances.length - 1].text.slice(0, 30);
  const comments: AssistComment[] =
    input.mode === "cue"
      ? [{ kind: "answer", text: `（模擬）「${last}」への答え方`, detail: input.notes ? "事前の資料より" : "" }]
      : [{ kind: "idea", text: `（模擬）「${last}」を広げた案`, detail: "" }];
  return { ok: true, comments: comments.filter((c) => !input.previous.includes(c.text)), model: "mock" };
}
