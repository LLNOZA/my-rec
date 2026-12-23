// 17.82 打つだけで予定を作る：いつ自動で作るか・作ったあとの中身の合わせ方
import type { MacEvent } from "./types";

/** 1 つの下書きから作る動きの記録。詳細の画面が作り直されても二重に作らないよう、下書きの側（Calendar の selected）で持つ */
export interface DraftJob {
  /** 作っている途中（終わると null） */
  run: Promise<boolean> | null;
  /** 作るのに失敗した（できたか分からないこともあるので、自動では作り直さない） */
  failed: boolean;
  /** 作れた：送った中身と、返ってきた予定 */
  made: { sent: MacEvent; saved: Partial<MacEvent> } | null;
}
export const newDraftJob = (): DraftJob => ({ run: null, failed: false, made: null });

/**
 * 下書きをどうするか。auto：少し待って自動で作る、wait：変換が終わるのを待つ、ask：招待を送るか聞いてから作る（ボタンか閉じるとき）、
 * failed：「もう一度作る」を押したときだけ作る、empty：題名がない、time：終わりが始まりより後でない
 */
export type DraftPlan = "auto" | "wait" | "ask" | "failed" | "empty" | "time";
export function draftPlan(e: MacEvent, s: { composing: boolean; failed: boolean }): DraftPlan {
  if (!e.title.trim()) return "empty";
  if (s.failed) return "failed";
  if (!(Date.parse(e.end) > Date.parse(e.start))) return "time";
  // 自分以外のゲストがいる Google の予定は、招待メールを送ることがあるので、必ず聞く
  if (e.calendarId.startsWith("g:") && e.attendees.some((a) => a.email && !a.self)) return "ask";
  return s.composing ? "wait" : "auto";
}

/** 画面では直せない、カレンダーの側で決まる欄 */
const SERVER_KEYS = ["id", "uid", "htmlLink", "meet", "url", "writable", "organizerIsSelf", "recurring", "source", "myResponse"] as const;

/**
 * 保存が返ったあとの中身。cur は今の画面（保存中に直した所を含む）、sent は送った中身、saved は返ってきた予定。
 * 利用者が触れる欄は cur のまま残す。sent を cur に渡すと、次に比べる元（base）になる
 */
export function mergeSaved(cur: MacEvent, sent: MacEvent, saved: Partial<MacEvent>): MacEvent {
  const out: MacEvent = { ...cur };
  for (const k of SERVER_KEYS) if (saved[k] !== undefined) Object.assign(out, { [k]: saved[k] });
  // Mac の予定の参加者は画面から足せない（写しの参加者は Mac には入らない）
  if (!sent.calendarId.startsWith("g:") && cur.attendees === sent.attendees && saved.attendees) out.attendees = saved.attendees;
  // Meet は付け終えた。次の保存でもう一度付けない
  if (sent.addMeet) delete out.addMeet;
  return out;
}
