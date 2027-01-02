import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, errorMessage, on } from "../api";
import { copyOfEvent } from "../eventCopy";
import { newDraftJob, type DraftJob } from "../eventDraft";
import { findLinkedEvent } from "../eventMeetingMatch";
import type { CalendarLink, MacCalendar, MacEvent } from "../types";
import { safeHref } from "../format";
import { eventLink, EventPanel, planDelete } from "./CalendarKit";
import { dayHash, EventInfo } from "./EventInfo";
import { toast } from "./Toast";
import { useEventRecorder } from "./useEventRecorder";
import "../screens/calendar-mint.css";

const DAY = 86400_000;
const nothing = () => {};
const noStart = async () => null;
const STALE = 60_000;
type Calendars = { list: MacCalendar[]; order: string[]; primary: string | null };

/**
 * 会議に結び付いた予定（17.105）。カレンダーの予定の詳細と同じ欄で、その場で直せる。
 * meeting：会議中に会議名の横から開く小さな窓（全画面にもできる）、inline：会議のあとの「参加者・予定」の中
 */
export function MeetingEvent({ meetingId, link, place, anchor = null, closer, onClose = nothing, recording }: {
  meetingId: string;
  link: CalendarLink;
  place: "meeting" | "inline";
  anchor?: DOMRect | null;
  closer?: MutableRefObject<(() => Promise<boolean>) | null>;
  onClose?: () => void;
  recording?: ReactNode;
}) {
  const inline = place === "inline";
  const [cals, setCals] = useState<Calendars | null>(null);
  // undefined：読み込み中、null：いまのカレンダーに見つからない
  const [event, setEventState] = useState<MacEvent | null | undefined>(undefined);
  const current = useRef<MacEvent | null | undefined>(undefined);
  const setEvent = (e: MacEvent | null | undefined) => {
    current.current = e;
    setEventState(e);
  };
  const [copy, setCopy] = useState<{ key: number; event: MacEvent; job?: DraftJob } | null>(null);
  const keepEdits = useRef(true);
  const [tick, setTick] = useState(0);
  const at = Date.parse(link.start ?? "");

  useEffect(() => {
    // ここで直した予定に合わせて結び付けも変えた：読み直さない（打っている途中の中身を残す）
    const now = current.current;
    if (now && now.id === link.id && Date.parse(now.start) === at) return;
    let alive = true;
    setEvent(undefined);
    Promise.all([api.listCalendars(), api.listEventsRange(new Date(at - DAY).toISOString(), new Date(at + DAY).toISOString())]).then(
      ([r, list]) => {
        if (!alive) return;
        setCals({ list: r.calendars.map((c) => (r.colors?.[c.id] ? { ...c, color: r.colors[c.id], baseColor: c.color } : c)), order: r.accountOrder ?? [], primary: r.primary ?? null });
        keepEdits.current = true;
        readAt.current = Date.now();
        setEvent(findLinkedEvent(list, link));
      },
      () => alive && setEvent(null),
    );
    return () => {
      alive = false;
    };
  }, [link.id, link.uid, link.calendarId, at, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  // 開いているあいだに、ほかの画面・Google で予定が変わった：取り込んでから直せるようにする（古い日時などで上書きしない）
  const readAt = useRef(0);
  const reading = useRef(false);
  const again = useRef(false);
  const rebase = useRef<((fresh: MacEvent) => boolean) | null>(null);
  const savedRef = useRef((_e: MacEvent) => {});
  const refresh = async () => {
    const now = current.current;
    if (now === null) return setTick((n) => n + 1); // 見つからなかった予定が、あとから読めるようになった
    if (!now) return;
    if (reading.current) return void (again.current = true); // 読んでいる途中の知らせ：終わったらもう一度読む
    reading.current = true;
    readAt.current = Date.now();
    try {
      const t = Date.parse(now.start);
      let fresh: MacEvent | undefined;
      // 2 回目の幅は、サーバーが 1 回に返す 100 日までに収める
      for (const days of [1, 49]) {
        fresh = (await api.listEventsRange(new Date(t - days * DAY).toISOString(), new Date(t + days * DAY).toISOString())).find((e) => e.id === now.id);
        if (fresh) break;
      }
      // 見つからないだけでは消えたとは限らない（一部のカレンダーだけ読めないことがある）ので、そのまま。保存中なら、保存のあとに読み直す
      if (!fresh || current.current !== now || JSON.stringify(fresh) === JSON.stringify(now)) return;
      if (rebase.current?.(fresh)) savedRef.current(fresh);
    } catch {
      // 読めなければ、いまの表示のまま
    } finally {
      reading.current = false;
      if (again.current) {
        again.current = false;
        void refreshRef.current();
      }
    }
  };
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const now = () => void refreshRef.current();
    const back = () => document.visibilityState === "visible" && Date.now() - readAt.current > 5000 && now();
    const stop = on("calendar_changed", now);
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      stop();
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, []);
  /** しばらく開いたままの予定を触り始めたとき */
  const touched = () => Date.now() - readAt.current > STALE && void refreshRef.current();

  const [recorderDialog, startRecording] = useEventRecorder();
  const saved = (e: MacEvent) => {
    const was = current.current;
    setEvent(e);
    const next = eventLink(e);
    if (was && JSON.stringify(next) === JSON.stringify(eventLink(was))) return;
    api.setMeetingExtra(meetingId, "calendarEvent", next).catch((err) => toast(`予定は保存しましたが、会議との結び付きを更新できませんでした：${errorMessage(err)}`));
  };
  savedRef.current = saved;
  const remove = async () => {
    if (!event) return;
    const plan = await planDelete(event, cals?.list.find((c) => c.id === event.calendarId)?.account);
    if (!plan) return;
    keepEdits.current = false;
    try {
      await api.deleteEvent(event.id, plan.send, plan.scope);
      toast("予定を消しました（会議の記録は残ります）");
      setEvent(null);
      onClose();
    } catch (err) {
      keepEdits.current = true;
      toast(`消せませんでした：${errorMessage(err)}`);
    }
  };
  const duplicate = (e: MacEvent) => {
    const list = cals?.list ?? [];
    const main = list.find((c) => c.id === cals?.primary && c.writable) ?? list.find((c) => c.default && c.writable) ?? list.find((c) => c.writable);
    const draft = copyOfEvent(e, new Date(e.start), list, main);
    if (!draft) return toast("書き込めるカレンダーがありません");
    setCopy({ key: Date.now(), event: draft, job: newDraftJob() });
  };
  const closeCopy = () => {
    setCopy(null);
    onClose();
  };

  // 会議の上に重ねるものは、会議の画面の外に出す（全画面のあいだ、後ろの会議を操作できないようにするため）
  const over = (node: ReactNode) => createPortal(<div className="cal-mint" onFocusCapture={touched}>{node}{recorderDialog}</div>, document.querySelector(".app") ?? document.body);
  const copyPanel = copy && cals && (
    <EventPanel
      key={copy.key}
      event={copy.event}
      job={copy.job}
      calendars={cals.list}
      accountOrder={cals.order}
      meetingId={null}
      anchor={anchor}
      closer={closer}
      onClose={closeCopy}
      onOpenMeeting={nothing}
      onStart={startRecording}
      onSaved={(e) => setCopy((c) => c && { ...c, event: e, job: undefined })}
      onDelete={() => {
        const e = copy.event;
        void planDelete(e, cals.list.find((c) => c.id === e.calendarId)?.account).then(async (plan) => {
          if (!plan) return;
          await api.deleteEvent(e.id, plan.send, plan.scope);
          toast("予定を消しました");
          closeCopy();
        }).catch((err) => toast(`消せませんでした：${errorMessage(err)}`));
      }}
    />
  );
  const panel = event && cals && (
    <EventPanel
      event={event}
      place={place}
      calendars={cals.list}
      accountOrder={cals.order}
      meetingId={meetingId}
      anchor={anchor}
      closer={closer}
      keepEdits={keepEdits}
      recording={recording}
      onClose={onClose}
      onOpenMeeting={nothing}
      onStart={noStart}
      rebase={rebase}
      onPatched={(_id, next) => setEvent({ ...event, ...next })}
      onSaved={(e) => {
        const series = e.recurring && event.recurring && e.id !== event.id;
        if (!series) {
          saved(e);
          return void window.setTimeout(() => void refreshRef.current(), 500);
        }
        // 繰り返しをまとめて直した：ID が変わることがあるので、この回を探し直して結び付ける
        setEvent({ ...e, id: event.id });
        const t = Date.parse(e.start);
        api.listEventsRange(new Date(t - DAY).toISOString(), new Date(t + DAY).toISOString()).then((list) => {
          const now = list.find((x) => x.uid && x.uid === e.uid && Date.parse(x.start) === t) ?? list.find((x) => x.id === event.id);
          if (now) saved(now);
        }, nothing);
      }}
      onDuplicate={duplicate}
      onDelete={() => void remove()}
    />
  );
  const unread = <EventInfo link={link} event={event} />;
  if (!inline) return over(copyPanel || panel || <Plain anchor={anchor} onClose={onClose}>{unread}</Plain>);
  const google = safeHref(event?.htmlLink);
  return (
    <>
      {panel ? (
        <section className="event-edit cal-mint" aria-label="結び付いた予定" onFocusCapture={touched}>
          <div className="sec-head">
            <h3>予定</h3>
            <a className="small" href={dayHash(event!.start)}>カレンダーで見る</a>
            {google && <a className="small" href={google} target="_blank" rel="noreferrer">Google で開く</a>}
          </div>
          {panel}
        </section>
      ) : unread}
      {copyPanel && over(copyPanel)}
    </>
  );
}

/** 読み込み中・予定が見つからないときの小さな窓 */
function Plain({ anchor, onClose, children }: { anchor: DOMRect | null; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Element;
      if (!box.current?.contains(t) && !t.closest("[data-event-toggle]")) close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector("dialog[open]")) return;
      e.preventDefault();
      close.current();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, []);
  const left = Math.max(8, Math.min(anchor?.left ?? 8, window.innerWidth - Math.min(560, window.innerWidth - 16) - 8));
  return (
    <aside ref={box} className="cal-panel card cal-panel-meeting" role="dialog" aria-label="予定の詳細" style={{ left, top: (anchor?.bottom ?? 64) + 8 }}>
      <div className="cal-panel-head">
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-sm btn-icon" aria-label="閉じる" onClick={onClose}>×</button>
      </div>
      {children}
    </aside>
  );
}
