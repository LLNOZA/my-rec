import type { CalendarItem, MacEvent } from "./types";

const sameTime = (a: string | undefined, b: string) => !!a && Number.isFinite(Date.parse(a)) && Date.parse(a) === Date.parse(b);

/** Prefer explicit links. A series UID identifies the series, never its occurrence. */
export function matchEventMeetings(meetings: CalendarItem[], events: MacEvent[], all: MacEvent[] = events): Map<MacEvent, CalendarItem> {
  const result = new Map<MacEvent, CalendarItem>();
  const candidates = new Map<MacEvent, CalendarItem[]>();
  for (const e of events) {
    const aliases = all.filter((a) => sameTime(a.start, e.start) && sameTime(a.end, e.end) && (a.id === e.id || (!!e.uid && a.uid === e.uid)));
    const explicit = meetings.filter((m) => {
      const l = m.link;
      if (!m.meetingId || !l || l.detached) return false;
      const exactId = !!l.id && aliases.some((a) => a.id === l.id && (!l.calendarId || l.calendarId === a.calendarId));
      const uid = !!l.uid && l.uid === e.uid;
      if (!exactId && !uid) return false;
      if (l.start || l.end) return sameTime(l.start, e.start) && (!l.end || sameTime(l.end, e.end));
      // Legacy ID-only links: a recurring ID additionally needs the recording time.
      if (!exactId) return false;
      if (e.recurring) return Date.parse(m.start) >= Date.parse(e.start) - 600000 && Date.parse(m.start) < Date.parse(e.end);
      return all.filter((a) => a.id === l.id).every((a) => sameTime(a.start, e.start));
    });
    const fallback = () => meetings.filter((m) => {
      if (!m.meetingId || m.link || e.allDay) return false;
      const t = Date.parse(m.start);
      return t >= Date.parse(e.start) - 600000 && t < Date.parse(e.end) &&
        ((!!e.url && m.meetingUrl === e.url) || (!!e.title.trim() && m.title.trim() === e.title.trim()));
    });
    candidates.set(e, explicit.length ? explicit : fallback());
  }
  for (const [e, list] of candidates) {
    if (list.length !== 1) continue;
    const m = list[0];
    if ([...candidates.values()].filter((xs) => xs.includes(m)).length === 1) result.set(e, m);
  }
  return result;
}
