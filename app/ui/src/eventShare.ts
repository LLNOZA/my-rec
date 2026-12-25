import type { MacEvent } from "./types";
import { hm, safeHref } from "./format";

/** 共有の文に使うものだけ（参加者・説明は受け取っても使わない） */
export type ShareEvent = Pick<MacEvent, "title" | "start" | "end"> & Partial<Pick<MacEvent, "allDay" | "location" | "url" | "meet">>;

const WD = ["日", "月", "火", "水", "木", "金", "土"];
const MEET = /^https?:\/\/meet\.google\.com(?=[/?#]|$)/i;
const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

/** 12/24（木）。今年でなければ 2027/1/5（火） */
const md = (d: Date, now: Date) => `${d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()}/`}${d.getMonth() + 1}/${d.getDate()}（${WD[d.getDay()]}）`;

/** 終日の最後の日。end が 0 時ならその前の日まで、時刻があれば（Mac の 23:59 など）その日まで（カレンダーの表と同じ） */
function lastDay(s: Date, e: Date): Date {
  if (e <= s) return s;
  return new Date(e.getFullYear(), e.getMonth(), e.getDate() - (e.getHours() || e.getMinutes() ? 0 : 1));
}

function whenText(ev: ShareEvent, now: Date): string {
  const s = new Date(ev.start);
  const e = new Date(ev.end);
  if (ev.allDay) {
    const last = lastDay(s, e);
    return `${md(s, now)}${sameDay(s, last) ? "" : `〜${md(last, now)}`}終日`;
  }
  return `${md(s, now)}${hm(ev.start)}〜${sameDay(s, e) ? "" : md(e, now)}${hm(ev.end)}`;
}

/** Meet の authuser（自分のメール）だけを外す。ほかのパラメータは書き方も変えない */
function withoutAuthuser(url: string): string {
  if (!MEET.test(url)) return url;
  const [, base, query, hash] = /^([^?#]*)(?:\?([^#]*))?(#.*)?$/.exec(url) ?? [];
  if (!query) return url;
  const rest = query.split("&").filter((p) => !/^authuser(=|$)/i.test(p)).join("&");
  return `${base}${rest ? `?${rest}` : ""}${hash ?? ""}`;
}

/** 17.83 場所を開く先。URL が入っていればその URL、ほかは Google マップの検索。iPhone の locationURL と同じ */
export function locationHref(location: string | null | undefined): string | undefined {
  const s = location?.trim();
  if (!s) return undefined;
  const url = /https?:\/\/[^\s<>"、。，（）「」]+/i.exec(s)?.[0];
  return safeHref(url) ?? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s)}`;
}

/** 予定を相手に送る文（題名・日時・会議 URL・場所）。参加者・議題・説明は入れない */
export function eventShareText(e: ShareEvent, now: Date = new Date()): string {
  const raw = safeHref(e.meet || e.url);
  const url = raw && withoutAuthuser(raw);
  const location = e.location?.trim();
  const lines = [e.title.trim() || "（題名なし）", whenText(e, now)];
  if (url) lines.push(`${MEET.test(url) ? "Google Meet" : "会議 URL"}：${url}`);
  // 場所に会議 URL が入っているときは、同じものを 2 度出さない
  if (location && !(raw && url && (location.includes(url) || location.includes(raw)))) lines.push(`場所：${location}`);
  return lines.join("\n");
}
