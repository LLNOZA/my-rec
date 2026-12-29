// 17.86 前回・次回の会議。同じ予定（繰り返しの共通 ID）を先に見て、なければ同じ会議名で探す。
// 参加者が同じというだけでは結び付けない（別の案件を前回と言ってしまうため）。
import type { CalendarLink, MeetingSummary } from "./types";

export interface Neighbor {
  meeting: MeetingSummary;
  /** なぜ前回・次回と見たか */
  by: "event" | "title";
}

/** 会議名から、回ごとに変わるもの（日付・時刻・第3回・#3）を除く。何も残らなければ比べない */
export function titleKey(title: string): string {
  const t = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?/g, " ")
    .replace(/\d{1,2}\s*[/月]\s*\d{1,2}\s*日?/g, " ")
    .replace(/\d{1,2}:\d{2}/g, " ")
    .replace(/第\s*\d+\s*回(目)?|#\s*\d+|vol\.?\s*\d+/g, " ")
    .replace(/[([【「][\s月火水木金土日曜~-]*[)\]】」]/g, " ")
    .replace(/[\s_\-–—~・、。:|/]+/g, "");
  return /^(の?会議|の?ミーティング|の?打ち合わせ|の?meeting|の?mtg|無題|の?記録|)$/.test(t) ? "" : t;
}

export function neighbors(list: MeetingSummary[], me: { id: string; title: string; startedAt: string }, link?: CalendarLink | null): { prev: Neighbor | null; next: Neighbor | null } {
  const at = Date.parse(me.startedAt);
  const others = list.filter((m) => m.id !== me.id && m.status !== "active" && Number.isFinite(Date.parse(m.startedAt)));
  const uid = link && !link.detached ? link.uid : null;
  const same = uid ? others.filter((m) => m.calendarEvent?.uid === uid && !m.calendarEvent.detached) : [];
  const k = titleKey(me.title);
  const named = k ? others.filter((m) => titleKey(m.title) === k) : [];
  const pick = (dir: -1 | 1): Neighbor | null => {
    for (const [l, by] of [[same, "event"], [named, "title"]] as const) {
      const side = l.filter((m) => (Date.parse(m.startedAt) - at) * dir > 0).sort((a, b) => (Date.parse(a.startedAt) - Date.parse(b.startedAt)) * dir);
      if (side[0]) return { meeting: side[0], by };
    }
    return null;
  };
  return { prev: pick(-1), next: pick(1) };
}
