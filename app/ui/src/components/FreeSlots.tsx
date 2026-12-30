// 17.56 空き日程：表示しているカレンダー（すべてのアカウント）の予定を合わせて、空いている時間を
// 「12/08 (火) 10:00-12:00」の形で出す。コピーしてメールなどに貼る。
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import type { BookingLink, BookingSettings, MacCalendar, MacEvent } from "../types";
import { toast } from "./Toast";

const WD = ["日", "月", "火", "水", "木", "金", "土"];
const p2 = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const parseDay = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
};
const toMin = (s: string) => {
  const [h, m] = s.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
};
const hm = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;

export interface FreeOpts {
  from: string; // YYYY-MM-DD
  to: string; // YYYY-MM-DD（この日も含む）
  dayStart: string; // HH:MM
  dayEnd: string; // HH:MM
  minMin: number;
  skipWeekend: boolean;
  skipHoliday: boolean;
}

/** 祝日のカレンダー（名前で見分ける） */
const isHolidayCal = (c?: MacCalendar) => !!c && /祝日|holiday/i.test(`${c.title} ${c.id}`);

/** 空いている時間を数える（予定あり・断っていない・時刻つきの予定と、「予定あり」の終日の予定をふさがっているとみなす） */
export function freeSlots(events: MacEvent[], calendars: MacCalendar[], hidden: Set<string>, o: FreeOpts, now = new Date()): { start: Date; end: Date }[] {
  const cal = new Map(calendars.map((c) => [c.id, c]));
  const shown = events.filter((e) => !hidden.has(e.calendarId));
  const holidays = new Set<string>();
  for (const e of shown) if (e.allDay && isHolidayCal(cal.get(e.calendarId))) for (let d = new Date(e.start); d < new Date(e.end); d.setDate(d.getDate() + 1)) holidays.add(dayKey(d));
  // 同じ予定（ほかのアカウント・Mac のカレンダーにも入っている会議など）は、カレンダーの表と同じく 1 つとみなす。
  // どれか 1 つでも「空き」・「不参加」にしてあれば、ふさがっていない（以前は、ほかの写しが「予定あり」のままだとふさがっていた）
  const key = (e: MacEvent) => `${e.uid || e.title}\u0000${e.start}\u0000${e.end}`;
  const freed = new Set(shown.filter((e) => e.busy === false || e.myResponse === "declined").map(key));
  // 24 時間以上続く時刻つきの予定（出張・数日の会議など）は、カレンダーの表と同じく終日の予定として扱う：
  // 「予定あり」の終日と同じにはせず、ふさがっていないとみなす（以前は、その間の日がまるごとふさがっていた）
  const long = (e: MacEvent) => !e.allDay && new Date(e.end).getTime() - new Date(e.start).getTime() >= 24 * 3600000;
  const busy = shown
    .filter((e) => !freed.has(key(e)) && !isHolidayCal(cal.get(e.calendarId)) && !long(e) && (!e.allDay || e.busy === true))
    .map((e) => ({ s: new Date(e.start).getTime(), e: new Date(e.end).getTime() }))
    .filter((x) => x.e > x.s)
    .sort((a, b) => a.s - b.s);
  const out: { start: Date; end: Date }[] = [];
  const last = parseDay(o.to);
  const a = toMin(o.dayStart);
  const b = toMin(o.dayEnd);
  if (b <= a) return out;
  // 今より前は出さない（15 分単位に切り上げる）
  const nowUp = Math.ceil(now.getTime() / (15 * 60000)) * 15 * 60000;
  for (let d = parseDay(o.from); d <= last; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
    const wd = d.getDay();
    if (o.skipWeekend && (wd === 0 || wd === 6)) continue;
    if (o.skipHoliday && holidays.has(dayKey(d))) continue;
    let s = Math.max(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, a).getTime(), nowUp);
    const end = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, b).getTime();
    for (const x of busy) {
      if (x.e <= s) continue;
      if (x.s >= end) break;
      if (x.s - s >= o.minMin * 60000) out.push({ start: new Date(s), end: new Date(x.s) });
      s = Math.max(s, x.e);
      if (s >= end) break;
    }
    if (end - s >= o.minMin * 60000) out.push({ start: new Date(s), end: new Date(end) });
  }
  return out;
}

export const formatSlot = (x: { start: Date; end: Date }) =>
  `${p2(x.start.getMonth() + 1)}/${p2(x.start.getDate())} (${WD[x.start.getDay()]}) ${hm(x.start)}-${hm(x.end)}`;

// v2：初めの時間帯を 9:00〜20:00 にした（前の版で覚えた 10:00〜18:00 を引き継がない）
const KEY = "myrec.freeSlots.v2";
type Saved = Pick<FreeOpts, "dayStart" | "dayEnd" | "minMin" | "skipWeekend" | "skipHoliday">;
const DEFAULTS: Saved = { dayStart: "09:00", dayEnd: "20:00", minMin: 60, skipWeekend: true, skipHoliday: true };
function loadSaved(): Saved {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch {
    return DEFAULTS;
  }
}

export function FreeSlotsDialog({ calendars, hidden, primary, onClose }: { calendars: MacCalendar[]; hidden: Set<string>; primary?: string | null; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  // 初めは明日から 2 週間（14 日）
  const [period, setPeriod] = useState(() => {
    const t = new Date();
    return { from: dayKey(new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1)), to: dayKey(new Date(t.getFullYear(), t.getMonth(), t.getDate() + 14)) };
  });
  const [opts, setOpts] = useState<Saved>(loadSaved);
  const [events, setEvents] = useState<MacEvent[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(opts));
    } catch {
      /* */
    }
  }, [opts]);
  // 選んだ期間の予定を読む（表に出ている期間の外も選べる）
  useEffect(() => {
    if (!period.from || !period.to || period.to < period.from) return;
    let alive = true;
    setEvents(null);
    setErr(null);
    const f = parseDay(period.from);
    const t = parseDay(period.to);
    t.setDate(t.getDate() + 1);
    api.listEventsRange(f.toISOString(), t.toISOString()).then(
      (l) => alive && setEvents(l),
      (e) => alive && setErr(errorMessage(e)),
    );
    return () => {
      alive = false;
    };
  }, [period.from, period.to]);
  const slots = useMemo(() => (events ? freeSlots(events, calendars, hidden, { ...period, ...opts }) : []), [events, calendars, hidden, period, opts]);
  const text = slots.map(formatSlot).join("\n");
  const accounts = useMemo(() => [...new Set(calendars.filter((c) => !hidden.has(c.id) && !isHolidayCal(c)).map((c) => c.account || c.title))], [calendars, hidden]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`空き日程を ${slots.length} 件コピーしました`);
    } catch (e) {
      toast(`コピーできませんでした：${errorMessage(e)}`);
    }
  };
  const set = <K extends keyof Saved>(k: K, v: Saved[K]) => setOpts((o) => ({ ...o, [k]: v }));
  return (
    <dialog
      ref={ref}
      className="confirm free-slots"
      aria-labelledby="free-slots-title"
      onCancel={(e) => (e.preventDefault(), onClose())}
      onClick={(e) => e.target === ref.current && onClose()}
    >
      <h2 id="free-slots-title">空き日程</h2>
      <p className="muted small free-accounts">
        表示中の {accounts.length} 個のカレンダーの予定を合わせて探します{accounts.length ? `（${accounts.join("・")}）` : ""}。「空き」の予定・断った予定・終日や 24 時間以上続く予定は、ふさがっていないとみなします（「予定あり」にした終日の予定は除く）。
      </p>
      <div className="free-form">
        <label className="free-field">
          <span>期間</span>
          <span className="free-pair">
            <input className="input" type="date" value={period.from} onChange={(e) => setPeriod((p) => ({ ...p, from: e.target.value }))} aria-label="期間の始まり" />
            〜
            <input className="input" type="date" value={period.to} onChange={(e) => setPeriod((p) => ({ ...p, to: e.target.value }))} aria-label="期間の終わり" />
          </span>
        </label>
        <label className="free-field">
          <span>時間帯</span>
          <span className="free-pair">
            <input className="input" type="time" step={900} value={opts.dayStart} onChange={(e) => set("dayStart", e.target.value)} aria-label="時間帯の始まり" />
            〜
            <input className="input" type="time" step={900} value={opts.dayEnd} onChange={(e) => set("dayEnd", e.target.value)} aria-label="時間帯の終わり" />
          </span>
        </label>
        <label className="free-field">
          <span>最短の長さ</span>
          <select className="input" value={opts.minMin} onChange={(e) => set("minMin", Number(e.target.value))}>
            {[15, 30, 45, 60, 90, 120, 180].map((m) => (
              <option key={m} value={m}>
                {m < 60 ? `${m}分` : m % 60 ? `${Math.floor(m / 60)}時間${m % 60}分` : `${m / 60}時間`}
              </option>
            ))}
          </select>
        </label>
        <div className="free-checks">
          <label>
            <input type="checkbox" checked={opts.skipWeekend} onChange={(e) => set("skipWeekend", e.target.checked)} /> 土日を除く
          </label>
          <label>
            <input type="checkbox" checked={opts.skipHoliday} onChange={(e) => set("skipHoliday", e.target.checked)} /> 祝日を除く
          </label>
        </div>
      </div>
      {err ? (
        <p className="error-text">予定を読めませんでした：{err}</p>
      ) : events === null ? (
        <p className="muted small">予定を読んでいます…</p>
      ) : period.to < period.from ? (
        <p className="muted small">期間の終わりを、始まりより後にしてください</p>
      ) : (
        <textarea className="input free-out" readOnly value={text || "この条件では空きがありません"} rows={Math.min(12, Math.max(3, slots.length))} style={{ height: Math.min(12, Math.max(3, slots.length)) * 22 + 22 }} aria-label="空き日程" />
      )}
      <BookingSection calendars={calendars} primary={primary ?? null} period={period} opts={opts} />
      <div className="dialog-actions">
        <button type="button" className="btn btn-md" onClick={onClose}>
          閉じる
        </button>
        <button type="button" className="btn btn-md btn-primary" onClick={copy} disabled={!slots.length}>
          テキストでコピー（{slots.length}件）
        </button>
      </div>
    </dialog>
  );
}

// ---- 17.65 日程調整リンク ----

const DURATIONS = [15, 30, 45, 60, 90, 120];
const BUFFERS = [0, 5, 10, 15, 30];
const durLabel = (m: number) => (m < 60 ? `${m}分` : m % 60 ? `${Math.floor(m / 60)}時間${m % 60}分` : `${m / 60}時間`);
type Draft = Pick<BookingSettings, "title" | "durationMin" | "bufferMin" | "meet" | "calendarId">;

/** 上の条件（期間の終わり・時間帯・土日・祝日）で、外の人が予約できるリンクを作る。空き枠はつないだ Google のカレンダーすべてで数える */
export function BookingSection({ calendars, primary, period, opts }: { calendars: MacCalendar[]; primary: string | null; period: { from: string; to: string }; opts: Saved }) {
  const targets = useMemo(() => calendars.filter((c) => c.source === "google" && c.writable), [calendars]);
  const fallback = targets.find((c) => c.id === primary)?.id ?? targets.find((c) => c.default)?.id ?? targets[0]?.id ?? "";
  const [link, setLink] = useState<BookingLink | null | undefined>(undefined);
  const [draft, setDraft] = useState<Draft>({ title: "", durationMin: 30, bufferMin: 0, meet: true, calendarId: fallback });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  useEffect(() => {
    let alive = true;
    api.getBookingLink().then(
      (l) => {
        if (!alive) return;
        setLink(l);
        if (l) setDraft({ title: l.title, durationMin: l.durationMin, bufferMin: l.bufferMin, meet: l.meet, calendarId: l.calendarId });
      },
      (e) => alive && (setLink(null), setErr(errorMessage(e))),
    );
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    // 選んでいたカレンダーが今の一覧にない（Google をつなぎ直した等）ときも、選べるものにする（古い ID のまま保存すると断られる）
    if (fallback && (!draft.calendarId || (targets.length && !targets.some((c) => c.id === draft.calendarId)))) setDraft((d) => ({ ...d, calendarId: fallback }));
  }, [fallback, draft.calendarId, targets]);
  // リンクは毎日「明日から N 日」で数え直す。N は上の期間の終わりまで
  const t = new Date();
  const tomorrow = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1);
  const days = Math.min(60, Math.max(1, Math.round((parseDay(period.to).getTime() - tomorrow.getTime()) / 86400000) + 1));
  // サーバーは 15 分きざみの時刻だけ受け取る（手で「09:10」と打てるので、始まりは切り下げ・終わりは切り上げ）
  const q15 = (hm: string, up: boolean) => {
    const m = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
    const r = Math.min(23 * 60 + 45, (up ? Math.ceil(m / 15) : Math.floor(m / 15)) * 15);
    return `${String(Math.floor(r / 60)).padStart(2, "0")}:${String(r % 60).padStart(2, "0")}`;
  };
  const settings = (): BookingSettings => ({ ...draft, title: draft.title.trim(), days, dayStart: q15(opts.dayStart, false), dayEnd: q15(opts.dayEnd, true), skipWeekend: opts.skipWeekend, skipHoliday: opts.skipHoliday, tzOffsetMin: -new Date().getTimezoneOffset() });
  const run = async (fn: () => Promise<BookingLink | null>, done: string) => {
    setBusy(true);
    setErr(null);
    try {
      setLink(await fn());
      toast(done);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
      setConfirmStop(false);
    }
  };
  const save = () => {
    if (!draft.title.trim()) return setErr("相手に見せる名前を入れてください");
    if (!draft.calendarId) return setErr("予定を入れるカレンダーを選んでください");
    void run(() => api.saveBookingLink(settings()), link ? "日程調整リンクを、この条件に変えました" : "日程調整リンクを作りました");
  };
  const copyLink = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      toast("日程調整リンクをコピーしました");
    } catch (e) {
      toast(`コピーできませんでした：${errorMessage(e)}`);
    }
  };
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const accountsOf = [...new Set(targets.map((c) => c.account))];
  return (
    <section className="booking" aria-labelledby="booking-title">
      <h3 id="booking-title">日程調整リンク</h3>
      {link === undefined ? (
        <p className="muted small">読んでいます…</p>
      ) : !targets.length ? (
        <p className="muted small">{err ?? "Google カレンダーを myrec につなぐと、外の人が空き枠から予約できるリンクを作れます。「表示するカレンダー」から「Google アカウントをつなぐ」を選んでください。"}</p>
      ) : (
        <>
          <p className="muted small booking-note">
            相手はログインなしで、空いている開始時刻だけを見て予約できます（予定の中身は見えません）。空き枠は、つないだ Google のカレンダーすべてで数えます。期間は毎日「明日から {days} 日」、時間帯・土日・祝日は上の条件を使います。
          </p>
          {link?.problem && (
            <p className="booking-problem" role="alert">
              {link.problem}
            </p>
          )}
          {link && (
            <div className="booking-url">
              <input className="input" readOnly value={link.url} aria-label="日程調整リンク" onFocus={(e) => e.currentTarget.select()} />
              <button type="button" className="btn btn-sm" onClick={copyLink}>
                コピー
              </button>
            </div>
          )}
          <div className="free-form">
            <label className="free-field">
              <span>予定を入れる</span>
              <select className="input" value={draft.calendarId} onChange={(e) => set("calendarId", e.target.value)}>
                {accountsOf.map((a) => (
                  <optgroup key={a} label={a}>
                    {targets
                      .filter((c) => c.account === a)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.title}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <label className="free-field">
              <span>相手に見せる名前</span>
              <input className="input" maxLength={60} value={draft.title} placeholder="〇〇との打ち合わせ" onChange={(e) => set("title", e.target.value)} />
            </label>
            <label className="free-field">
              <span>長さ</span>
              <select className="input" value={draft.durationMin} onChange={(e) => set("durationMin", Number(e.target.value))}>
                {DURATIONS.map((m) => (
                  <option key={m} value={m}>
                    {durLabel(m)}
                  </option>
                ))}
              </select>
            </label>
            <label className="free-field">
              <span>前後にあける</span>
              <select className="input" value={draft.bufferMin} onChange={(e) => set("bufferMin", Number(e.target.value))}>
                {BUFFERS.map((m) => (
                  <option key={m} value={m}>
                    {m ? `${m}分` : "あけない"}
                  </option>
                ))}
              </select>
            </label>
            <div className="free-checks">
              <label>
                <input type="checkbox" checked={draft.meet} onChange={(e) => set("meet", e.target.checked)} /> Google Meet をつける
              </label>
            </div>
          </div>
          {err && <p className="error-text">{err}</p>}
          <div className="booking-actions">
            {link &&
              (confirmStop ? (
                <>
                  <span className="muted small">止めると、このリンクは二度と開けません</span>
                  <button type="button" className="btn btn-sm" onClick={() => setConfirmStop(false)} disabled={busy}>
                    やめる
                  </button>
                  <button type="button" className="btn btn-sm btn-danger" onClick={() => void run(() => api.revokeBookingLink(), "日程調整リンクを止めました")} disabled={busy}>
                    止める
                  </button>
                </>
              ) : (
                <button type="button" className="btn btn-sm" onClick={() => setConfirmStop(true)} disabled={busy}>
                  リンクを止める
                </button>
              ))}
            {!confirmStop && (
              <button type="button" className="btn btn-sm" onClick={save} disabled={busy}>
                {link ? "この条件に変える" : "リンクを作る"}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
