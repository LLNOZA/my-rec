// 17.16 カレンダー：Mac の「カレンダー」につないだアカウント（Google など。ドメインはばらばらでよい）のカレンダーを、
// カレンダーの一覧で出す・隠す（アカウントごとにまとめて切り替えられる）。予定を押すと右に詳細が出て、直す・消す・参加・記録ができる。
import { GuestInput } from "./GuestInput";
import { JoinActions } from "./JoinChooser";
import { copyEventShare } from "./copyEventShare";
import { locationHref } from "../eventShare";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { api, errorMessage, isWeb, on } from "../api";
import type { CalendarItem, CalendarLink, GoogleAccount, MacCalendar, MacEvent, Meeting, RepeatScope, SendUpdates } from "../types";
import { EventLinks } from "./EventLinks";
import { EventPrep } from "./Prep";
import { toast } from "./Toast";
import { draftPlan, mergeSaved, type DraftJob } from "../eventDraft";
import { isMeet, joinAccount, joinUrl, safeHref } from "../format";
import { isImeEnter } from "../ime";
import { askConfirm } from "./askConfirm";
import { Pop } from "./usePopup";
import { notesToHtml, notesToPlain, RichNotes } from "./RichNotes";
import "./event-inline.css";

/** 17.57 置く説明：Google は HTML のまま、Mac は文にする */
const notesOut = (html: string, google: boolean) => (google ? html : notesToPlain(html));

const p2 = (n: number) => String(n).padStart(2, "0");
const WD_MON = ["月", "火", "水", "木", "金", "土", "日"];
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dayKey = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;

export interface MacState {
  /** 17.27 カレンダーの一覧と、表示している期間の予定を読み終えた */
  loaded: boolean;
  /** 表示期間を移動した直後。読み終わるまではリストをさらに過去へ伸ばさない。 */
  loading: boolean;
  /** null：読み込み中、または使えない（reason） */
  calendars: MacCalendar[] | null;
  /** 17.17 Google と直接つないだアカウント */
  google: { accounts: GoogleAccount[]; errors: { account: string; message: string }[]; configured: boolean };
  /** Mac の「カレンダー」が使えない理由（Google だけ使っているとき） */
  macReason: string | null;
  /** メインのカレンダー（同じ予定をまとめるとき優先・新しい予定を作るところ） */
  primary: string | null;
  setPrimary: (id: string | null) => void;
  /** カレンダーの一覧のアカウントの並び（accountId の順） */
  accountOrder: string[];
  setAccountOrder: (ids: string[]) => void;
  /** 書いた予定を、読み直しを待たずに画面へ（動かす・伸ばす・直す・消す） */
  patchEvent: (id: string, next: Partial<MacEvent> | null) => void;
  /** 作った・直した予定を、読み直しを待たずに表へ置く（なければ足す） */
  upsertEvent: (ev: MacEvent) => void;
  hidden: Set<string>;
  events: MacEvent[];
  reason: string | null;
  setHidden: (ids: Set<string>) => void;
  /** 変えた色（カレンダー ID → "#rrggbb"。"myrec" は myrec の記録）。calendars の color にはもう当ててある */
  colors: Record<string, string>;
  /** 色を変える（null で元の色に戻す） */
  setColor: (id: string, color: string | null) => void;
  reload: () => void;
}

/**
 * 読んだ期間の予定を覚えておく（週を移ったとき、すぐ出す）。表の前後の期間も裏で先に読んでおく。
 * 予定が変わったら（calendar_changed・保存・消す）捨てる。
 */
type RangeCache<T> = {
  /** 週の初め（ISO）→ その週にかかるもの */
  weeks: Map<string, { at: number; data: T[] }>;
  span: (x: T) => [number, number];
  key: (x: T) => string;
};
const FRESH_MS = 60_000;
const MAX_WEEKS = 40;
/**
 * 読んだ予定を「週」ごとに覚える。表の期間（週は 4 週、月は 6 週）は週にそろっているので、
 * 1 週・1 か月動いても、覚えている週を組み合わせてすぐ出せる（0.1.57 まで、期間ごとに覚えていたので前後へ動くとほぼ当たらなかった）
 */
export function rangeCache<T>(span: (x: T) => [number, number], key: (x: T) => string): RangeCache<T> {
  return { weeks: new Map(), span, key };
}
function weekStarts(from: Date, to: Date): Date[] {
  const out: Date[] = [];
  for (let d = new Date(from.getTime()); d < to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7)) out.push(d);
  return out;
}
/** 期間の週をすべて覚えていれば、まとめて返す（fresh：どの週も読んでから 1 分以内） */
export function cacheGet<T>(c: RangeCache<T>, from: Date, to: Date): { data: T[]; fresh: boolean } | null {
  const seen = new Set<string>();
  const data: T[] = [];
  let fresh = true;
  for (const w of weekStarts(from, to)) {
    const e = c.weeks.get(w.toISOString());
    if (!e) return null;
    if (Date.now() - e.at >= FRESH_MS) fresh = false;
    for (const x of e.data) {
      const k = c.key(x);
      if (seen.has(k)) continue;
      seen.add(k);
      data.push(x);
    }
  }
  data.sort((a, b) => c.span(a)[0] - c.span(b)[0]);
  return { data, fresh };
}
/** 読んだ期間のものを、週ごとに分けて覚える */
export function cachePut<T>(c: RangeCache<T>, from: Date, to: Date, list: T[]) {
  const at = Date.now();
  for (const w of weekStarts(from, to)) {
    const ws = w.getTime();
    const we = new Date(w.getFullYear(), w.getMonth(), w.getDate() + 7).getTime();
    const data = list.filter((x) => {
      const [s, e] = c.span(x);
      return s < we && (e > ws || (s >= ws && e <= s));
    });
    const k = w.toISOString();
    c.weeks.delete(k);
    c.weeks.set(k, { at, data });
  }
  // 古いものから捨てる
  while (c.weeks.size > MAX_WEEKS) c.weeks.delete(c.weeks.keys().next().value!);
}
const evSpan = (e: MacEvent): [number, number] => [Date.parse(e.start), Date.parse(e.end)];
export const macEventsCache = rangeCache<MacEvent>(evSpan, (e) => `${e.id}|${e.start}`);
/** カレンダーの一覧（最後に読んだもの）。開き直したとき、すぐ出す */
let lastCalendars: Awaited<ReturnType<typeof api.listCalendars>> | null = null;
/** Google のつなぎをブラウザで始めた時刻。戻ってきたら、一覧ごと読み直す */
let googleConnectAt = 0;
/** 前後の期間（表と同じ長さ）を、覚えていない・古い週があるときだけ裏で読む */
export function prefetchAround<T>(cache: RangeCache<T>, from: Date, to: Date, load: (f: Date, t: Date) => Promise<T[]>) {
  const len = to.getTime() - from.getTime();
  for (const f of [new Date(from.getTime() - len), new Date(to.getTime())]) {
    const t = new Date(f.getTime() + len);
    const hit = cacheGet(cache, f, t);
    if (hit?.fresh) continue;
    load(f, t).then(
      (d) => cachePut(cache, f, t, d),
      () => {},
    );
  }
}

/** 表示している期間の予定と、カレンダーの一覧 */
export function useMacCalendar(from: Date, to: Date, enabled: boolean, paged = false): MacState {
  const lc = lastCalendars;
  const [rawCalendars, setCalendars] = useState<MacCalendar[] | null>(lc?.calendars ?? null);
  const [colors, setColorsState] = useState<Record<string, string>>(lc?.colors ?? {});
  // 色を変えたカレンダーは、ここで色を差し替える（表・一覧・詳細・ホバーがみな同じ色になる）
  const calendars = useMemo(
    () => rawCalendars?.map((c) => (colors[c.id] ? { ...c, color: colors[c.id], baseColor: c.color } : c)) ?? null,
    [rawCalendars, colors],
  );
  // 色を変えた回数。変える前に頼んだ読み直しの答えで、変えた色を古い値に戻さない
  const colorSeq = useRef(0);
  const [google, setGoogle] = useState<MacState["google"]>(lc?.google ?? { accounts: [], errors: [], configured: false });
  const [macReason, setMacReason] = useState<string | null>(lc?.macReason ?? null);
  const [primary, setPrimaryState] = useState<string | null>(lc?.primary ?? null);
  const [accountOrder, setOrderState] = useState<string[]>(lc?.accountOrder ?? []);
  const [hidden, setHiddenState] = useState<Set<string>>(new Set(lc?.hidden ?? []));
  const [events, setEvents] = useState<MacEvent[]>([]);
  const [reason, setReason] = useState<string | null>(null);
  // 17.27 予定を読み終えた期間（読み終えるまで表を出さない。先に記録だけの表が一瞬出ないように）
  const [eventsKey, setEventsKey] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const listRange = useRef<{ from: Date; to: Date; tick: number } | null>(null);
  // メインを変えた回数。変える前に頼んだ読み直しの答えで、変えたメインを古い値に戻さない
  const primarySeq = useRef(0);
  useEffect(
    () =>
      on("calendar_changed", () => {
        macEventsCache.weeks.clear();
        setTick((t) => t + 1);
      }),
    [],
  );
  // Google のつなぎはブラウザで行うので、myrec に戻ってきたら読み直す。
  // ほかのアプリから戻るたびに全部読み直していたので、つなぎ中でなければ 2 分に 1 回まで（予定は 1 分以内に読んでいれば読まない）
  const focusAt = useRef(Date.now());
  useEffect(() => {
    const f = () => {
      const now = Date.now();
      if (googleConnectAt && now - googleConnectAt < 15 * 60_000) {
        googleConnectAt = 0;
        macEventsCache.weeks.clear();
      } else if (now - focusAt.current < 2 * 60_000) return;
      focusAt.current = now;
      setTick((t) => t + 1);
    };
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  }, []);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const seq0 = primarySeq.current;
    const cseq0 = colorSeq.current;
    api.listCalendars().then(
      (r) => {
        const prev = lastCalendars;
        lastCalendars = primarySeq.current === seq0 ? r : { ...r, primary: prev?.primary ?? r.primary };
        if (colorSeq.current !== cseq0) lastCalendars = { ...lastCalendars, colors: prev?.colors ?? r.colors };
        if (!alive) return;
        setCalendars(r.calendars);
        setHiddenState(new Set(r.hidden));
        if (colorSeq.current === cseq0) setColorsState(r.colors ?? {});
        setGoogle(r.google ?? { accounts: [], errors: [], configured: false });
        setMacReason(r.macReason ?? null);
        if (primarySeq.current === seq0) setPrimaryState(r.primary ?? null);
        setOrderState(r.accountOrder ?? []);
        setReason(null);
      },
      (e) => alive && (setCalendars(null), setReason(errorMessage(e))),
    );
    return () => {
      alive = false;
    };
  }, [enabled, tick]);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const key = `${from.toISOString()}|${to.toISOString()}`;
    const load = (f: Date, t: Date) => api.listEventsRange(f.toISOString(), t.toISOString());
    if (paged) {
      // リストでは過去へ伸ばした分だけを読む。予定が変わったら表示期間を読み直す。
      // Google の一度の取得は100日まで。複数の期間にかかる予定は同じ回を重複させない。
      const prev = listRange.current;
      const append = prev && prev.tick === tick && +prev.to === +to && prev.from > from;
      const end = append ? prev.from : to;
      const read = async () => {
        const rows = new Map<string, MacEvent>();
        for (let f = from; alive && f < end; f = addDays(f, 84)) {
          const t = new Date(Math.min(+addDays(f, 84), +end));
          for (const ev of await load(f, t)) rows.set(macEventsCache.key(ev), ev);
        }
        if (!alive) return;
        listRange.current = { from, to, tick };
        setEvents((cur) => {
          const unique = new Map(rows);
          if (append) for (const ev of cur) unique.set(macEventsCache.key(ev), ev);
          return [...unique.values()];
        });
        setEventsKey(key);
      };
      void read().catch((e) => {
        if (!alive) return;
        if (!append) setEvents([]);
        setEventsKey(key);
        toast(`予定を読めませんでした：${errorMessage(e).replace(/^calendar_(off|denied): /, "")}`);
      });
      return () => { alive = false; };
    }
    listRange.current = null;
    // 覚えていれば、すぐ出す。1 分以内に読んだものなら読み直さない（古ければ読み直して差し替える）
    const hit = cacheGet(macEventsCache, from, to);
    if (hit) {
      setEvents(hit.data);
      setEventsKey(key);
      if (hit.fresh) {
        prefetchAround(macEventsCache, from, to, load);
        return;
      }
    }
    load(from, to).then(
      (l) => {
        cachePut(macEventsCache, from, to, l);
        if (!alive) return;
        setEvents(l);
        setEventsKey(key);
        // 前の週・次の週も裏で読んでおく
        prefetchAround(macEventsCache, from, to, load);
      },
      (e) => {
        if (!alive) return;
        setEvents([]);
        setEventsKey(key);
        // 黙って空にしない（0.1.20 まで、日時の形が合わずに空のままだった）
        toast(`予定を読めませんでした：${errorMessage(e).replace(/^calendar_(off|denied): /, "")}`);
      },
    );
    return () => {
      alive = false;
    };
  }, [enabled, from.getTime(), to.getTime(), tick, paged]); // eslint-disable-line react-hooks/exhaustive-deps
  const setHidden = (ids: Set<string>) => {
    setHiddenState(ids);
    api.setHiddenCalendars([...ids]).catch((e) => toast(`保存できませんでした：${errorMessage(e)}`));
  };
  const setColor = (id: string, color: string | null) => {
    colorSeq.current++;
    const next = { ...colors };
    if (color) next[id] = color.toLowerCase();
    else delete next[id];
    setColorsState(next);
    if (lastCalendars) lastCalendars = { ...lastCalendars, colors: next };
    api.setCalendarColor(id, color).catch((e) => toast(`保存できませんでした：${errorMessage(e)}`));
  };
  const setPrimary = (id: string | null) => {
    primarySeq.current++;
    setPrimaryState(id);
    if (lastCalendars) lastCalendars = { ...lastCalendars, primary: id };
    api.setPrimaryCalendar(id).catch((e) => toast(`保存できませんでした：${errorMessage(e)}`));
  };
  const setAccountOrder = (ids: string[]) => {
    setOrderState(ids);
    api.setAccountOrder(ids).catch((e) => toast(`保存できませんでした：${errorMessage(e)}`));
  };
  const patchEvent = (id: string, next: Partial<MacEvent> | null) => {
    // 覚えている前後の週は、読み直すまで古い：捨てる
    macEventsCache.weeks.clear();
    patchEventNow(id, next);
  };
  const upsertEvent = (ev: MacEvent) => {
    macEventsCache.weeks.clear();
    setEvents((l) => (l.some((x) => x.id === ev.id) ? l.map((x) => (x.id === ev.id ? ev : x)) : [...l, ev]));
  };
  const patchEventNow = (id: string, next: Partial<MacEvent> | null) => setEvents((l) => (next === null ? l.filter((x) => x.id !== id) : l.map((x) => (x.id === id ? { ...x, ...next } : x))));
  // いちど読み終えたら、期間を移っても表を消さない（横スクロールで次の期間へ移るとき、読み込み中の表示を挟まない）
  const everLoaded = useRef(false);
  if ((calendars !== null || reason !== null) && eventsKey === `${from.toISOString()}|${to.toISOString()}`) everLoaded.current = true;
  const loaded = !enabled || everLoaded.current;
  const loading = enabled && eventsKey !== `${from.toISOString()}|${to.toISOString()}`;
  return { loaded, loading, calendars, google, macReason, primary, setPrimary, accountOrder, setAccountOrder, patchEvent, upsertEvent, hidden, events, reason, setHidden, colors, setColor, reload: () => (macEventsCache.weeks.clear(), setTick((t) => t + 1)) };
}

/** カレンダーの色を選ぶ（Google カレンダー・Notion と同じく、決まった色から選ぶか、好きな色を選ぶ） */
export const CAL_COLORS: { color: string; name: string }[] = [
  { color: "#d50000", name: "赤" },
  { color: "#e67c73", name: "ピンク" },
  { color: "#f4511e", name: "オレンジ" },
  { color: "#f6bf26", name: "黄" },
  { color: "#33b679", name: "黄緑" },
  { color: "#0b8043", name: "緑" },
  { color: "#039be5", name: "水色" },
  { color: "#3f51b5", name: "青" },
  { color: "#7986cb", name: "藤色" },
  { color: "#8e24aa", name: "紫" },
  { color: "#795548", name: "茶" },
  { color: "#616161", name: "灰" },
];

/** 17.53 予定の色：Google カレンダーの予定と同じ 11 色（Google の予定は、この 11 色しか置けない） */
export const EVENT_COLORS = CAL_COLORS.filter((c) => c.color !== "#795548");

/** 予定の色を選ぶ 1 行。いちばん左はカレンダーの色（元の色）。変えた色にはしるし */
function EventColorPicker({ value, calColor, disabled, onChange }: { value: string | null | undefined; calColor: string; disabled?: boolean; onChange: (c: string | null) => void }) {
  const cur = value ? value.toLowerCase() : null;
  const name = cur ? (EVENT_COLORS.find((c) => c.color === cur)?.name ?? cur) : "カレンダーの色";
  const dot = (color: string | null, label: string, bg: string) => (
    <button
      key={label}
      type="button"
      role="radio"
      aria-checked={cur === color}
      aria-label={label}
      title={label}
      disabled={disabled}
      className={`cal-color-dot sm${color === null ? " base" : ""}`}
      style={{ backgroundColor: bg }}
      onClick={() => onChange(color)}
    >
      {cur === color && (
        <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2.5 6.2 5 8.6 9.6 3.6" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  );
  return (
    <div className="cal-ev-colors">
      <div className="cal-ev-colors-row" role="radiogroup" aria-label="予定の色">
        {dot(null, "カレンダーの色（元の色）", calColor)}
        <span className="cal-ev-colors-sep" aria-hidden="true" />
        {EVENT_COLORS.map((c) => dot(c.color, c.name, c.color))}
      </div>
      <span className="muted small">
        {name}
        {cur && (
          <>
            {"・元の色 "}
            <span className="cal-swatch inline" style={{ background: calColor }} aria-hidden="true" />
          </>
        )}
      </span>
    </div>
  );
}

function ColorMenu({ name, current, changed, onPick, onClose }: { name: string; current: string; changed: boolean; onPick: (c: string | null) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault(); // 色だけを閉じ、親のカレンダー一覧は残す
      onClose();
    };
    const t = window.setTimeout(() => document.addEventListener("mousedown", down), 0);
    document.addEventListener("keydown", key);
    ref.current?.querySelector<HTMLButtonElement>("button[aria-checked=true], button")?.focus();
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [onClose]);
  const cur = current.toLowerCase();
  return (
    <Pop className="menu cal-color-menu" role="dialog" aria-label={`「${name}」の色`} align="left">
      <div ref={ref}>
        <div className="menu-label">「{name}」の色</div>
        <div className="cal-color-grid" role="radiogroup" aria-label="色">
          {CAL_COLORS.map((c) => (
            <button
              key={c.color}
              type="button"
              role="radio"
              aria-checked={cur === c.color}
              aria-label={c.name}
              title={c.name}
              className="cal-color-dot"
              style={{ background: c.color }}
              onClick={() => {
                onPick(c.color);
                onClose();
              }}
            >
              {cur === c.color && (
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <path d="M2.5 6.2 5 8.6 9.6 3.6" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
            </button>
          ))}
        </div>
        <div className="menu-sep" />
        <label className="menu-item cal-color-custom">
          <span>好きな色を選ぶ</span>
          <input type="color" value={/^#[0-9a-f]{6}$/.test(cur) ? cur : "#888888"} onChange={(e) => onPick(e.target.value)} aria-label="好きな色" />
        </label>
        {changed && (
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              onPick(null);
              onClose();
            }}
          >
            元の色に戻す
          </button>
        )}
      </div>
    </Pop>
  );
}

/** 月曜はじまりの小さな月の表 */
function MiniMonth({ anchor, onPick }: { anchor: Date; onPick: (d: Date) => void }) {
  const [month, setMonth] = useState(() => new Date(anchor.getFullYear(), anchor.getMonth(), 1));
  useEffect(() => setMonth(new Date(anchor.getFullYear(), anchor.getMonth(), 1)), [anchor.getFullYear(), anchor.getMonth()]); // eslint-disable-line react-hooks/exhaustive-deps
  const first = addDays(month, -((month.getDay() + 6) % 7));
  const days = Array.from({ length: 42 }, (_, i) => addDays(first, i));
  const today = dayKey(new Date());
  const a = dayKey(anchor);
  return (
    <div className="mini-month">
      <div className="mini-month-head">
        <b>
          {month.getFullYear()}年{month.getMonth() + 1}月
        </b>
        <span>
          <button type="button" className="mini-nav" aria-label="前の月" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>
            ‹
          </button>
          <button type="button" className="mini-nav" aria-label="次の月" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>
            ›
          </button>
        </span>
      </div>
      <div className="mini-grid">
        {WD_MON.map((w) => (
          <span key={w} className="mini-wd">
            {w}
          </span>
        ))}
        {days.map((d) => {
          const k = dayKey(d);
          return (
            <button key={k} type="button" aria-label={`${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`} aria-pressed={k === a} aria-current={k === today ? "date" : undefined} className={`mini-day${d.getMonth() !== month.getMonth() ? " out" : ""}${k === today ? " today" : ""}${k === a ? " sel" : ""}`} onClick={() => onPick(d)}>
              {d.getDate()}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** カレンダーの一覧：小さな月、記録した会議、アカウントごとのカレンダー */
export function CalSidebar({
  anchor,
  onPick,
  mac,
  meetingsOn,
  setMeetingsOn,
  enabled,
}: {
  anchor: Date;
  onPick: (d: Date) => void;
  mac: MacState;
  meetingsOn: boolean;
  setMeetingsOn: (v: boolean) => void;
  enabled: boolean;
}) {
  const groups = useMemo(() => groupCalendars(mac.calendars ?? [], mac.accountOrder), [mac.calendars, mac.accountOrder]);
  // 色を選んでいるカレンダー（"myrec" は myrec の記録）
  const [colorFor, setColorFor] = useState<string | null>(null);
  const closeColor = useCallback(() => setColorFor(null), []);
  const colorButton = (id: string, name: string) => (
    <button
      type="button"
      className={`cal-color-btn${colorFor === id ? " on" : ""}`}
      aria-haspopup="dialog"
      aria-expanded={colorFor === id}
      title="色を変える"
      aria-label={`「${name}」の色を変える`}
      onClick={() => setColorFor((v) => (v === id ? null : id))}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="3" cy="8" r="1.4" fill="currentColor" />
        <circle cx="8" cy="8" r="1.4" fill="currentColor" />
        <circle cx="13" cy="8" r="1.4" fill="currentColor" />
      </svg>
    </button>
  );
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const dropOn = (target: string) => {
    if (!dragKey || dragKey === target) return;
    const keys = groups.map((g) => g[2]).filter((k) => k !== dragKey);
    keys.splice(keys.indexOf(target), 0, dragKey);
    mac.setAccountOrder(keys);
  };
  const toggle = (ids: string[], show: boolean) => {
    const next = new Set(mac.hidden);
    for (const id of ids) {
      if (show) next.delete(id);
      else next.add(id);
    }
    mac.setHidden(next);
  };
  return (
    <aside className="cal-side" aria-label="カレンダーの一覧">
      <MiniMonth anchor={anchor} onPick={onPick} />
      <div
        className={`cal-side-row mine${meetingsOn ? "" : " off"}`}
        onContextMenu={(e) => {
          e.preventDefault();
          setColorFor("myrec");
        }}
      >
        <label className="cal-side-label">
          <input type="checkbox" checked={meetingsOn} onChange={(e) => setMeetingsOn(e.target.checked)} />
          <span className="cal-swatch" style={{ background: mac.colors.myrec ?? "var(--ink)" }} aria-hidden="true" />
          <span className="cal-side-name">myrec の記録</span>
        </label>
        {colorButton("myrec", "myrec の記録")}
        {colorFor === "myrec" && <ColorMenu name="myrec の記録" current={mac.colors.myrec ?? ""} changed={!!mac.colors.myrec} onPick={(c) => mac.setColor("myrec", c)} onClose={closeColor} />}
      </div>
      {!enabled && mac.calendars === null && !mac.reason ? (
        <p className="muted small cal-side-note">読み込んでいます…</p>
      ) : mac.reason ? (
        <div className="cal-side-note">
          <p className="muted small" style={{ margin: "0 0 8px" }}>
            {mac.reason.replace(/^calendar_(off|denied): /, "")}
          </p>
          <GoogleAccounts mac={mac} />
          {/denied|許可/.test(mac.reason) && (
            <div className="cal-side-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() =>
                  void api.requestCalendarAccess().then(
                    (ok) => (ok ? mac.reload() : toast("許可されていません。「システム設定を開く」で myrec をオンにしてください")),
                    (e) => toast(errorMessage(e)),
                  )
                }
              >
                許可を求める
              </button>
              <button type="button" className="btn btn-sm" onClick={() => void api.openPrivacy("calendar")}>
                システム設定を開く
              </button>
            </div>
          )}
        </div>
      ) : mac.calendars === null ? (
        <p className="muted small cal-side-note">読み込んでいます…</p>
      ) : (
        <>
          {groups.map(([account, cals, key]) => {
            const ids = cals.map((c) => c.id);
            const shown = ids.filter((id) => !mac.hidden.has(id)).length;
            return (
              <div
                key={key}
                className={`cal-side-group${overKey === key && dragKey !== key ? " drop" : ""}${dragKey === key ? " dragging" : ""}`}
                onDragOver={(e) => {
                  if (!dragKey) return;
                  e.preventDefault();
                  setOverKey(key);
                }}
                onDragLeave={() => setOverKey((k) => (k === key ? null : k))}
                onDrop={(e) => {
                  e.preventDefault();
                  dropOn(key);
                  setDragKey(null);
                  setOverKey(null);
                }}
              >
                <button
                  type="button"
                  className="cal-side-account"
                  draggable
                  onDragStart={(e) => {
                    setDragKey(key);
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", account);
                  }}
                  onDragEnd={() => {
                    setDragKey(null);
                    setOverKey(null);
                  }}
                  title={`ドラッグで並びを変える。押すと${shown ? "このアカウントのカレンダーをすべて隠す" : "このアカウントのカレンダーをすべて出す"}`}
                  onClick={() => toggle(ids, shown === 0)}
                >
                  <span className="cal-side-account-name">{account}</span>
                  <span className="muted small">{shown === ids.length ? "" : shown === 0 ? "非表示" : `${shown}/${ids.length}`}</span>
                </button>
                {cals.map((c) => {
                  const on = !mac.hidden.has(c.id);
                  const main = mac.primary === c.id;
                  return (
                    <div
                      key={c.id}
                      className={`cal-side-row${on ? "" : " off"}${main ? " is-main" : ""}`}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setColorFor(c.id);
                      }}
                    >
                      <label className="cal-side-label">
                        <input type="checkbox" checked={on} onChange={(e) => toggle([c.id], e.target.checked)} />
                        <span className="cal-swatch" style={{ background: c.color }} aria-hidden="true" />
                        <span className="cal-side-name">{c.title}</span>
                      </label>
                      {c.writable && (
                        <button
                          type="button"
                          className={`cal-star${main ? " on" : ""}`}
                          aria-label={`${c.title}をメインのカレンダーにする`}
                          aria-pressed={main}
                          title={main ? "メインのカレンダー（同じ予定はこのカレンダーのものを出し、新しい予定はここに作る）。押すと外す" : "メインのカレンダーにする"}
                          onClick={() => mac.setPrimary(main ? null : c.id)}
                        >
                          {main ? "★" : "☆"}
                        </button>
                      )}
                      {colorButton(c.id, c.title)}
                      {colorFor === c.id && <ColorMenu name={c.title} current={c.color} changed={!!c.baseColor} onPick={(x) => mac.setColor(c.id, x)} onClose={closeColor} />}
                    </div>
                  );
                })}
              </div>
            );
          })}
          {mac.macReason && !/calendar_off/.test(mac.macReason) && <p className="muted small cal-side-note">{mac.macReason.replace(/^calendar_(off|denied): /, "")}</p>}
          <GoogleAccounts mac={mac} />
        </>
      )}
    </aside>
  );
}

const RSVP: Record<string, string> = { accepted: "参加", tentative: "未定", declined: "不参加", needsAction: "未回答" };

const toLocalInput = (iso: string) => {
  const d = new Date(iso);
  return { date: dayKey(d), time: `${p2(d.getHours())}:${p2(d.getMinutes())}` };
};
const fromLocal = (date: string, time: string) => new Date(`${date}T${time || "00:00"}:00`).toISOString();

/** 保存で送る中身。直した項目だけを送る（送らない項目は今のまま。開いているあいだに外で動いた日時などを、古い中身で戻さない）。all：すべて送る（別のアカウントに作り直すとき） */
const saveBody = (e: MacEvent, base: MacEvent, all = false): Partial<MacEvent> => {
  const isNew = !e.id || all;
  const changed = (...keys: (keyof MacEvent)[]) => isNew || keys.some((k) => JSON.stringify(e[k]) !== JSON.stringify(base[k]));
  const google = e.calendarId.startsWith("g:");
  // Google の終日は日付（この Mac の日付）で送る。時刻つきの UTC だと、日本では前の日になる
  const day = (iso: string) => dayKey(new Date(iso));
  return {
    id: e.id || undefined,
    calendarId: e.calendarId,
    ...(changed("title") ? { title: e.title } : {}),
    ...(changed("start", "end", "allDay") ? { ...(google && e.allDay ? { start: day(e.start), end: day(e.end) } : { start: e.start, end: e.end }), allDay: e.allDay } : {}),
    ...(changed("location") ? { location: e.location } : {}),
    ...(isNew || e.notes !== base.notes ? { notes: notesOut(e.notes, google) } : {}),
    // 17.23 変えたときだけ送る（送らなければ、カレンダーの今のまま）。新しい予定は、写しで入っている分も送る
    ...((isNew || e.busy !== base.busy) && e.busy !== undefined ? { busy: e.busy } : {}),
    ...((isNew || e.reminder !== base.reminder) && e.reminder !== undefined ? { reminder: e.reminder } : {}),
    // 17.53 Google の予定の色は一緒に送る（Mac の予定は保存のあとにこの Mac に置く）
    ...(google && ((e.color ?? null) !== (base.color ?? null) || (isNew && e.color)) ? { color: e.color ?? null } : {}),
    ...(google ? { ...(changed("attendees") ? { attendees: e.attendees } : {}), addMeet: e.addMeet } : changed("url") ? { url: e.url ?? "" } : {}),
  };
};

/** 会議に覚えておく、予定の要点 */
export const eventLink = (e: MacEvent): CalendarLink => ({ id: e.id, uid: e.uid ?? null, calendarId: e.calendarId, title: e.title, start: e.start, end: e.end });

const splitWidth = 1120;
/** 予定を全画面にしたとき、後ろに残る画面 */
const EVENT_BEHIND = ".cal-rail, .cal-workspace, main.live, .meeting-note";

function validEventUrl(value: string) {
  try {
    return !!safeHref(value) && !!new URL(value).hostname;
  } catch {
    return false;
  }
}

function EventField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="event-field">
      <span className="cal-field-name">{label}</span>
      <div className="event-value">{children}</div>
    </div>
  );
}

/** 終了日は画面では最終日を表示する。終日の保存値だけは翌日0時まで。 */
function EventDates({ e, locked, change }: { e: MacEvent; locked: boolean; change: (fields: Partial<MacEvent>) => void }) {
  const start = toLocalInput(e.start);
  const end = toLocalInput(e.end);
  const endsAtMidnight = end.time === "00:00" && end.date > start.date;
  const last = endsAtMidnight ? dayKey(addDays(new Date(e.end), -1)) : end.date;
  const timed = useRef<{ start: string; end: string; midnight: boolean } | null>(null);
  const minutes = Math.round((Date.parse(e.end) - Date.parse(e.start)) / 60000);
  const zone = tzLabel();
  const nextDay = (date: string) => addDays(new Date(date + "T00:00:00"), 1).toISOString();
  const moveStart = (date: string, time: string) => {
    if (!date || !time) return;
    const next = fromLocal(date, time);
    if (e.allDay) {
      // 日数は各日の午前0時の差でなく、暦日で数える（夏時間をまたぐ場合がある）。
      const days = Math.max(1, 1 + (Date.parse(last) - Date.parse(start.date)) / 86400000);
      change({ start: next, end: addDays(new Date(next), days).toISOString() });
    } else {
      change({ start: next, end: new Date(Date.parse(next) + Date.parse(e.end) - Date.parse(e.start)).toISOString() });
    }
  };
  const changeEnd = (time: string) => {
    if (!time) return;
    const next = fromLocal(end.date, time);
    // 同日の終わりを開始以前にした場合は、翌日にまたがる予定になる。
    change({ end: Date.parse(next) <= Date.parse(e.start) ? fromLocal(dayKey(addDays(new Date(e.start), 1)), time) : next });
  };
  const allDay = (checked: boolean) => {
    if (checked) {
      timed.current = { start: start.time, end: end.time, midnight: endsAtMidnight };
      change({ allDay: true, start: fromLocal(start.date, "00:00"), end: nextDay(last) });
    } else {
      const saved = timed.current;
      change({ allDay: false, start: fromLocal(start.date, saved?.start ?? "09:00"), end: saved?.midnight ? nextDay(last) : fromLocal(last, saved?.end ?? "10:00") });
    }
  };
  return (
    <div className="event-dates" title={e.allDay ? "終日" : `${fmtDur(minutes)} ・ ${zone.label}（${zone.name}）`}>
      <span>
        <input className="cal-bare" type="date" value={start.date} disabled={locked} aria-label="日付" onChange={(x) => moveStart(x.target.value, e.allDay ? "00:00" : start.time)} />
        {!e.allDay && <input className="cal-bare" type="time" step={300} value={start.time} disabled={locked} aria-label="始まり" onChange={(x) => moveStart(start.date, x.target.value)} />}
      </span>
      <span>
        <span className="muted">〜</span>
        <input className="cal-bare" type="date" value={e.allDay ? last : end.date} min={start.date} disabled={locked} aria-label="終了日" onChange={(x) => {
          const date = x.target.value;
          if (date) change({ end: e.allDay ? nextDay(date) : fromLocal(date, end.time) });
        }} />
        {!e.allDay && <input className="cal-bare" type="time" step={300} value={end.time} disabled={locked} aria-label="終わり" onChange={(x) => changeEnd(x.target.value)} />}
      </span>
      <label><input type="checkbox" aria-label="終日" checked={e.allDay} disabled={locked} onChange={(x) => allDay(x.target.checked)} />終日</label>
      {!e.allDay && <span className="sr-only">{fmtDur(minutes)} ・ {zone.label}</span>}
    </div>
  );
}

/** 予定の詳細。新しい予定（id が空）もここで作る（17.82 題名を打つだけで作る） */
export function EventPanel({
  event,
  calendars,
  accountOrder,
  meetingId,
  meetings = [],
  onLinked,
  anchor,
  onClose,
  onOpenMeeting,
  onStart,
  onStep,
  onCreated,
  onPatched,
  onSaved,
  onDuplicate,
  onDelete,
  job: draftJob,
  closer,
  place: where = "window",
  recording,
  keepEdits,
  rebase,
}: {
  event: MacEvent;
  calendars: MacCalendar[];
  /** カレンダーの一覧のアカウントの並び（カレンダー選びも同じ順に） */
  accountOrder?: string[];
  meetingId: string | null;
  /** 17.18 あとから紐付けられる記録（myrec の会議） */
  meetings?: CalendarItem[];
  /** 紐付けを変えたら（表を読み直す） */
  onLinked?: () => void;
  /** 押した予定の場所。その横に浮かせて出す（なければ画面の右上） */
  anchor: DOMRect | null;
  onClose: () => void;
  onOpenMeeting: (id: string) => void;
  /** 記録を始める。始めた会議を返す（始めなかったときは null） */
  onStart: (e: MacEvent, bot: boolean, openedUrl?: boolean) => Promise<Meeting | null>;
  /** 繰り返しの前・次の回へ移る */
  onStep?: (e: MacEvent) => void;
  /** 17.44 新しい予定を作ったら、そのカレンダーを次の既定（メイン）にする */
  onCreated?: (calendarId: string) => void;
  /** 17.53 読み直しを待たずに、表の予定を直す（色を変えたとき） */
  onPatched?: (id: string, next: Partial<MacEvent>) => void;
  /** 保存できた予定（作った・直した）。表に置いた区切りが、読み直すまで消えないように。gone は消えた元の予定 */
  onSaved?: (ev: MacEvent, gone?: string) => void;
  /** 同じ中身の新しい予定（下書き）を開く */
  onDuplicate?: (ev: MacEvent) => void;
  /** 開いている予定を消す（Backspace と同じ動き） */
  onDelete?: () => void;
  /** 17.82 新しい予定のとき：この下書きから作る動きの記録（二重に作らない） */
  job?: DraftJob;
  /** 外から閉じるときに呼ぶもの（直した所・下書きを保存してから閉じる。閉じたら true） */
  closer?: MutableRefObject<(() => Promise<boolean>) | null>;
  /** 出す場所。window：カレンダーの上の窓、meeting：会議中の「予定」から出す小さな窓、inline：会議の詳細の中（17.105） */
  place?: "window" | "meeting" | "inline";
  /** meeting のとき：全画面の右上に出す録音の状態 */
  recording?: ReactNode;
  /** 閉じる操作をせずに画面が替わったとき、直した所を保存する。予定を消したときは current を false にする */
  keepEdits?: MutableRefObject<boolean>;
  /** 開いているあいだに外で変わった予定を取り込む（直した項目は残す）。保存中なら false */
  rebase?: MutableRefObject<((fresh: MacEvent) => boolean) | null>;
}) {
  const isNew = !event.id;
  const inMeeting = where !== "window";
  const inline = where === "inline";
  // 17.105 全画面。同じ入力欄のまま広げるので、書きかけは残る
  const [full, setFull] = useState(false);
  const compact = inMeeting && !full;
  const ownJob = useRef<DraftJob>({ run: null, failed: false, made: null });
  const job = draftJob ?? ownJob.current;
  // Google の予定のメモ欄は HTML。読める文に直して出す（直していなければ、保存しても Google のメモはそのまま）
  // 17.57 説明は HTML で編集する（Google はそのまま置く・Mac は文にして置く）。URL はリンクにして出す
  const notesText = useMemo(() => notesToHtml(event.notes), [event.notes]);
  const [e, setE] = useState<MacEvent>({ ...event, notes: notesText });
  // 17.58 最後に保存した中身（自動で保存したら、ここを進める。直したかどうかは、これと比べる）
  const [base, setBase] = useState<MacEvent>({ ...event, notes: notesText });
  const [autoSaved, setAutoSaved] = useState<"" | "made" | "saved">("");
  const box = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(() => typeof window !== "undefined" && window.innerWidth >= splitWidth);
  const split = wide && !isNew && !compact;
  const [tab, setTab] = useState<"event" | "prep">("event");
  const prepOnly = !isNew && !split && !compact && tab === "prep";
  // 初めて開くまで議題は取得しない。一度開いたら、幅の変更や詳細に戻る操作でも入力欄を残す。
  const [prepOpened, setPrepOpened] = useState(split);
  useLayoutEffect(() => {
    if (split || prepOnly) setPrepOpened(true);
  }, [split, prepOnly]);
  const switchTab = (next: "event" | "prep") => {
    flushSync(() => setTab(next));
    box.current?.scrollTo(0, 0);
    box.current?.querySelector<HTMLElement>(next === "prep" ? ".cal-prep-pane" : ".cal-detail-pane")?.focus({ preventScroll: true });
  };
  // キーボードで開いた予定の操作に移り、閉じたら元の予定に戻す。
  useLayoutEffect(() => {
    const el = box.current;
    const back = document.activeElement;
    if (!el || !(back instanceof HTMLElement) || el.contains(back) || !back.matches(":focus-visible")) return;
    el.querySelector<HTMLButtonElement>(".cal-panel-head .btn-icon")?.focus({ preventScroll: true });
    return () => {
      if (back.isConnected && (el.contains(document.activeElement) || document.activeElement === document.body)) back.focus({ preventScroll: true });
    };
  }, []);
  // 全画面：ブラウザの「戻る」で、画面を離れずに小さい窓へ戻す。後ろの画面には、キーボードでも移れないようにする
  const expand = () => {
    history.pushState({ eventFull: true }, "");
    setFull(true);
  };
  useEffect(() => {
    if (!full) return;
    const back = () => setFull(false);
    window.addEventListener("popstate", back);
    const behind = [...document.querySelectorAll<HTMLElement>(EVENT_BEHIND)].filter((x) => !x.inert && !x.contains(box.current));
    behind.forEach((x) => (x.inert = true));
    return () => {
      window.removeEventListener("popstate", back);
      behind.forEach((x) => (x.inert = false));
      if ((history.state as { eventFull?: boolean } | null)?.eventFull) history.back();
    };
  }, [full]);
  // 広い詳細は押した予定の横に収まらなければ中央に置く。
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || inline) return;
    const place = () => {
      if (full) {
        // 上のメニューは残す。会議を重ねて出しているとき（モーダル）は、その上をすべて覆う
        const bar = document.querySelector(".mm-backdrop") ? null : document.querySelector(".app-bar")?.getBoundingClientRect();
        el.style.left = "0";
        const top = bar && bar.top <= 0 ? Math.max(0, bar.bottom) : 0;
        el.style.top = `${top}px`;
        el.style.setProperty("--event-top", `${top}px`);
        return;
      }
      if (where === "meeting" && anchor) {
        const top = Math.min(anchor.bottom + 8, Math.max(8, window.innerHeight - el.offsetHeight - 8));
        el.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - el.offsetWidth - 8))}px`;
        el.style.top = `${top}px`;
        return;
      }
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const a = anchor;
      const inset = split ? 24 : 8;
      const rightFits = a && a.right + 8 + w <= vw - inset;
      const center = split && !rightFits && (!a || a.left - 8 - w < inset);
      let left = center ? (vw - w) / 2 : a ? (rightFits ? a.right + 8 : a.left - 8 - w) : vw - w - 24;
      left = Math.max(inset, Math.min(left, vw - w - inset));
      let top = center ? (vh - h) / 2 : a ? a.top - 8 : 72;
      top = Math.max(8, Math.min(top, vh - h - 8));
      el.style.left = `${left}px`;
      el.style.top = `${top}px`;
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(el);
    const resize = () => {
      setWide(window.innerWidth >= splitWidth);
      place();
    };
    window.addEventListener("resize", resize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, [anchor, split, full, inline, where]);
  // 外を押す・Esc で閉じる（予定を押したときは、その予定が開く）
  useEffect(() => {
    if (inline) return;
    const down = (x: MouseEvent) => {
      const t = x.target as HTMLElement;
      // 17.27 ほかの予定・枠を押しても、まず閉じるだけ（もう一度押すと開く・作る）
      if (box.current?.contains(t) || t.closest("dialog") || t.closest("[data-event-toggle]") || (full && t.closest(".toast, .notices"))) return;
      void closeRef.current();
    };
    // 確かめる画面が出ているときの Esc は、その画面を閉じるだけ。変換中の Esc は、変換をやめるだけ
    const key = (x: KeyboardEvent) => {
      if (x.key !== "Escape" || x.isComposing || x.keyCode === 229 || document.querySelector("dialog[open]")) return;
      // この予定から開いた会議が上に重なっている：会議の方を閉じる
      const over = document.querySelector(".mm-backdrop");
      if (over && box.current && box.current.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING) return;
      x.preventDefault(); // 後ろの会議（モーダル）まで閉じない
      if (full) setFull(false);
      else void closeRef.current();
    };
    const t = window.setTimeout(() => document.addEventListener("mousedown", down), 0);
    document.addEventListener("keydown", key);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [onClose, full, inline]);
  const [busy, setBusy] = useState(!!draftJob?.run);
  // 作っている途中に画面が作り直されたとき：終わるのを待つ
  useEffect(() => {
    if (draftJob?.run) void draftJob.run.then(() => setBusy(false));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // 日本語入力の変換中（途中の文字では作らない・保存しない）
  const [composing, setComposing] = useState(false);
  const [resetFields, setResetFields] = useState(0);
  // この画面で保存した予定。selected に戻ってきても、打っている途中の中身・フォーカスを初めに戻さない
  const adopted = useRef(new WeakSet<MacEvent>());
  useLayoutEffect(() => {
    if (adopted.current.has(event)) return;
    const n = { ...event, notes: notesToHtml(event.notes) };
    setE(n);
    setBase(n);
    setAutoSaved("");
    setComposing(false);
    setResetFields((k) => k + 1);
    setTab("event");
    setPrepOpened(split);
    box.current?.scrollTo(0, 0);
    box.current?.querySelectorAll(".cal-detail-pane, .cal-prep-pane").forEach(pane => pane.scrollTo(0, 0));
  }, [event.id, event.start, event.end]); // eslint-disable-line react-hooks/exhaustive-deps
  const cal = calendars.find((c) => c.id === e.calendarId);
  const writable = isNew || (event.writable && (cal?.writable ?? false));
  const isGoogle = e.calendarId.startsWith("g:");
  const addGuest = (g: { name: string; email: string }) =>
    setE((cur) => (cur.attendees.some((a) => a.email?.toLowerCase() === g.email.toLowerCase()) ? cur : { ...cur, attendees: [...cur.attendees, { name: g.name, email: g.email, response: "needsAction" }] }));
  const rsvp = async (r: "accepted" | "tentative" | "declined") => {
    try {
      const next = await api.rsvpEvent(e.id, r);
      setE(cur => ({ ...cur, myResponse: next.myResponse }));
      setBase(cur => ({ ...cur, myResponse: next.myResponse }));
      toast(r === "accepted" ? "参加と返事しました" : r === "declined" ? "不参加と返事しました" : "未定と返事しました");
    } catch (err) {
      toast(`返事できませんでした：${errorMessage(err)}`);
    }
  };
  // 外したゲストにも取り消し通知が届きうる。確認対象だけを合算し、保存本体には編集後の一覧を渡す。
  const affected = new Map<string, MacEvent["attendees"][number]>();
  for (const guest of [...base.attendees, ...e.attendees]) {
    const email = guest.email?.trim().toLowerCase();
    if (email) affected.set(email, guest);
  }
  const notificationGuests = [...affected.values()];
  const others = notificationGuests.length > 0;
  const timeLocked = !isNew && others && !base.organizerIsSelf;
  const dirty = JSON.stringify(e) !== JSON.stringify(base);
  // 17.25 カレンダー（アカウント）を変えた。Google の同じアカウント・Mac どうしはそのまま移す。別のアカウントへは作り直して元を消す
  const fromCal = calendars.find((c) => c.id === event.calendarId);
  const switched = !isNew && e.calendarId !== event.calendarId;
  const crossAccount = switched && (event.calendarId.startsWith("g:") !== isGoogle || (isGoogle && fromCal?.accountId !== cal?.accountId));
  // 17.46 カレンダー選び：書けるものを、カレンダーの一覧と同じアカウントの並びでまとめる
  const pickGroups = groupCalendars(
    calendars
      .filter((c) => c.writable || c.id === e.calendarId)
      // 繰り返しの予定は、同じアカウントの中だけで移せる（Mac どうし・同じ Google アカウント）
      .filter((c) => isNew || !event.recurring || c.id === e.calendarId || (event.calendarId.startsWith("g:") ? c.accountId === fromCal?.accountId : !c.id.startsWith("g:"))),
    accountOrder,
  );
  const calLabel = pickGroups.find(([, cals]) => cals.some((c) => c.id === e.calendarId))?.[0];
  const colorChanged = (e.color ?? null) !== (base.color ?? null);
  // 17.53 色だけを変えた：招待を送るか・繰り返しのどれかを聞かずに、色だけを置く（Mac の予定は読むだけでも色は付けられる）
  const onlyColor = !isNew && colorChanged && JSON.stringify({ ...e, color: null }) === JSON.stringify({ ...base, color: null });
  // 17.58 聞くことがない直しは、自動で保存する（ゲストに知らせるか・繰り返しのどれか・カレンダーを移すときは、閉じるときに聞いて保存する）
  const guestsOther = notificationGuests.some((a) => !a.self);
  const movedNow = e.start !== base.start || e.end !== base.end || e.allDay !== base.allDay;
  const invalidUrl = !isGoogle && e.url !== base.url && !!e.url && !validEventUrl(e.url);
  const validationError = !e.title.trim() ? "題名を入れてください"
    : invalidUrl ? "会議URLを確認してください"
    : !(new Date(e.end) > new Date(e.start)) ? "終わりは始まりより後にしてください" : "";
  // ゲストがいる Google の予定・繰り返しの予定は、保存のときに聞くことがある（色だけなら自動）
  const quietOK = !isNew && (onlyColor || (writable && !event.recurring && !switched && !(isGoogle ? guestsOther : others && movedNow)));
  const saveColor = async (id: string, google: boolean) => {
    if (google) await api.saveEvent({ id, color: e.color ?? null }, "none", "this");
    else await api.setEventColor(id, e.color ?? null);
  };
  const closed = useRef(false);
  const lastSaved = useRef<MacEvent | null>(null);
  useEffect(() => {
    if (!rebase) return;
    rebase.current = (fresh) => {
      const L = latest.current;
      if (L.busy || inflight.current) return false;
      const was = L.base, now: MacEvent = { ...fresh, notes: notesToHtml(fresh.notes) };
      const same = (k: keyof MacEvent) => JSON.stringify(L.e[k]) === JSON.stringify(was[k]);
      const out: MacEvent = { ...now };
      const keep = (k: keyof MacEvent) => Object.assign(out, { [k]: L.e[k] });
      for (const k of new Set([...Object.keys(L.e), ...Object.keys(was)]) as Set<keyof MacEvent>) if (!same(k)) keep(k);
      // 日時は 1 組で扱う
      const time = ["start", "end", "allDay"] as const;
      if (!time.every(same)) time.forEach(keep);
      adopted.current.add(fresh);
      setBase(now);
      setE(out);
      return true;
    };
    return () => {
      rebase.current = null;
    };
  }, [rebase]); // eslint-disable-line react-hooks/exhaustive-deps
  /** 保存を終えて閉じる。会議の詳細の中（inline）では開いたままなので、あとの書きかけも守る */
  const finish = () => {
    if (!inline) closed.current = true;
    onClose();
  };
  /** 保存する。quiet：自動で保存（知らせ・閉じるをしない）。保存できたら true */
  const save = async (quiet = false): Promise<boolean> => {
    const snap = e;
    if (!writable && !(onlyColor && !isGoogle)) return false;
    if (onlyColor) {
      setBusy(true);
      try {
        await saveColor(e.id, isGoogle);
        onPatched?.(e.id, { color: e.color ?? null });
        setBase(snap);
        if (quiet) setAutoSaved("saved");
        else {
          toast(e.color ? "予定の色を変えました" : "予定の色をカレンダーの色に戻しました");
          finish();
        }
        return true;
      } catch (err) {
        toast(`色を変えられませんでした：${errorMessage(err)}`);
        return false;
      } finally {
        setBusy(false);
      }
    }
    if (validationError) {
      toast(validationError);
      return false;
    }
    if (crossAccount) {
      if (event.recurring) {
        toast("繰り返しの予定は、別のアカウントへは移せません");
        return false;
      }
      if (!(await askConfirm(`「${cal?.account ?? ""}」に作り直して、元の予定（${fromCal?.account ?? ""}）を消します。${others ? "ゲストには新しい招待と、元の予定の取り消しが届くことがあります。" : ""}移しますか？`, { title: "別のアカウントへ移す", ok: "移す" })))
        return false;
    } else if (switched && event.recurring && !(await askConfirm("繰り返しの予定は、すべての回が別のカレンダーへ移ります。移しますか？", { title: "カレンダーを移す", ok: "移す" }))) return false;
    let scope: RepeatScope = "this";
    if (!isNew && event.recurring) {
      const sc = await askRepeatScope("save", isGoogle);
      if (!sc) return false;
      scope = sc;
    }
    let send: SendUpdates | undefined;
    if (isGoogle) {
      // Google と同じく、ゲストがいれば招待メールを送るか聞く
      const s2 = await askSendUpdates("save", notificationGuests, cal?.account);
      if (s2 === null) return false;
      send = s2;
    } else if (!isNew && others && movedNow && !(await askConfirm("この予定には参加者がいます。日時を変えると、Google などから参加者に知らせが届くことがあります。変えますか？", { ok: "変える" }))) return false;
    setBusy(true);
    try {
      const body = saveBody(e, base, crossAccount);
      if (crossAccount) {
        // 新しいアカウントに作り直す（中身はすべて写す）→ 元の予定を消す
        const copy: Partial<MacEvent> = {
          ...body,
          id: undefined,
          notes: notesOut(e.notes, isGoogle),
          ...(e.busy !== undefined ? { busy: e.busy } : {}),
          ...(typeof e.reminder === "number" || (isGoogle && e.reminder === null) ? { reminder: e.reminder } : {}),
          ...(isGoogle ? { color: e.color ?? null } : {}),
        };
        const guests = e.attendees.filter((a) => a.email && !a.self);
        const made = await api.saveEvent(isGoogle ? { ...copy, attendees: guests, addMeet: !!(e.addMeet || e.meet) } : { ...copy, url: e.url ?? e.meet ?? "" }, send, "this");
        if (!isGoogle && e.color && made?.id) await api.setEventColor(made.id, e.color).catch(() => {});
        const shownCopy = made?.id ? { ...e, ...made, color: e.color ?? null } : null;
        try {
          await api.deleteEvent(event.id, event.calendarId.startsWith("g:") ? (send ?? "none") : undefined, "this");
        } catch (err) {
          toast(`新しい予定は作りましたが、元の予定を消せませんでした：${errorMessage(err)}`);
          if (shownCopy) onSaved?.((lastSaved.current = shownCopy));
          finish();
          return true;
        }
        toast(`「${cal?.account ?? ""}」へ移しました`);
        if (shownCopy) onSaved?.((lastSaved.current = shownCopy), event.id);
        finish();
        return true;
      }
      const saved = await api.saveEvent(body, send, scope);
      const id = saved?.id || e.id;
      if (!id) throw new Error("作った予定を確かめられませんでした");
      if (isNew) {
        job.made = { sent: snap, saved };
        job.failed = false;
      }
      if (!isGoogle && (colorChanged || (isNew && e.color))) await api.setEventColor(id, e.color ?? null).catch((err) => toast(`色を覚えられませんでした：${errorMessage(err)}`));
      const shown: MacEvent = { ...e, ...saved, id, color: e.color ?? null, addMeet: undefined };
      // 繰り返しをまとめて直すと、返ってくるのは最初の回。会議の予定は、この回の日時のまま
      const series = inMeeting && event.recurring && scope !== "this";
      if (series) Object.assign(shown, { start: e.start, end: e.end });
      const shownId = series ? e.id : id; // 続けて直したとき、繰り返しの元の予定に書かない
      // 送らなかった項目は、保存で返ってきた今の中身にする（日時は 1 組）
      const outside: Partial<MacEvent> = {};
      if (!isNew && !series && saved) {
        const same = (...ks: (keyof MacEvent)[]) => ks.every((k) => JSON.stringify(snap[k]) === JSON.stringify(base[k]));
        const moved = Date.parse(saved.start) !== Date.parse(snap.start) || Date.parse(saved.end) !== Date.parse(snap.end) || saved.allDay !== snap.allDay;
        if (moved && same("start", "end", "allDay")) Object.assign(outside, { start: saved.start, end: saved.end, allDay: saved.allDay });
        for (const k of ["title", "location"] as const) if (same(k) && saved[k] !== undefined) outside[k] = saved[k];
      }
      adopted.current.add(shown);
      lastSaved.current = shown;
      // 表・選んでいる予定・この画面を、ひとまとめに新しい中身にする（途中の描画で、もう一度作る・初めに戻すことがないように）
      flushSync(() => {
        // 読み直しを待たずに表へ置く（置かないと、作った区切りが読み直すまで一瞬消える）
        onSaved?.(shown, id !== e.id && e.id ? e.id : undefined);
        if (isNew) onCreated?.(e.calendarId);
        if (!quiet && !inline) return;
        // 開いたまま。保存した中身を次に比べる元にし、保存しているあいだに直した所は画面に残す
        setE((cur) => {
          const next = mergeSaved(cur, snap, { ...saved, id: shownId });
          // Mac のURLは編集中の文字を保存応答で上書きしない。
          if (!isGoogle && cur.url !== snap.url) next.url = cur.url;
          // 保存しているあいだに直した項目は、画面のまま
          if (outside.start && cur.start === snap.start && cur.end === snap.end && cur.allDay === snap.allDay) Object.assign(next, { start: outside.start, end: outside.end, allDay: outside.allDay });
          for (const k of ["title", "location"] as const) if (outside[k] !== undefined && cur[k] === snap[k]) next[k] = outside[k]!;
          return next;
        });
        setBase({ ...mergeSaved(snap, snap, { ...saved, id: shownId }), ...outside });
        setAutoSaved(isNew ? "made" : "saved");
      });
      if (quiet) return true;
      toast(switched ? "カレンダーを移しました" : "予定を直しました");
      finish();
      return true;
    } catch (err) {
      if (isNew) job.failed = true;
      toast(`${isNew ? "予定に入れられませんでした" : "保存できませんでした"}：${errorMessage(err)}`);
      return false;
    } finally {
      setBusy(false);
    }
  };
  // 17.58 自動で保存：直してから少し待って保存する（打っている間は待つ）。うまくいかなかった中身は、また直すまで繰り返さない
  const eKey = JSON.stringify(e);
  const failedKey = useRef<string | null>(null);
  const inflight = useRef<Promise<boolean> | null>(draftJob?.run ?? null);
  // 17.82 新しい予定：いつ作るか
  const plan = isNew ? draftPlan(e, { composing, failed: job.failed }) : null;
  /** 保存する・作る。1 つの下書きからは 1 回だけ作る（作っている途中なら、それを待つ） */
  const runSave = (quiet: boolean): Promise<boolean> => {
    if (isNew && job.run) return job.run;
    if (isNew && job.made) return Promise.resolve(true);
    const key = eKey;
    const p = save(quiet).then((ok) => {
      if (!ok && quiet) failedKey.current = key;
      return ok;
    });
    inflight.current = p;
    if (isNew) job.run = p;
    void p.finally(() => {
      if (inflight.current === p) inflight.current = null;
      if (job.run === p) job.run = null;
    });
    return p;
  };
  const canAuto = !busy && !composing && (isNew ? plan === "auto" && !invalidUrl : dirty && quietOK && failedKey.current !== eKey && !validationError);
  useEffect(() => {
    if (!canAuto) return;
    const t = window.setTimeout(() => void runSave(true), isNew ? 1000 : 800);
    return () => clearTimeout(t);
  }, [eKey, canAuto]); // eslint-disable-line react-hooks/exhaustive-deps
  // 閉じるとき：直した所があれば保存してから閉じる（聞くことがあれば、ここで聞く）。保存しなかったら、捨ててよいか聞く
  const latest = useRef({ e, base, busy, isNew, dirty: false, quiet: false, runSave });
  latest.current = { e, base, busy, isNew, dirty: dirty && !isNew, quiet: quietOK, runSave };
  const closing = useRef<Promise<boolean> | null>(null);
  useEffect(() => () => {
    const L = latest.current;
    if (keepEdits?.current && !closed.current && !closing.current && !inflight.current && L.dirty) void L.runSave(L.quiet);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  /** 予定から記録を始める。画面が会議へ移るので、直した所はここで保存する（録音の開始は待たせない） */
  const begin = async (bot: boolean, openedUrl = false) => {
    lastSaved.current = null;
    const saving = dirty && !validationError && writable ? runSave(quietOK) : null;
    // ブラウザ版は告知の確認が続くので、招待を送るかの確認と重ねない。そのまま保存できるときは待たない（タブの共有は、押してから数秒しか許されない）
    if (isWeb && saving && !quietOK && !(await saving)) return toast("予定の変更を保存しなかったので、記録は始めていません");
    // 確認が要る保存を待たずに始めるとき（Mac）は、取りやめることもあるので、いまカレンダーにある中身で始める
    const now = saving ? (lastSaved.current ?? (quietOK ? e : base)) : base;
    const m = await onStart(now, bot, openedUrl);
    if (!saving || !m) return;
    // 始めたあとで保存の結果が決まった（取りやめた・別のカレンダーへ移した）：会議の結び付けを、実際の予定に合わせる
    const real = (await saving) ? (lastSaved.current ?? now) : base;
    if (JSON.stringify(eventLink(real)) !== JSON.stringify(eventLink(now))) await api.setMeetingExtra(m.id, "calendarEvent", eventLink(real)).catch((err) => toast(`会議との結び付きを更新できませんでした：${errorMessage(err)}`));
  };
  const requestClose = () => (closing.current ??= closeNow().finally(() => (closing.current = null)));
  /** 閉じたら true */
  const closeNow = async (): Promise<boolean> => {
    if (box.current?.querySelector(".prep-image-pending")) {
      toast("画像を追加しています。完了してから閉じてください");
      return false;
    }
    const shut = () => ((closed.current = true), onClose(), true);
    // 変換中の文字・ゲスト欄に打ちかけた宛先を確定させる
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && box.current?.contains(focused)) focused.blur();
    if (inflight.current) await inflight.current;
    // 保存が終わったあとの中身で決める（state は次の描画で入るので、少し待つ）
    await new Promise((r) => setTimeout(r, 0));
    let L = latest.current;
    if (L.isNew && !job.made) {
      // 17.82 まだ作っていない：題名があれば作ってから閉じる（ゲストがいれば、招待を送るか聞く）
      const p = draftPlan(L.e, { composing: false, failed: job.failed });
      if (p === "empty") return shut();
      if ((p === "auto" || p === "ask") && (await L.runSave(true))) toast("予定を作りました");
      else {
        const why = p === "time" ? "終わりが始まりより後でないため、予定を作れません。" : job.failed ? "予定に入れられませんでした。" : "";
        return (await askConfirm(`${why}予定を作らずに閉じますか？`, { ok: "閉じる" })) ? shut() : false;
      }
      L = latest.current;
    }
    if (L.isNew && job.made) {
      // 作っているあいだに画面が先になくなった：そのあいだに直した所だけを保存する（ゲストを足していれば、勝手に知らせないので保存しない）
      const { sent, saved } = job.made;
      const now = mergeSaved(L.e, sent, saved);
      const was = mergeSaved(sent, sent, saved);
      if (JSON.stringify(now) !== JSON.stringify(was) && now.calendarId === was.calendarId && draftPlan(now, { composing: false, failed: false }) === "auto")
        await api.saveEvent(saveBody(now, was), "none", "this").catch((err) => toast(`保存できませんでした：${errorMessage(err)}`));
      return shut();
    }
    if (!L.dirty) return shut();
    if (await L.runSave(L.quiet)) return L.quiet ? shut() : true;
    return (await askConfirm("直した所を保存せずに閉じますか？", { ok: "閉じる" })) ? shut() : false;
  };
  const closeRef = useRef(requestClose);
  closeRef.current = requestClose;
  useEffect(() => {
    if (!closer) return;
    closer.current = () => closeRef.current();
    return () => {
      closer.current = null;
    };
  }, [closer]);
  const live = Date.now() > new Date(e.start).getTime() - 15 * 60000 && Date.now() < new Date(e.end).getTime();
  // 17.40 参加：Meet ならこの予定のアカウントで入る
  const rawJoin = e.meet || e.url || null;
  const joinAs = isMeet(rawJoin) ? joinAccount(e.attendees, cal?.account) : null;
  const join = rawJoin ? joinUrl(rawJoin, joinAs) : null;
  // 繰り返しの前・次の回：同じ予定（uid）を前後に探す。近くになければ、1 年先まで探す
  const [stepping, setStepping] = useState(false);
  const step = async (dir: -1 | 1) => {
    if (dirty && !(await askConfirm("直した所を保存せずに移りますか？", { ok: "移る" }))) return;
    setStepping(true);
    try {
      const t = new Date(event.start).getTime();
      const same = (x: MacEvent) => x.calendarId === event.calendarId && x.id !== event.id && x.start !== event.start && (event.uid ? x.uid === event.uid : x.title === event.title && x.recurring);
      let found: MacEvent | undefined;
      for (const days of [45, 400]) {
        const from = dir > 0 ? new Date(t + 60000) : new Date(t - days * 86400000);
        const to = dir > 0 ? new Date(t + days * 86400000) : new Date(t - 60000);
        const list = (await api.listEventsRange(from.toISOString(), to.toISOString())).filter(same);
        list.sort((a, b) => (new Date(a.start).getTime() - new Date(b.start).getTime()) * dir);
        found = list[0];
        if (found) break;
      }
      if (!found) return toast(dir > 0 ? "次の回はありません" : "前の回はありません");
      onStep?.(found);
    } catch (err) {
      toast(`探せませんでした：${errorMessage(err)}`);
    } finally {
      setStepping(false);
    }
  };
  const remOpts = reminderOptions(isGoogle, e.reminder);
  const stepBtn = (dir: -1 | 1) => (
    <button type="button" className="btn btn-sm btn-icon" disabled={stepping} aria-label={dir < 0 ? "前の回" : "次の回"} title={dir < 0 ? "前の回" : "次の回"} onClick={() => void step(dir)}>
      {dir < 0 ? "‹" : "›"}
    </button>
  );
  return (
    <aside ref={box} className={`cal-panel card event-inline${split ? " cal-panel-split" : prepOnly ? " cal-panel-prep" : ""}${full ? " cal-panel-full" : compact ? ` cal-panel-${where}` : ""}`}
      role={inline ? "group" : "dialog"} aria-label={isNew ? "新しい予定" : "予定の詳細"}>
      {!inline && <div className="cal-panel-head">
        {full && <button type="button" className="btn btn-sm" onClick={() => void requestClose()}>{inMeeting ? "← 会議に戻る" : "← カレンダー"}</button>}
        {prepOnly && <button type="button" className="btn btn-sm" onClick={() => switchTab("event")}>‹ 予定の詳細に戻る</button>}
        <h2 className="cal-event-title" hidden={prepOnly}>
          <span className="sr-only">{e.title || (isNew ? "新しい予定" : "（題名なし）")}</span>
          <input
            className="cal-bare cal-panel-title"
            aria-label="題名"
            value={e.title}
            placeholder={isNew || writable ? "題名を入れる" : "（題名なし）"}
            autoFocus={isNew}
            readOnly={!writable}
            onFocus={() => setTab("event")}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onChange={(x) => setE({ ...e, title: x.target.value })}
            onKeyDown={(x) => {
              if (x.key !== "Enter" || isImeEnter(x.nativeEvent)) return;
              x.preventDefault();
              if (plan === "empty") return;
              x.currentTarget.blur();
              if (canAuto) void runSave(true);
            }}
          />
        </h2>
        {prepOnly && <span style={{ flex: 1 }} />}
        {full && inMeeting ? recording : !isNew && (
          <button type="button" className="btn btn-sm cal-full-toggle" onClick={() => (full ? setFull(false) : expand())}>{full ? "小さい窓に戻す" : "全画面で開く"}</button>
        )}
        {!(full && inMeeting) && <button type="button" className="btn btn-sm btn-icon" aria-label="閉じる" onClick={() => void requestClose()}>
          ×
        </button>}
      </div>}
      <div className="cal-panel-body">
        <div
          className="cal-detail-pane" hidden={prepOnly} tabIndex={-1}
          onFocusCapture={() => setTab("event")} onPointerDownCapture={() => setTab("event")}
          onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        >
          <section className="cal-section cal-external" aria-label={isGoogle ? "Google カレンダー" : "Mac のカレンダー"}>
            <div className="cal-section-heading">
              <Ic n="calendar" /><strong>{isGoogle ? "Google カレンダー" : "Mac のカレンダー"}</strong>
              {!writable && <span className="cal-readonly">読み取り専用</span>}
              <span className="cal-heading-actions">
                {!isNew && e.htmlLink && (
                  <a className="btn btn-sm btn-icon" href={safeHref(e.htmlLink)} target="_blank" rel="noreferrer" title="Google カレンダーで開く" aria-label="Google カレンダーで開く"><Ic n="open" /></a>
                )}
                {!isNew && onDuplicate && !dirty && (
                  <button type="button" className="btn btn-sm" title="同じ中身の予定を作る（⌘C で写して、表の上で ⌘V でも）" onClick={() => onDuplicate(event)}>複製</button>
                )}
                {!isNew && dirty && !busy && (
                  <button type="button" className="btn btn-sm" onClick={() => {
                    setE(base);
                    setComposing(false);
                    setResetFields((n) => n + 1);
                    failedKey.current = null;
                  }}>変更を取り消す</button>
                )}
                {!isNew && writable && (
                  <button type="button" className="btn btn-sm btn-danger" title="この予定を消す（Backspace でも）" onClick={() => onDelete?.()}>削除</button>
                )}
              </span>
            </div>
            <div className="event-fields">
              {inline && (
                <EventField label="題名">
                  <input className="cal-bare" aria-label="題名" value={e.title} placeholder={writable ? "題名を入れる" : "（題名なし）"} readOnly={!writable}
                    onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
                    onChange={(x) => setE({ ...e, title: x.target.value })} />
                </EventField>
              )}
              <EventField label="日時">
                <EventDates key={resetFields} e={e} locked={!writable || timeLocked} change={(patch) => setE((cur) => ({ ...cur, ...patch }))} />
                {timeLocked && <span className="muted small">ほかの人が主催する予定なので、日時は変えられません。</span>}
                {!isNew && event.recurring && onStep && (
                  <div className="cal-when">
                    <span className="muted small">繰り返し</span>{stepBtn(-1)}{stepBtn(1)}
                  </div>
                )}
              </EventField>
              <EventField label="参加者">
                {e.attendees.length > 0 && (
                  <ul className="cal-guests">
                    {e.attendees.map((a, i) => {
                      const response = a.self ? e.myResponse ?? a.response : a.response;
                      const role = a.organizer ? "主催者" : a.self ? "自分" : "";
                      return (
                        <li key={a.email || i}>
                          <span title={a.email ?? undefined}>{a.name || a.email}{role && role !== a.name && "（" + role + "）"}</span>
                          {response && RSVP[response] && <small className="muted">{RSVP[response]}</small>}
                          {isGoogle && writable && !a.organizer && !a.self && (
                            <button type="button" className="cal-google-x" aria-label={`${a.email ?? a.name} を外す`} onClick={() => setE({ ...e, attendees: e.attendees.filter((x) => x !== a) })}>×</button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {e.attendees.length > 1 && (
                  <span className="muted small event-attendance">
                    {e.attendees.length}人
                    {(["accepted", "tentative", "declined", "needsAction"] as const)
                      .map((r) => [r, e.attendees.filter((a) => ((a.self ? e.myResponse ?? a.response : a.response) ?? "needsAction") === r).length] as const)
                      .filter(([, n]) => n > 0)
                      .map(([r, n]) => `・${RSVP[r]} ${n}`)
                      .join("")}
                  </span>
                )}
                {isGoogle && writable ? (
                  <GuestInput key={resetFields} taken={e.attendees.map((a) => (a.email ?? "").toLowerCase()).filter(Boolean)} onAdd={addGuest}
                    onInvalid={() => toast("メールアドレスを入れるか、候補から選んでください")} onNotice={toast} />
                ) : !e.attendees.length && <span className="muted">参加者情報はありません</span>}
              </EventField>
              <EventField label="場所">
                <div className="event-place">
                  <input className="cal-bare" aria-label="場所" value={e.location} readOnly={!writable} placeholder={writable ? "場所を追加" : "なし"} onChange={(x) => setE({ ...e, location: x.target.value })} />
                  {locationHref(e.location) && (
                    <a className="cal-location" href={locationHref(e.location)} target="_blank" rel="noreferrer" title="場所を開く" aria-label="場所を開く"><Ic n="open" /></a>
                  )}
                </div>
              </EventField>
              <EventField label="カレンダー">
                <div className="cal-when">
                  <span className="cal-swatch" style={{ background: cal?.color ?? "var(--line)" }} aria-hidden="true" />
                  <select className="cal-bare cal-select" value={e.calendarId} disabled={!writable || timeLocked} aria-label="カレンダー（押すと変えられます）" title="押すと、予定を入れるアカウント・カレンダーを変えられます" onChange={(x) => setE({ ...e, calendarId: x.target.value })}>
                    {/* 17.46 アカウントごとにまとめ、見出しの下にカレンダーの名前だけを並べる */}
                    {pickGroups.map(([label, cals, key]) => (
                      <optgroup key={key} label={label}>
                        {cals.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.title}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  {writable && !timeLocked && <span className="cal-chev" aria-hidden="true">▾</span>}
                  {calLabel && calLabel !== cal?.title && <span className="muted small cal-account">{calLabel}</span>}
                </div>
                {switched && <span className="muted small">{crossAccount ? `保存すると「${cal?.account ?? ""}」に作り直し、元の予定を消します` : "保存すると、このカレンダーへ移します"}</span>}
                {e.alsoIn && e.alsoIn.length > 0 && <span className="muted small">ほかに入っているカレンダー：{e.alsoIn.join("、")}</span>}
                {!writable && !timeLocked && cal && !cal.writable && <span className="muted small">このカレンダーは読むだけです。</span>}
              </EventField>
              {(!isGoogle || e.meet || e.url || writable) && (
                <EventField label="会議URL">
                  {!isGoogle ? (
                    <>
                      <input className="cal-bare" type="url" aria-label="会議URL" value={e.url ?? ""} readOnly={!writable}
                        placeholder={writable ? "会議URLを追加" : "なし"} aria-invalid={invalidUrl || undefined}
                        onChange={(x) => setE({ ...e, url: x.target.value || null })} />
                      {invalidUrl && <span role="alert" className="error-text">http:// または https:// で始まるURLを入れてください。</span>}
                    </>
                  ) : rawJoin ? (
                    <a className="cal-ellipsis" href={join ?? safeHref(rawJoin)} target="_blank" rel="noreferrer" title={rawJoin}>
                      {e.meet ? "Google Meet" : rawJoin}
                    </a>
                  ) : (
                    <label className="event-meet">
                      <input type="checkbox" checked={!!e.addMeet} onChange={(x) => setE({ ...e, addMeet: x.target.checked || undefined })} />
                      Google Meet のビデオ会議を追加
                    </label>
                  )}
                </EventField>
              )}
              <EventField label="説明">
                {writable || e.notes ? (
                  <RichNotes key={resetFields} value={e.notes} rich={isGoogle} disabled={!writable}
                    placeholder={isGoogle ? "説明や会議URLを追加" : "説明を追加"} onChange={(v) => setE((cur) => ({ ...cur, notes: v }))} />
                ) : <span className="muted">なし</span>}
              </EventField>
              <EventField label="予定の色">
                <EventColorPicker value={e.color} calColor={cal?.color ?? "#8a8f98"} disabled={isGoogle && !writable} onChange={(c) => {
                  if ((e.color ?? null) !== c) setE({ ...e, color: c });
                }} />
              </EventField>
              <div className="event-options">
                <EventField label="空き状況">
                  <select className="cal-bare cal-select" value={e.busy === false ? "free" : "busy"} disabled={!writable} aria-label="予定あり／空き" onChange={(x) => setE({ ...e, busy: x.target.value === "busy" })}>
                    <option value="busy">予定あり</option>
                    <option value="free">空き</option>
                  </select>
                </EventField>
                <EventField label="通知">
                  <select
                    className="cal-bare cal-select"
                    value={e.reminder === null || e.reminder === undefined ? (isGoogle ? "default" : "-1") : String(e.reminder)}
                    disabled={!writable}
                    aria-label="リマインダー"
                    onChange={(x) => setE({ ...e, reminder: x.target.value === "default" ? null : Number(x.target.value) })}
                  >
                    {remOpts.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                </EventField>
              </div>
            </div>
            {!isNew && !inline && (
              <JoinActions
                href={join}
                note={`${isMeet(rawJoin) ? "Google Meet" : "ビデオ会議"}${joinAs ? ` ・ ${joinAs} で入る` : ""}`}
                onRecord={!isWeb && !meetingId ? (bot) => void begin(bot, true) : undefined}
                onRecordHere={isWeb && !meetingId ? (bot) => void begin(bot) : undefined}
                onCopy={() => void copyEventShare(e)}
              />
            )}
            {!isNew && !inline && e.myResponse && !e.organizerIsSelf && (
              <div className="cal-rsvp-row">
                <span className="small">参加しますか？</span>
                <span style={{ flex: 1 }} />
                {(
                  [
                    ["accepted", "はい"],
                    ["declined", "いいえ"],
                    ["tentative", "未定"],
                  ] as const
                ).map(([v, l]) => (
                  <button key={v} type="button" className={`btn btn-sm${e.myResponse === v ? " btn-primary" : ""}`} onClick={() => void rsvp(v)}>
                    {l}
                  </button>
                ))}
              </div>
            )}
            {(isNew || dirty || busy || autoSaved) && (writable || onlyColor || autoSaved) && (
              <div className="cal-panel-actions">
                {!busy && !composing && validationError && (!isNew || invalidUrl) ? (
                  <span className="muted small cal-save-state" role="status" aria-live="polite">{validationError}</span>
                ) : isNew ? (
                  <>
                    {(plan === "ask" || plan === "failed") && (
                      <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void runSave(true)}>
                        {plan === "failed" ? "もう一度作る" : "作る"}
                      </button>
                    )}
                    <span className="muted small cal-save-state" role="status" aria-live="polite">
                      {busy || plan === "auto" || plan === "wait" ? "予定に入れています…"
                        : plan === "ask" ? "ゲストに招待メールを送るか聞いてから作ります"
                        : plan === "failed" ? "予定に入ったか確かめられませんでした。カレンダーを確かめてから、もう一度作ってください"
                        : plan === "time" ? "終わりを始まりより後にすると予定に入ります"
                        : "題名を入れると予定に入ります"}
                    </span>
                  </>
                ) : dirty && !quietOK ? (
                  <button type="button" className="btn btn-sm btn-primary" disabled={busy || !e.title.trim()} onClick={() => void runSave(false)}>
                    {busy ? "保存しています…" : "保存"}
                  </button>
                ) : (
                  <span className="muted small cal-save-state" role="status" aria-live="polite">
                    {dirty && !busy && failedKey.current === eKey ? "保存できませんでした" : busy || dirty ? "保存しています…" : autoSaved === "made" ? "予定に入れました" : autoSaved ? "保存しました" : "直すと自動で保存します"}
                  </span>
                )}
                {!isNew && !inline && dirty && !quietOK && !validationError && <span className="muted small cal-save-state">閉じるときにも保存します</span>}
              </div>
            )}
          </section>
          {!compact && <section className="cal-section cal-private" aria-label="myrec 専用">
            <div className="cal-section-heading">
              <Ic n="lock" /><strong>myrec 専用</strong>
              <span style={{ flex: 1 }} />
              {!isNew && !split && <button type="button" className="btn btn-sm" onClick={() => switchTab("prep")}>議題・前提 ›</button>}
            </div>
            {isNew ? <span className="small muted">予定を作成すると、人物や会社を紐づけられます。</span> : (
              <>
                <p className="muted small cal-private-hint">{event.recurring ? "この回だけに" : "この予定に"}紐づけて自動保存します。{isGoogle ? "Google の" : "カレンダーの"}参加者は変わらず、招待も送りません。</p>
                {movedNow || switched ? <span className="small muted">日時やカレンダーを保存してから紐づけてください。</span> : <EventLinks event={base} />}
                <div className="cal-record">
                  <Row icon="rec" label="記録">
                    {inMeeting ? <span className="muted small">{recording ? "この会議を記録しています" : "この会議"}</span>
                      : <LinkRow event={base} meetingId={meetingId} meetings={meetings} onOpenMeeting={onOpenMeeting} onDone={() => (onLinked?.(), onClose())} />}
                    {!meetingId && live && !isWeb && (
                      <div className="cal-when">
                        <button type="button" className="btn btn-sm" onClick={() => void begin(false)}>
                          記録する
                        </button>
                        {base.url && (
                          <button type="button" className="btn btn-sm" onClick={() => void begin(true)}>
                            ボットを呼ぶ
                          </button>
                        )}
                      </div>
                    )}
                    {!meetingId && !(live && !isWeb) && !hasLinkCands(base, meetings) && <span className="muted small">まだありません</span>}
                  </Row>
                </div>
              </>
            )}
          </section>}
        </div>
        {!isNew && !inline && (split || prepOnly || prepOpened) && (
          <section
            className="cal-section cal-private cal-prep-pane" aria-label="議題・前提" hidden={!split && !prepOnly} tabIndex={-1}
            onFocusCapture={() => setTab("prep")} onPointerDownCapture={() => setTab("prep")}
            onKeyDown={(x) => {
              // 資料やボタンにフォーカスがある時も、予定の削除・複製にはしない。Esc は詳細全体で扱う。
              if (x.key === "Backspace" || x.key === "Delete" || ((x.metaKey || x.ctrlKey) && (x.key === "c" || x.key === "v"))) x.stopPropagation();
            }}
          >
            <EventPrep panel split={split} inMeeting={inMeeting} event={{ id: base.id, title: base.title, start: base.start, end: base.end, url: base.url, calendar: fromCal?.title ?? null, attendees: base.attendees, uid: base.uid, recurring: base.recurring }} onClose={() => switchTab("event")} />
          </section>
        )}
      </div>
    </aside>
  );
}

const IC: Record<string, string> = {
  lock: "M3 7h10v7H3zM5 7V5a3 3 0 0 1 6 0v2M8 10v1",
  clock: "M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8ZM8 4.6V8l2.3 1.5",
  repeat: "M11.5 2.5 13.5 4.5 11.5 6.5M2.5 7.5V6.5a2 2 0 0 1 2-2h9M4.5 13.5 2.5 11.5 4.5 9.5M13.5 8.5v1a2 2 0 0 1-2 2h-9",
  people: "M6 7.2a2.4 2.4 0 1 0 0-4.8 2.4 2.4 0 0 0 0 4.8ZM1.8 13.6c.4-2.4 2.1-3.8 4.2-3.8s3.8 1.4 4.2 3.8M10.6 2.6a2.3 2.3 0 0 1 0 4.4M12 9.9c1.2.5 2 1.7 2.2 3.7",
  video: "M2 4.5h8a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1ZM11 7l4-2.2v6.4L11 9",
  pin: "M8 14.5s4.6-4.3 4.6-7.9A4.6 4.6 0 0 0 3.4 6.6c0 3.6 4.6 7.9 4.6 7.9ZM8 8.3a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4Z",
  text: "M2.5 3.5h11M2.5 6.5h11M2.5 9.5h11M2.5 12.5h7",
  calendar: "M2.5 3.5h11v10h-11zM2.5 6.5h11M5.5 2v3M10.5 2v3",
  busy: "M2 5h12v8H2zM5.8 5V3.4h4.4V5M2 8.6h12",
  palette: "M8 1.8a6.2 6.2 0 0 0 0 12.4c.9 0 1.4-.6 1.4-1.3 0-.9-.8-1.2-.8-2 0-.7.6-1.2 1.3-1.2h1.7c1.5 0 2.6-1.1 2.6-2.6C14.2 4.3 11.4 1.8 8 1.8ZM4.8 7.4h.01M6.4 4.9h.01M9.4 4.6h.01M11.4 6.6h.01",
  bell: "M4 11V7.2a4 4 0 0 1 8 0V11l1.2 1.4H2.8ZM6.6 14h2.8",
  rec: "M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8ZM8 5.6a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 0 0 0-4.8Z",
  open: "M9.5 2.5h4v4M13.5 2.5 7.5 8.5M12 9.5v3.5a.5.5 0 0 1-.5.5h-8a.5.5 0 0 1-.5-.5v-8a.5.5 0 0 1 .5-.5H7",
};
function Ic({ n }: { n: keyof typeof IC }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={IC[n]} />
    </svg>
  );
}
/** Notion のような 1 行：左にアイコン、右に中身（枠なし） */
function Row({ icon, label, children }: { icon: keyof typeof IC; label: string; children: ReactNode }) {
  return (
    <div className="cal-prop" role="group" aria-label={label}>
      <span className="cal-prop-ic" title={label}>
        <Ic n={icon} />
      </span>
      <div className="cal-prop-body">{children}</div>
    </div>
  );
}
/**
 * カレンダーをアカウントごとにまとめる（カレンダーの一覧と、予定のカレンダー選び）。[見出し, カレンダー, アカウントのキー] の並び。
 * Mac はどの Google アカウントも「Google」という名前で持つので、アカウントの ID で分け、メールアドレスの名前のカレンダーを見出しにする
 */
export function groupCalendars(calendars: MacCalendar[], accountOrder: string[] = []): [string, MacCalendar[], string][] {
  const m = new Map<string, MacCalendar[]>();
  for (const c of calendars) {
    const k = c.accountId || c.account || "このMac";
    m.set(k, [...(m.get(k) ?? []), c]);
  }
  const list = [...m.entries()].map(([key, cals]) => {
    // Google と直接つないだアカウントは、アカウントのメールアドレス。Mac は、メールアドレスの名前のカレンダー
    const email = cals[0].source === "google" ? cals[0].account : cals.find((c) => /@/.test(c.title))?.title;
    const label = email ?? (cals[0].account || "このMac");
    return [label, [...cals].sort((a, b) => Number(b.title === email) - Number(a.title === email) || a.title.localeCompare(b.title, "ja")), key] as [string, MacCalendar[], string];
  });
  // 自分で決めた並び（アカウント名をドラッグ）。決めていないアカウントは後ろに、今の順のまま
  const pos = (k: string) => {
    const i = accountOrder.indexOf(k);
    return i === -1 ? 1000 : i;
  };
  return list.map((x, i) => ({ x, i })).sort((a, b) => pos(a.x[2]) - pos(b.x[2]) || a.i - b.i).map(({ x }) => x);
}

/** 長さ：45分・1時間30分・8時間 */
export function fmtDur(min: number): string {
  if (!(min > 0)) return "";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}時間${m ? `${m}分` : ""}` : `${m}分`;
}
/** この端末の時間帯：GMT+9 Tokyo */
function tzLabel(): { label: string; name: string } {
  const off = -new Date().getTimezoneOffset();
  const h = Math.trunc(off / 60);
  const m = Math.abs(off % 60);
  let name = "";
  try {
    name = Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    /* */
  }
  const city = name.split("/").pop()?.replace(/_/g, " ") ?? "";
  return { label: `GMT${off >= 0 ? "+" : "-"}${Math.abs(h)}${m ? `:${p2(m)}` : ""}${city ? ` ${city}` : ""}`, name };
}
function reminderOptions(google: boolean, cur: number | null | undefined): [string, string][] {
  const base: [string, string][] = [
    ...(google ? ([["default", "カレンダーの既定"]] as [string, string][]) : []),
    ["-1", "なし"],
    ["0", "予定の時刻"],
    ["5", "5分前"],
    ["10", "10分前"],
    ["15", "15分前"],
    ["30", "30分前"],
    ["60", "1時間前"],
    ["1440", "1日前"],
  ];
  if (typeof cur === "number" && !base.some(([v]) => v === String(cur))) base.push([String(cur), cur % 1440 === 0 ? `${cur / 1440}日前` : cur % 60 === 0 ? `${cur / 60}時間前` : `${cur}分前`]);
  return base;
}
const hasLinkCands = (ev: MacEvent, meetings: CalendarItem[]) => meetings.some((m) => m.meetingId && new Date(m.start).toDateString() === new Date(ev.start).toDateString());

/** 17.17 Google と直接つないだアカウント：つなぐ・つなぎ直す・外す */
function GoogleAccounts({ mac }: { mac: MacState }) {
  const [busy, setBusy] = useState(false);
  const connect = async (hint?: string) => {
    setBusy(true);
    try {
      googleConnectAt = Date.now();
      await api.googleConnect(hint);
      toast("ブラウザで Google にログインして許可してください。終わったら myrec に戻ると出ます", undefined);
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async (a: GoogleAccount) => {
    if (!(await askConfirm(`${a.email} を myrec から外しますか？（Google カレンダーの予定は消えません）`, { ok: "外す", danger: true }))) return;
    try {
      await api.googleDisconnect(a.id);
      toast(`${a.email} を外しました`);
      mac.reload();
    } catch (e) {
      toast(errorMessage(e));
    }
  };
  return (
    <div className="cal-google">
      <div className="cal-google-head">Google と直接つなぐ</div>
      {mac.google.accounts.map((a) => (
        <div key={a.id} className="cal-google-row">
          <span className="cal-side-name" title={a.email}>
            {a.email}
          </span>
          {a.broken ? (
            <button type="button" className="btn btn-sm" onClick={() => void connect(a.email)}>
              つなぎ直す
            </button>
          ) : (
            <button type="button" className="cal-google-x" aria-label={`${a.email} を外す`} title="外す" onClick={() => void remove(a)}>
              ×
            </button>
          )}
        </div>
      ))}
      {mac.google.errors.length > 0 && <p className="error-text small" style={{ margin: "4px 6px" }}>{mac.google.errors.map((x) => x.message).join(" / ")}</p>}
      {mac.google.configured ? (
        <button type="button" className="btn btn-sm cal-google-add" disabled={busy} onClick={() => void connect()}>
          ＋ Google アカウントをつなぐ
        </button>
      ) : (
        <p className="muted small" style={{ margin: "4px 6px", lineHeight: 1.6 }}>
          管理者がブラウザ版の設定の「Google カレンダー」を入れると、Google アカウントを直接つなげます（参加者の招待・Meet・出欠も使えます）。
        </p>
      )}
    </div>
  );
}

/** 17.17 参加者のいる Google の予定を保存・削除するとき、Google と同じく「招待メールを送るか」を聞く。null は取りやめ */
export function askSendUpdates(kind: "save" | "delete", attendees: MacEvent["attendees"], ownEmail?: string): Promise<SendUpdates | null> {
  const guests = attendees.filter((a) => a.email && !a.self);
  if (!guests.length) return Promise.resolve("none");
  const dom = (e: string) => e.split("@")[1]?.toLowerCase() ?? "";
  const mine = ownEmail ? dom(ownEmail) : dom(attendees.find((a) => a.self || a.organizer)?.email ?? "");
  const external = mine ? guests.filter((g) => dom(g.email!) !== mine).length : 0;
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "confirm send-ask";
    const title = kind === "delete" ? "ゲストにキャンセルのお知らせを送りますか？" : "Google カレンダーのゲストに招待メールを送りますか？";
    const body = kind === "delete" ? `この予定には ${guests.length} 人のゲストがいます。` : `この予定には ${guests.length} 人のゲストがいます。変更をメールで知らせますか？`;
    d.innerHTML = `<h2></h2><p></p><div class="dialog-actions" style="flex-wrap:wrap"></div>`;
    d.querySelector("h2")!.textContent = title;
    d.querySelector("p")!.textContent = body;
    const box = d.querySelector(".dialog-actions")!;
    const done = (v: SendUpdates | null) => {
      d.close();
      d.remove();
      resolve(v);
    };
    const btn = (label: string, v: SendUpdates | null, primary = false) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `btn btn-md${primary ? " btn-primary" : ""}`;
      b.textContent = label;
      b.onclick = () => done(v);
      box.appendChild(b);
    };
    btn("戻る", null);
    btn("送らない", "none");
    if (external > 0 && external < guests.length) btn("社外のゲストにだけ送る", "externalOnly");
    btn("送る", "all", true);
    d.addEventListener("cancel", (e) => {
      e.preventDefault();
      done(null);
    });
    document.body.appendChild(d);
    d.showModal();
  });
}

/** 17.18 予定と記録の紐付け：結び付いていれば「記録を開く」「紐付けを外す」、なければその日の記録から選んで「紐付ける」 */
function LinkRow({ event, meetingId, meetings, onOpenMeeting, onDone }: { event: MacEvent; meetingId: string | null; meetings: CalendarItem[]; onOpenMeeting: (id: string) => void; onDone: () => void }) {
  const [pick, setPick] = useState("");
  const day = new Date(event.start).toDateString();
  // 予定と同じ日の記録。時刻が近い順
  const cands = meetings
    .filter((m) => m.meetingId && new Date(m.start).toDateString() === day)
    .sort((a, b) => Math.abs(new Date(a.start).getTime() - new Date(event.start).getTime()) - Math.abs(new Date(b.start).getTime() - new Date(event.start).getTime()));
  const suggested = meetingId && meetings.some(m => m.meetingId === meetingId && !m.link);
  const linkVal = { id: event.id, uid: event.uid ?? null, calendarId: event.calendarId, title: event.title, start: event.start, end: event.end };
  const link = async (mid: string) => {
    try {
      await api.setMeetingExtra(mid, "calendarEvent", linkVal);
      toast("記録と紐付けました");
      onDone();
    } catch (e) {
      toast(`紐付けられませんでした：${errorMessage(e)}`);
    }
  };
  const unlink = async () => {
    if (!meetingId) return;
    try {
      await api.setMeetingExtra(meetingId, "calendarEvent", { detached: true });
      toast("紐付けを外しました");
      onDone();
    } catch (e) {
      toast(errorMessage(e));
    }
  };
  const hm2 = (iso: string) => `${p2(new Date(iso).getHours())}:${p2(new Date(iso).getMinutes())}`;
  if (meetingId) {
    return (
      <div className="cal-link">
        <span className="cal-link-dot" aria-hidden="true" />
        <span className="small" style={{ flex: 1 }}>
          {suggested ? "記録の候補（未確定）" : "記録あり"}
        </span>
        <button type="button" className="btn btn-sm" onClick={() => onOpenMeeting(meetingId)}>
          記録を開く
        </button>
        {suggested && <button type="button" className="btn btn-sm" onClick={() => void link(meetingId)}>この記録と紐づける</button>}
        <button type="button" className="btn btn-sm" onClick={() => void unlink()} title="この予定と記録の結び付けを外す">
          {suggested ? "候補から外す" : "紐付けを外す"}
        </button>
      </div>
    );
  }
  if (!cands.length) return null;
  return (
    <div className="cal-link">
      <select className="select" value={pick} onChange={(x) => setPick(x.target.value)} aria-label="紐付ける記録">
        <option value="">記録と紐付ける…</option>
        {cands.map((m) => (
          <option key={m.id} value={m.meetingId!}>
            {hm2(m.start)} {m.title}
            {m.link && !m.link.detached ? "（ほかの予定と紐付け済み）" : ""}
          </option>
        ))}
      </select>
      <button type="button" className="btn btn-sm" disabled={!pick} onClick={() => void link(pick)}>
        紐付ける
      </button>
    </div>
  );
}

/** 17.20 繰り返しの予定を直す・消す・動かすとき、Google と同じく範囲を聞く。Mac の予定は「この予定」「これ以降」だけ。null は取りやめ */
export function askRepeatScope(kind: "save" | "delete", google: boolean): Promise<RepeatScope | null> {
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "confirm send-ask";
    d.innerHTML = `<h2></h2><div class="repeat-opts" role="radiogroup"></div><div class="dialog-actions"></div>`;
    d.querySelector("h2")!.textContent = kind === "delete" ? "繰り返しの予定の削除" : "繰り返しの予定の変更";
    const opts = d.querySelector(".repeat-opts")!;
    const choices: [RepeatScope, string][] = [
      ["this", "この予定"],
      ["following", "これ以降のすべての予定"],
      ...(google ? ([["all", "すべての予定"]] as [RepeatScope, string][]) : []),
    ];
    let picked: RepeatScope = "this";
    choices.forEach(([v, label], i) => {
      const l = document.createElement("label");
      l.className = "check";
      const r = document.createElement("input");
      r.type = "radio";
      r.name = "repeat-scope";
      r.checked = i === 0;
      r.onchange = () => (picked = v);
      const t = document.createElement("span");
      t.textContent = label;
      l.append(r, t);
      opts.appendChild(l);
    });
    const done = (v: RepeatScope | null) => {
      d.close();
      d.remove();
      resolve(v);
    };
    const box = d.querySelector(".dialog-actions")!;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-md";
    cancel.textContent = "キャンセル";
    cancel.onclick = () => done(null);
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = "btn btn-md btn-primary";
    ok.textContent = "OK";
    ok.onclick = () => done(picked);
    box.append(cancel, ok);
    d.addEventListener("cancel", (x) => {
      x.preventDefault();
      done(null);
    });
    document.body.appendChild(d);
    d.showModal();
    ok.focus();
  });
}

/** 予定を消す前に聞くこと（繰り返しの範囲・ゲストへの知らせ・確認）。null は取りやめ */
export async function planDelete(e: MacEvent, ownEmail?: string): Promise<{ scope: RepeatScope; send?: SendUpdates } | null> {
  const isGoogle = e.calendarId.startsWith("g:");
  const others = e.attendees.some((a) => a.email && !a.self);
  let scope: RepeatScope = "this";
  if (e.recurring) {
    const sc = await askRepeatScope("delete", isGoogle);
    if (!sc) return null;
    scope = sc;
  }
  if (isGoogle && others) {
    const s2 = await askSendUpdates("delete", e.attendees, ownEmail);
    if (s2 === null) return null;
    return { scope, send: s2 };
  }
  // 繰り返しの範囲を聞いたときは、それを確認とみなす
  if (!e.recurring && !(await askConfirm(others ? `「${e.title || "（題名なし）"}」を消します。参加者に知らせが届くことがあります。消しますか？` : `「${e.title || "（題名なし）"}」を消しますか？`, { title: "予定を消す", ok: "消す", danger: true }))) return null;
  return { scope };
}

/** Google カレンダーのメモ欄（HTML）を、読める文にする。HTML でなければそのまま */
export function htmlToText(s: string): string {
  if (!s || !/<\/?[a-z][^>]*>/i.test(s)) return s ?? "";
  try {
    const html = s
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|blockquote|li|h[1-6]|tr)>/gi, "\n")
      .replace(/<li[^>]*>/gi, "・");
    const doc = new DOMParser().parseFromString(html, "text/html");
    return (doc.body.textContent ?? "").replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    return s.replace(/<[^>]+>/g, "");
  }
}
