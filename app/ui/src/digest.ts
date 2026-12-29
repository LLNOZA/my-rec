// 17.85 要約・議事メモの手直しと「次にやること」。直した中身は summaryData / minutes そのものに書き戻す
// （共有リンク・MCP・iPhone・検索が、直したあとの文をそのまま読めるように）。
import type { MinutesData, MinutesDoc, SummaryData } from "./types";

/** 要約・議事メモで共通の「次にやること」。touched：利用者が触った（作り直しても残す） */
export interface Todo {
  text: string;
  owner?: string | null;
  due?: string | null;
  ms?: number | null;
  tentative?: boolean;
  done?: boolean;
  touched?: boolean;
}

const STATUS: Record<MinutesData["topics"][number]["status"], string> = { decided: "決定", discussing: "結論なし", pending: "保留" };

/** 「- [ ] 見積もりを送る（自分・金曜）」 */
export const todoLine = (t: Todo) => {
  const who = [t.owner, t.due].filter(Boolean).join("・");
  return `- [${t.done ? "x" : " "}] ${t.text}${who ? `（${who}）` : ""}`;
};

/** 議事メモの文（コピー・共有に使う）を作り直す。形は server/src/issues.ts の minutesText と同じ */
export function minutesMarkdown(m: MinutesData, head: string): string {
  const out = [head];
  const sec = (h: string, body: string) => body && out.push(`\n## ${h}\n${body}`);
  sec("目的", m.purpose);
  sec("決定事項", m.decisions.map((d, i) => `${i + 1}. ${d.text}${d.at ? `（${d.at}）` : ""}`).join("\n"));
  sec("宿題", m.todos.map(todoLine).join("\n"));
  sec("論点ごとの議論", m.topics.map((t, i) => `### ${i + 1}. ${t.title}【${STATUS[t.status]}】\n${t.body}`).join("\n\n"));
  sec("保留・次回", m.pending.map((p) => `- ${p}`).join("\n"));
  sec("次回", m.next);
  return out.join("\n");
}

/** 直した議事メモ。題名と日時の行は、いまの文のものを残す */
export function editMinutes(doc: MinutesDoc, data: MinutesData): MinutesDoc {
  return { ...doc, data, text: minutesMarkdown(data, doc.text.split(/\n+(?=## )/)[0]), edited: true };
}

/** 要約がまだない会議で、宿題だけを書くための入れ物 */
export const emptySummary = (now: string): SummaryData => ({ v: 1, overview: "", decisions: [], issues: [], todos: [], generatedAt: now, model: "", manual: true });

/** AI が作った要約か（宿題だけを自分で書いた入れ物は、要約なしと扱う） */
export const hasSummary = (s: SummaryData | null | undefined): s is SummaryData => !!s && !s.manual;

/** 一覧・検索・MCP が読む要約の文。形は server/src/summary.ts の summaryText と同じ */
export function summaryPlain(s: Pick<SummaryData, "overview" | "decisions" | "issues" | "todos">): string {
  const who = (t: Todo) => [t.owner, t.due].filter(Boolean).join("・");
  const sec = (h: string, l: string[]) => (l.length ? [`【${h}】\n${l.map((x) => `・${x}`).join("\n")}`] : []);
  const flag = (x: { tentative?: boolean }) => (x.tentative ? "（要確認）" : "");
  return [
    s.overview,
    ...sec("決まったこと", s.decisions.map((x) => x.text + flag(x))),
    ...sec("課題", s.issues.map((x) => x.text)),
    ...sec("次にやること", s.todos.map((x) => `${x.done ? "（済み）" : ""}${x.text}${who(x) ? `（${who(x)}）` : ""}${flag(x)}`)),
  ].join("\n\n");
}

/** この会議の「次にやること」：議事メモがあればそちら、なければ要約 */
export const todosOf = (e: { minutes?: MinutesDoc | null; summaryData?: SummaryData | null }): Todo[] => (e.minutes ? e.minutes.data.todos : (e.summaryData?.todos ?? []));

const clean = (t: Todo): Todo => ({ ...t, text: t.text.trim(), owner: t.owner?.trim() || null, due: t.due?.trim() || null });

/** 書き戻す先（議事メモ ＞ 要約 ＞ 宿題だけの入れ物）と、その新しい中身 */
export function withTodos(e: { minutes?: MinutesDoc | null; summaryData?: SummaryData | null }, change: (l: Todo[]) => Todo[], now: string): { key: "minutes"; value: MinutesDoc } | { key: "summaryData"; value: SummaryData } {
  const next = change(todosOf(e)).map(clean).filter((t) => t.text);
  if (e.minutes) {
    // 宿題を直しただけでは「文を直した」とは数えない（触った宿題は作り直しても残るため）
    const data = { ...e.minutes.data, todos: next.map(({ ms: _, ...t }) => ({ ...t, owner: t.owner ?? "", due: t.due ?? "" })) };
    return { key: "minutes", value: { ...editMinutes(e.minutes, data), edited: e.minutes.edited } };
  }
  const s = e.summaryData ?? emptySummary(now);
  return { key: "summaryData", value: { ...s, todos: next.map((t) => ({ ...t, ms: t.ms ?? null, owner: t.owner ?? null, due: t.due ?? null })) } };
}

export interface Digest {
  minutes: MinutesDoc | null;
  summaryData: SummaryData | null;
  summary: string | null;
}
export type DigestWrite = ["minutes" | "summaryData" | "summary", unknown];

/** 要約の書き込み：構造のある要約と、一覧・検索・MCP が読む文を揃える。宿題だけの入れ物なら、文は触らない */
export const summaryWrites = (s: SummaryData): DigestWrite[] => (s.manual ? [["summaryData", s]] : [["summaryData", s], ["summary", summaryPlain(s)]]);

/** 「次にやること」を変えたあとの中身と、保存する項目 */
export function changeTodos(d: Digest, change: (l: Todo[]) => Todo[], now: string): { next: Digest; writes: DigestWrite[] } {
  const w = withTodos(d, change, now);
  if (w.key === "minutes") return { next: { ...d, minutes: w.value }, writes: [["minutes", w.value]] };
  const writes = summaryWrites(w.value);
  return { next: { ...d, summaryData: w.value, summary: w.value.manual ? d.summary : summaryPlain(w.value) }, writes };
}
