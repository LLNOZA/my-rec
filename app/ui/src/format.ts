import type { BotState, EngineId, RunState, Speaker } from "./types";

const p2 = (n: number) => String(n).padStart(2, "0");
const p3 = (n: number) => String(n).padStart(3, "0");

/** 会議の開始時刻 + ms の時計表示（HH:MM:SS、手元の時刻） */
export function clock(start: Date | string, ms: number): string {
  const d = new Date(new Date(start).getTime() + ms);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

export function hm(iso: string): string {
  const d = new Date(iso);
  return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 11/27 14:02 */
export function fmtShort(iso: string): string {
  const d = new Date(iso);
  return `${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 2026-11-27 14:02 */
export function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

/** 秒 → 00:20:06 */
export function hms(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${p2(Math.floor(s / 3600))}:${p2(Math.floor((s % 3600) / 60))}:${p2(s % 60)}`;
}

export function srtTime(ms: number): string {
  const v = Math.max(0, Math.round(ms));
  return `${hms(v / 1000)},${p3(v % 1000)}`;
}
export function vttTime(ms: number): string {
  const v = Math.max(0, Math.round(ms));
  return `${hms(v / 1000)}.${p3(v % 1000)}`;
}

export const speakerLabel = (s: Speaker) => (s === "me" ? "自分" : "ブラウザ音声");
export const engineLabel = (e: EngineId | string) =>
  e === "speechmatics" ? "Speechmatics Enhanced" : e.startsWith("openai") ? "OpenAI" : "Mac 内蔵";

export const runStateLabel: Record<RunState, string> = {
  starting: "開始中",
  running: "実行中",
  degraded: "一部のみ",
  reconnecting: "再接続中",
  stopping: "停止中…",
  stopped: "停止中",
  failed: "失敗",
};

export const botStateLabel: Record<BotState, string> = {
  none: "未使用",
  preparing: "準備中",
  waiting: "入室待ち",
  joined: "未録音",
  recording: "録音中",
  ingesting: "取り込み中",
  done: "完了",
  failed: "失敗",
};

/** 話者の色（チップの class）。自分は緑、相手は青。名前を直した相手は名前で色を決める（同じ名前はいつも同じ色） */
export function speakerChipClass(speaker: string, name?: string | null): string {
  if (speaker === "me") return "chip-me";
  if (!name) return "chip-browser spk-0";
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return `chip-browser spk-${h % 5}`;
}

/** 字幕の本文の色（class）。チップと同じ色分け：自分は緑、相手は青、名前を直した相手は名前ごと */
export function speakerTextClass(speaker: string, name?: string | null): string {
  return speakerChipClass(speaker, name).replace("chip-me", "txt-me").replace("chip-browser ", "txt-");
}

/** 句読点・記号だけの発言（「。」など）。雑音を認識しただけなので、画面には出さない */
export const isNoiseText = (t: string) => !/[\p{L}\p{N}]/u.test(t);

/** 一覧に出す要約の頭：要約の概要 ＞ 要約の文 ＞ 議事メモ（見出し・空行を飛ばす）。160 文字まで */
export function summarySnippet(e: { summaryData?: { overview?: string | null } | null; summary?: string | null; minutes?: { text?: string | null } | null } | undefined | null): string | null {
  if (!e) return null;
  const body = (md: string) =>
    md
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && !l.startsWith("---"))
      .map((l) => l.replace(/^[-*・\s]+/, "").replace(/^\[( |x)\]\s*/i, ""))
      .join(" ");
  const pick = [e.summaryData?.overview, e.summary ? body(e.summary) : null, e.minutes?.text ? body(e.minutes.text) : null].find((x) => typeof x === "string" && x.trim());
  if (!pick) return null;
  const t = pick.replace(/\s+/g, " ").trim();
  const c = [...t];
  return c.length > 160 ? `${c.slice(0, 160).join("")}…` : t;
}

/** 17.42 予定の URL は外の人（招待した人）が書ける。http(s) だけをリンクにする（javascript: などを開かない） */
export function safeHref(url: string | null | undefined): string | undefined {
  return url && /^https?:\/\//i.test(url.trim()) ? url.trim() : undefined;
}

/** 17.40 会議に入る URL。Google Meet なら、その予定のアカウントで入るよう `authuser=メール` を付ける（番号はブラウザのログイン順で変わるのでメールにする）。すでに付いていれば変えない */
export function joinUrl(url: string, email?: string | null): string | undefined {
  if (!safeHref(url)) return undefined;
  if (!email || !email.includes("@")) return url;
  try {
    const u = new URL(url);
    if (u.hostname !== "meet.google.com" || u.searchParams.has("authuser")) return url;
    u.searchParams.set("authuser", email);
    return u.toString();
  } catch {
    return url;
  }
}

/** 17.40 その予定で入るアカウント：招かれた自分のメール → 予定のカレンダーのアカウント（メールの形のとき） */
export function joinAccount(attendees: { email?: string | null; self?: boolean }[] | undefined, calendarAccount?: string | null): string | null {
  const me = attendees?.find((a) => a.self && a.email)?.email;
  if (me) return me;
  return calendarAccount && calendarAccount.includes("@") ? calendarAccount : null;
}

export const isMeet = (url: string | null | undefined) => !!url && /^https:\/\/meet\.google\.com\//.test(url);
