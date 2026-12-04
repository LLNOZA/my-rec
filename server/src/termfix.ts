// 字幕の聞き間違いを、単語登録の言葉に直す（17.14）。
// 音声認識は、社名・製品名・人名を音の似た別の言葉に書き間違える（例：テアトル → 手当る）。
// 利用者は正しい言葉を登録するだけ。どこが聞き間違いかは Claude が字幕から探す。迷う所は直さない。
import Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "./service.ts";

export const TERMFIX_MODEL = "claude-sonnet-5-5";
const MAX_UTTS = 600;
const MAX_TEXT = 400;
const MAX_CHARS = 90_000;
const MAX_FROM = 40;

export interface TermFixInput {
  /** 単語登録（サーバーのものと、送られてきたものを合わせる） */
  terms: string[];
  utterances: { id: string; text: string }[];
  /** これまでに直した例（同じ聞き間違いを見つけやすくする） */
  learned: { from: string; to: string }[];
}

export interface TermFix {
  id: string;
  from: string;
  to: string;
}

export type TermFixResult = { ok: true; fixes: TermFix[]; model: string } | { ok: false; retryable: boolean; message: string };
export type TermFixFn = (key: string, input: TermFixInput) => Promise<TermFixResult>;

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");

export function parseTermFixInput(body: unknown): TermFixInput {
  const b = (body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(b.utterances)) throw new HttpError(400, "bad_request", "utterances が必要です");
  let chars = 0;
  const utterances: TermFixInput["utterances"] = [];
  for (const u of b.utterances.slice(0, MAX_UTTS)) {
    const o = (u ?? {}) as Record<string, unknown>;
    const id = str(o.id, 80);
    const text = str(o.text, MAX_TEXT);
    if (!id || !text.trim()) continue;
    chars += text.length;
    if (chars > MAX_CHARS) break;
    utterances.push({ id, text });
  }
  const terms = Array.isArray(b.terms) ? b.terms.map((t) => str(t, 50).trim()).filter(Boolean).slice(0, 200) : [];
  const learned = Array.isArray(b.learned)
    ? b.learned
        .map((x) => {
          const o = (x ?? {}) as Record<string, unknown>;
          return { from: str(o.from, MAX_FROM).trim(), to: str(o.to, 50).trim() };
        })
        .filter((x) => x.from && x.to && x.from !== x.to)
        .slice(0, 200)
    : [];
  return { terms, utterances, learned };
}

/** 単語登録の「a→b」は、正しい表記 b として扱う（古い書き方も受ける） */
export function termWord(t: string): string {
  const m = /^(.+?)\s*(?:→|->|=>)\s*(.+)$/.exec(t);
  return (m ? m[2] : t).trim();
}

const FIX_SCHEMA = {
  type: "object",
  properties: {
    fixes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          n: { type: "integer", description: "字幕の番号" },
          from: { type: "string", description: "字幕にそのまま出ている、聞き間違いの部分（できるだけ短く）" },
          to: { type: "string", description: "用語集の正しい表記" },
        },
        required: ["n", "from", "to"],
        additionalProperties: false,
      },
    },
  },
  required: ["fixes"],
  additionalProperties: false,
} as const;

export function buildTermFixMessages(input: TermFixInput, terms: string[]): { system: string; user: string } {
  const system = [
    "あなたは日本語の会議の字幕の校正者です。音声認識は、社名・製品名・人名などの固有名詞を、音の似た別の言葉に書き間違えることがあります（例：「テアトル」が「手当る」「出当たる」、「ミライ」が「未来」、「山田様」が「山田さま」ではなく「山だ様」）。",
    "用語集の言葉の聞き間違いだとはっきり言える所だけを、用語集の表記に直してください。",
    "- 前後の話の流れから、そこで用語集の言葉を言っているはずだと分かる所だけ直す。",
    "- ふつうの言葉として意味が通っている所（「手当」「お手当て」が給与の話として出ているなど）は直さない。迷ったら直さない。",
    "- 表記の揺れ（カタカナ・ひらがな・漢字・英字・全角半角・スペースの違い）で用語集と違う所は直す。",
    "- from は字幕にそのまま出ている文字列を、聞き間違いの部分だけ短く切り出す。to は用語集の表記そのもの。",
    "- 直す所がなければ fixes は空にする。",
  ].join("\n");
  const head = [`用語集：${terms.join("、")}`];
  if (input.learned.length) head.push(`これまでに見つかった聞き間違いの例：${input.learned.map((l) => `「${l.from}」→「${l.to}」`).join("、")}`);
  const lines = input.utterances.map((u, i) => `[${i + 1}] ${u.text}`);
  return { system, user: `${head.join("\n")}\n\n字幕：\n${lines.join("\n")}` };
}

/** Claude の答えを確かめる：from が字幕にあり、to が用語集の言葉で、同じでないものだけ */
export function validFixes(input: TermFixInput, terms: string[], raw: { n: number; from: string; to: string }[]): TermFix[] {
  const set = new Set(terms);
  const out: TermFix[] = [];
  const seen = new Set<string>();
  for (const f of raw) {
    const u = input.utterances[f.n - 1];
    const from = (f.from ?? "").trim();
    const to = (f.to ?? "").trim();
    if (!u || !from || !to || from === to || from.length > MAX_FROM) continue;
    if (!set.has(to) || !u.text.includes(from)) continue;
    // 正しい表記がすでにその位置にある（from が to を含む）なら直さない
    if (from.includes(to)) continue;
    const k = `${u.id}\u0000${from}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ id: u.id, from, to });
  }
  return out;
}

export async function termFixWithClaude(key: string, input: TermFixInput, model: string = process.env.TERMFIX_MODEL || TERMFIX_MODEL): Promise<TermFixResult> {
  const terms = [...new Set(input.terms.map(termWord).filter(Boolean))];
  if (!terms.length || !input.utterances.length) return { ok: true, fixes: [], model: "none" };
  const m = buildTermFixMessages(input, terms);
  const client = new Anthropic({ apiKey: key, maxRetries: 1, timeout: 120_000 });
  let message: Anthropic.Beta.BetaMessage;
  try {
    message = await client.beta.messages.create({
      model,
      max_tokens: 8000,
      output_config: { effort: "low", format: { type: "json_schema", schema: FIX_SCHEMA } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: m.system,
      messages: [{ role: "user", content: m.user }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, retryable: false, message: "Claude の API キーが正しくありません" };
    if (e instanceof Anthropic.RateLimitError) return { ok: false, retryable: true, message: "Claude が混み合っています" };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, retryable: true, message: "Claude につながりませんでした" };
    if (e instanceof Anthropic.APIError) return { ok: false, retryable: (e.status ?? 500) >= 500, message: `Claude が ${e.status} を返しました：${e.message.slice(0, 200)}` };
    throw e;
  }
  if (message.stop_reason === "refusal") return { ok: false, retryable: false, message: "Claude が断りました" };
  const text = message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  let raw: { n: number; from: string; to: string }[] = [];
  try {
    raw = JSON.parse(text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "")).fixes ?? [];
  } catch {
    return { ok: false, retryable: true, message: "直す所を読み取れませんでした" };
  }
  return { ok: true, fixes: validFixes(input, terms, raw), model: message.model };
}

/** 試験と画面確認用：用語集の言葉のカタカナを、ひらがなにしたものを聞き間違いとみなす */
export async function termFixMock(_key: string, input: TermFixInput): Promise<TermFixResult> {
  const terms = [...new Set(input.terms.map(termWord).filter(Boolean))];
  const hira = (s: string) => s.replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
  const raw: { n: number; from: string; to: string }[] = [];
  input.utterances.forEach((u, i) => {
    for (const t of terms) {
      const h = hira(t);
      if (h !== t && u.text.includes(h)) raw.push({ n: i + 1, from: h, to: t });
    }
    for (const l of input.learned) if (u.text.includes(l.from)) raw.push({ n: i + 1, from: l.from, to: l.to });
  });
  return { ok: true, fixes: validFixes(input, terms, raw), model: "mock" };
}
