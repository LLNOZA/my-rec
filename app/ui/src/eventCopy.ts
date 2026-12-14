import type { MacCalendar, MacEvent } from "./types";

/**
 * 予定の写し（まだ作っていない下書き）。start に置き、長さは元のまま。
 * 参加者・場所・説明・色・予定あり・リマインダーは写す。繰り返し・出欠・Meet の URL は写さない
 * （Google の Meet は新しく付け直す。Mac の予定の URL はそのまま写す）。
 * 元のカレンダーに書けなければ、fallback のカレンダーに作る。
 */
export function copyOfEvent(ev: MacEvent, start: Date, calendars: MacCalendar[] | null | undefined, fallback?: MacCalendar): MacEvent | null {
  const own = calendars?.find((c) => c.id === ev.calendarId && c.writable);
  const cal = own ?? fallback;
  if (!cal) return null;
  const s0 = new Date(ev.start).getTime();
  const len = Math.max(0, new Date(ev.end).getTime() - s0);
  let st = start.getTime();
  if (ev.allDay) {
    // 終日は日付だけ動かす（その日の 0 時）
    const d = new Date(start);
    d.setHours(0, 0, 0, 0);
    st = d.getTime();
  }
  const google = cal.id.startsWith("g:");
  const fromGoogle = ev.calendarId.startsWith("g:");
  return {
    id: "",
    calendarId: cal.id,
    title: ev.title,
    start: new Date(st).toISOString(),
    end: new Date(st + len).toISOString(),
    allDay: ev.allDay,
    location: ev.location,
    notes: ev.notes,
    url: google ? null : (ev.url ?? null),
    attendees: ev.attendees.filter((a) => !a.self && a.email).map((a) => ({ name: a.name, email: a.email })),
    organizerIsSelf: true,
    recurring: false,
    writable: true,
    ...(ev.source ? { source: google ? "google" : "mac" } : {}),
    addMeet: google && fromGoogle && !!ev.meet,
    ...(ev.busy !== undefined ? { busy: ev.busy } : {}),
    ...(ev.reminder !== undefined ? { reminder: ev.reminder } : {}),
    color: ev.color ?? null,
  };
}
