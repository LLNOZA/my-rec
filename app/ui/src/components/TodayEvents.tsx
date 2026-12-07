import { JoinChooser } from "./JoinChooser";
import { useEffect, useState } from "react";
import { api, errorMessage, isWeb, on } from "../api";
import type { CalendarEvent } from "../types";
import { hm, isMeet, joinAccount, joinUrl } from "../format";
import { href, navigate } from "../router";
import { Sparkle } from "./Sparkle";
import { EventPrep } from "./Prep";

/** 開始までの分（過ぎていれば 0 以下） */
const minutesUntil = (iso: string) => Math.ceil((new Date(iso).getTime() - Date.now()) / 60_000);

function when(e: CalendarEvent): { text: string; live: boolean } | null {
  const now = Date.now();
  if (new Date(e.start).getTime() <= now && now < new Date(e.end).getTime()) return { text: "進行中", live: true };
  const m = minutesUntil(e.start);
  if (m > 0 && m < 60) return { text: `${m}分後`, live: false };
  return null;
}

/** ホームの「今日の予定」。calendarEnabled が OFF なら設定への案内を1行だけ出す */
export function TodayEvents({ enabled }: { enabled: boolean | null }) {
  const [events, setEvents] = useState<CalendarEvent[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prepFor, setPrepFor] = useState<string | null>(null);
  // 17.40 カレンダー → アカウント（Meet に、その予定のアカウントで入る）
  const [accountOf, setAccountOf] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!enabled) return;
    api.listCalendars().then((r) => setAccountOf(Object.fromEntries(r.calendars.map((c) => [c.id, c.account]))), () => {});
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = () =>
      api.listUpcomingEvents().then(
        (l) => alive && setEvents([...l].sort((a, b) => (a.start < b.start ? -1 : 1))),
        (e) => alive && setError(`予定を読み込めませんでした：${errorMessage(e)}`),
      );
    void load();
    const t = window.setInterval(load, 60_000);
    const un = on("meeting_changed", () => void load());
    return () => {
      alive = false;
      clearInterval(t);
      un();
    };
  }, [enabled]);

  if (enabled === null) return null;
  if (!enabled) {
    return (
      <p className="hint today-off">
        <a href={href({ name: "settings" })}>設定</a>でカレンダー連携をオンにすると、今日の予定から会議を始められます。
      </p>
    );
  }

  const start = async (e: CalendarEvent, bot: boolean) => {
    setBusy(`${e.id}:${bot ? "bot" : "tr"}`);
    setError(null);
    try {
      const m = await api.startFromEvent(e.id, !bot, bot);
      navigate({ name: "meeting", id: m.id });
    } catch (err) {
      setError(`${bot ? "録音ボットを呼べませんでした" : "文字起こしを開始できませんでした"}：${errorMessage(err)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-labelledby="today-h" className="today">
      <h2 id="today-h" className="h2">
        今日の予定
      </h2>
      <div className="card">
        {events === null ? (
          <p className="empty">読み込んでいます…</p>
        ) : events.length === 0 ? (
          <p className="empty">この先12時間の予定はありません</p>
        ) : (
          <ul className="events">
            {events.map((e) => {
              const w = when(e);
              const noUrl = !e.url;
              const joinAs = isMeet(e.url) ? joinAccount(undefined, e.calendarId ? accountOf[e.calendarId] : null) : null;
              return (
                <li key={e.id} className="event-row">
                  <span className="event-time mono">
                    {hm(e.start)}–{hm(e.end)}
                  </span>
                  <span className="event-main">
                    <span className="event-title">{e.title}</span>
                    <span className="event-meta">
                      {w && <span className={`badge ${w.live ? "badge-live" : "badge-on"}`}>{w.text}</span>}
                      {e.url && <span className="badge badge-tag">URL あり</span>}
                      {e.calendar && <span className="muted small">{e.calendar}</span>}
                    </span>
                  </span>
                  <span className="event-actions">
                    {e.url && (
                      <JoinChooser className={`btn btn-sm${w?.live ? " btn-primary" : " btn-secondary"}`} href={joinUrl(e.url, joinAs)} title={joinAs ? `${joinAs} で入る` : e.url} onRecord={isWeb ? undefined : (bot) => void start(e, bot)}>
                        参加する
                      </JoinChooser>
                    )}
                    <button type="button" className="btn btn-sm" aria-expanded={prepFor === e.id} onClick={() => setPrepFor((x) => (x === e.id ? null : e.id))} title="会議の前に、議題と前提条件を書く">
                      議題・前提
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={busy !== null}
                      onClick={() => start(e, false)}
                    >
                      <Sparkle size={12} />
                      {busy === `${e.id}:tr` ? "開始しています…" : "文字起こしを開始"}
                    </button>
                    {/* 無効なボタンは title を出さない環境があるので外側にも付ける */}
                    <span title={noUrl ? "この予定には会議URLがありません" : undefined}>
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={busy !== null || noUrl}
                        aria-describedby={noUrl ? `nourl-${e.id}` : undefined}
                        onClick={() => start(e, true)}
                      >
                        {busy === `${e.id}:bot` ? "呼んでいます…" : "ボットを呼ぶ"}
                      </button>
                      {noUrl && (
                        <span id={`nourl-${e.id}`} className="sr-only">
                          この予定には会議URLがありません
                        </span>
                      )}
                    </span>
                  </span>
                  {prepFor === e.id && (
                    <div className="event-prep-wrap">
                      <EventPrep event={e} onClose={() => setPrepFor(null)} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {error && (
        <p className="error-text" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
    </section>
  );
}
