import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { findLinkedEvent } from "../eventMeetingMatch";
import { fmtDateTime, hm, safeHref } from "../format";
import { href } from "../router";
import type { CalendarLink, MacEvent } from "../types";
import { notesToHtml } from "./RichNotes";

const RSVP: Record<string, string> = { accepted: "参加", tentative: "未定", declined: "不参加", needsAction: "未回答" };
const DAY = 86400_000;

/** 結び付いた予定（17.87）：場所・説明・招待した人の出欠。いまのカレンダーから読み、直すのはカレンダーで */
export function EventInfo({ link }: { link: CalendarLink }) {
  const at = Date.parse(link.start ?? "");
  const [event, setEvent] = useState<MacEvent | null | undefined>(undefined);
  useEffect(() => {
    let alive = true;
    setEvent(undefined);
    api.listEventsRange(new Date(at - DAY).toISOString(), new Date(at + DAY).toISOString()).then(
      (l) => alive && setEvent(findLinkedEvent(l, link)),
      () => alive && setEvent(null),
    );
    return () => {
      alive = false;
    };
  }, [link.id, link.uid, link.calendarId, at]); // eslint-disable-line react-hooks/exhaustive-deps
  const notes = useMemo(() => (event?.notes.trim() ? notesToHtml(event.notes) : ""), [event]);
  const day = new Date(at);
  const dayKey = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  const e = event ?? null;
  const google = safeHref(e?.htmlLink);
  return (
    <section className="event-info" aria-label="結び付いた予定">
      <div className="sec-head">
        <h3>{e?.title || link.title || "（題名なし）"}</h3>
        <a className="small" href={href({ name: "calendar", day: dayKey })}>
          カレンダーで見る
        </a>
        {google && (
          <a className="small" href={google} target="_blank" rel="noreferrer">
            Google で開く
          </a>
        )}
      </div>
      <dl>
        <dt>日時</dt>
        <dd>
          {fmtDateTime(e?.start ?? link.start!)}
          {(e?.end ?? link.end) ? `–${hm((e?.end ?? link.end)!)}` : ""}
          {e?.recurring ? "（繰り返し）" : ""}
        </dd>
        {e?.location && (
          <>
            <dt>場所</dt>
            <dd>{safeHref(e.location) ? <a href={safeHref(e.location)} target="_blank" rel="noreferrer">{e.location}</a> : e.location}</dd>
          </>
        )}
        {e && e.attendees.length > 0 && (
          <>
            <dt>招待</dt>
            <dd>
              {e.attendees.map((a, i) => {
                const r = a.self ? (e.myResponse ?? a.response) : a.response;
                return (
                  <span key={i} className="event-guest" title={a.email ?? undefined}>
                    {a.name || a.email}
                    {r && RSVP[r] && <small className="muted">（{RSVP[r]}）</small>}
                  </span>
                );
              })}
            </dd>
          </>
        )}
        {notes && (
          <>
            <dt>説明</dt>
            {/* notesToHtml が、許したタグ・リンク先だけを残す */}
            <dd className="event-notes" dangerouslySetInnerHTML={{ __html: notes }} />
          </>
        )}
      </dl>
      {event === undefined && <p className="muted small">予定を読んでいます…</p>}
      {event === null && <p className="muted small">いまのカレンダーには見つかりません（動かした・消した、またはカレンダーにつながっていない）。結び付けたときの日時を出しています。</p>}
    </section>
  );
}
