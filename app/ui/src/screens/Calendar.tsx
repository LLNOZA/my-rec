import { meetingStart } from "../meetingStart";
import { matchEventMeetings } from "../eventMeetingMatch";
// カレンダー（CONTRACTS.md 9章）。日・週の時間割、月、リストの4つの見方。
// - リスト：日ごとにまとめた表（時間・件名・相手・記録・参加）。新しい日が上。下へ進むと、さらに前の会議を読み足す。
// - 週：時間の目盛りに予定を置く。今の時刻に線を引く。
// - 月：月の表。日を選ぶと、その日の一覧。
// 同じ予定・記録・検索条件を4表示で共有する。
import { matchesAll, terms } from "../searchText";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";
import "./calendar-mint.css";
import { api, errorMessage, isWeb, on } from "../api";
import type { CalendarItem, MacEvent } from "../types";
import { openMeeting } from "../router";
import { askRepeatScope, askSendUpdates, cacheGet, cachePut, CalSidebar, EventPanel, planDelete, prefetchAround, rangeCache, useMacCalendar, type MacState } from "../components/CalendarKit";
import { toast } from "../components/Toast";
import { FreeSlotsDialog } from "../components/FreeSlots";
import { askConfirm } from "../components/askConfirm";
import { safeHref } from "../format";
import { copyOfEvent } from "../eventCopy";
import { newDraftJob, type DraftJob } from "../eventDraft";

type View = "list" | "day" | "week" | "month";
function useMedia(query: string) {
  const [matches, setMatches] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.(query).matches);
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const sync = () => setMatches(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, [query]);
  return matches;
}
const p2 = (n: number) => String(n).padStart(2, "0");
const dayKey = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const WD = ["日", "月", "火", "水", "木", "金", "土"];
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** 月曜はじまりの週（17.16。日付選択の月表示と同じ） */
const weekStart = (d: Date) => addDays(d, -((d.getDay() + 6) % 7));
const hm = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
const HOUR_PX = 56;
const STEP_DAYS = 28;
const MAX_STEP_DAYS = 365;
const monthDay = (d: Date) => `${d.getMonth() + 1}月${d.getDate()}日`;
const fullDate = (d: Date) => `${d.getFullYear()}年${monthDay(d)}`;
const views: [View, string][] = [["day", "日"], ["week", "週"], ["month", "月"], ["list", "リスト"]];
const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
/** 読んだ期間の会議（記録）を覚えておく（週を移ったとき、すぐ出す） */
const meetingsCache = rangeCache<CalendarItem>(
  (m) => {
    const s = Date.parse(m.start);
    return [s, m.end ? Date.parse(m.end) : s + (m.durationMin ?? 0) * 60_000];
  },
  (m) => `${m.id}|${m.start}`,
);

/** 日をまたぐ予定の時刻（12/9 17:00–12/10 2:00） */
function spanText(s: Date, e: Date): string {
  const md = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
  return `${md(s)} ${hm(s)}–${md(e)} ${hm(e)}`;
}

function endOf(it: CalendarItem): Date {
  const s = new Date(it.start);
  if (it.end) return new Date(it.end);
  return new Date(s.getTime() + Math.max(15, it.durationMin ?? 30) * 60000);
}

function loadView(): View {
  try {
    // ?calview=week などで直接開ける（前回の見方は覚えておく）
    const v = new URLSearchParams(location.search).get("calview") ?? localStorage.getItem("myrec.calView");
    if (v === "week" || v === "day" || v === "month" || v === "list") return v;
    return "week";
  } catch {
    return "week";
  }
}

/** 作成ボタン、時間枠、ドラッグで同じカレンダーと下書きを使う。 */
function defaultCalendar(mac: MacState) {
  return mac.calendars?.find((c) => c.id === mac.primary && c.writable) ??
    mac.calendars?.find((c) => c.source === "google" && c.default && c.writable && !mac.hidden.has(c.id)) ??
    mac.calendars?.find((c) => c.default && c.writable) ??
    mac.calendars?.find((c) => c.writable && !mac.hidden.has(c.id));
}

function newEvent(calendarId: string, start: Date, end: Date): MacEvent {
  return { id: "", calendarId, title: "", start: start.toISOString(), end: end.toISOString(), allDay: false,
    location: "", notes: "", url: null, attendees: [], organizerIsSelf: true, recurring: false, writable: true };
}

export function CalendarScreen({ day }: { day?: string }) {
  const today = new Date();
  const [viewState, setViewState] = useState<View>(loadView);
  const narrow = useMedia("(max-width: 640px)");
  // 17.39 スマホでは週の表は細すぎるので 1 日にする。広い画面では「日」も週の表の 1 日分として出す
  const view: View = narrow && viewState === "week" ? "day" : viewState;
  const span = view === "day" ? 1 : 7;
  const grid = view === "day" || view === "week";
  // 週の7列を確保できない幅では、一覧だけを左から重ねて開く。
  const drawer = useMedia("(max-width: 1023px)");
  const [folded, setFolded] = useState(() => {
    try { return localStorage.getItem("myrec.calSidebarFolded") === "1"; }
    catch { return false; }
  });
  const railOpen = !drawer && !folded;
  const picker = useRef<HTMLDialogElement>(null);
  const dateInput = useRef<HTMLInputElement>(null);
  const railToggle = useRef<HTMLButtonElement>(null);
  const setRailFolded = (next: boolean) => {
    setFolded(next);
    try { localStorage.setItem("myrec.calSidebarFolded", next ? "1" : "0"); }
    catch { /* 端末設定を記憶できなくても表示は切り替える */ }
    requestAnimationFrame(() => railToggle.current?.focus({ preventScroll: true }));
  };
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => setActionSlot(document.getElementById("calendar-actions")), []);
  const [history, setHistory] = useState({ days: STEP_DAYS, lastStep: STEP_DAYS });
  const [anchor, setAnchor] = useState<Date>(() => (day ? new Date(`${day}T00:00:00`) : today));
  const [listEnd, setListEnd] = useState(() => addDays(weekStart(anchor), 7));
  // 17.29 週の表の左端の日（横スクロールで 1 日ずつ動く。日付を選んだときは月曜）
  // 17.52 開いたとき・「今日」を押したときは、今日を左端に（今日から先の 7 日を見る）
  const [startDay, setStartDay] = useState<Date>(() => {
    return !day || span === 1 ? addDays(anchor, 0) : weekStart(anchor);
  });
  const jump = (d: Date, fromLeft = false) => {
    setAnchor(d);
    setStartDay(span === 1 || fromLeft ? addDays(d, 0) : weekStart(d));
  };
  // 日と週を切り替えたら、表の左端をそろえる（日：選んでいた日、週：その週の月曜）
  const spanSeen = useRef(span);
  useEffect(() => {
    // 開いたときは動かさない（開いたときの左端は上で決めた：今日）
    if (spanSeen.current === span) return;
    spanSeen.current = span;
    setStartDay((s) => (span === 1 ? (anchor >= s && anchor < addDays(s, 7) ? new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()) : s) : weekStart(s)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [span]);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<CalendarItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  // 17.16：Mac の「カレンダー」の予定（Google などのアカウント）
  const [calEnabled, setCalEnabled] = useState(false);
  const [meetingsOn, setMeetingsOnState] = useState(() => {
    try {
      return localStorage.getItem("myrec.calMeetings") !== "0";
    } catch {
      return true;
    }
  });
  const setMeetingsOn = (v: boolean) => {
    setMeetingsOnState(v);
    try {
      localStorage.setItem("myrec.calMeetings", v ? "1" : "0");
    } catch {
      /* */
    }
  };
  const [freeOpen, setFreeOpen] = useState(false);
  // key：開くたびに変わる番号（下書きから作って id が付いても同じ）。job：下書きから作る動きの記録（17.82）
  const [selected, setSelected] = useState<{ key: number; event: MacEvent; meetingId: string | null; anchor: DOMRect | null; job?: DraftJob } | null>(null);
  const selSeq = useRef(0);
  const select = (event: MacEvent, meetingId: string | null, anchor: DOMRect | null) =>
    setSelected({ key: ++selSeq.current, event, meetingId, anchor, job: event.id ? undefined : newDraftJob() });
  useEffect(() => {
    if (isWeb) return;
    api.getSettings().then((s) => setCalEnabled(!!s.calendarEnabled), () => {});
    return on("settings_changed", () => void api.getSettings().then((s) => setCalEnabled(!!s.calendarEnabled), () => {}));
  }, []);

  const setView = (v: View) => {
    if (v === view) return;
    if (v === "list") {
      setListEnd(addDays(weekStart(anchor), 7));
      setHistory({ days: STEP_DAYS, lastStep: STEP_DAYS });
    }
    setViewState(v);
    try {
      localStorage.setItem("myrec.calView", v);
    } catch {
      /* */
    }
  };

  // 表示する期間
  const range = useMemo(() => {
    if (view === "list") {
      const from = addDays(listEnd, -history.days);
      return { from, to: listEnd, fetchFrom: from, fetchTo: listEnd };
    }
    if (view === "month") {
      const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
      const from = weekStart(first);
      const next = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1);
      const to = weekStart(addDays(next, 6));
      return { from, to, fetchFrom: from, fetchTo: to };
    }
    // 表に出すのは startDay から 7 日。読むのは、週にそろえた 4 週（前の週〜2 週あと）：横に 1 日ずつ動いても読み直さない
    const fetchFrom = addDays(weekStart(startDay), -7);
    return { from: startDay, to: addDays(startDay, span), fetchFrom, fetchTo: addDays(fetchFrom, 28) };
  }, [view, anchor, startDay, span, history.days, listEnd]);

  useEffect(
    () =>
      on("meeting_changed", () => {
        meetingsCache.weeks.clear();
        setTick((t) => t + 1);
      }),
    [],
  );
  const mac = useMacCalendar(range.fetchFrom, range.fetchTo, true, view === "list");
  // 17.20 選んでいる予定を Delete（Backspace）で消す。文字を打っている所・確認の画面が出ているときは何もしない
  const selRef = useRef(selected);
  selRef.current = selected;
  // mac は描くたびに作り直されるので、入れ物から読む（キーの見張りを描くたびに付け直さない）
  const macRef = useRef(mac);
  macRef.current = mac;
  // 予定のコピー・貼り付け：選んだ予定を ⌘C（Ctrl+C）、表の上の貼りたい時間にマウスを置いて ⌘V。写しは下書きで開き、少し待つと作る（17.82）
  const copied = useRef<MacEvent | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const move = (x: MouseEvent) => { pointer.current = { x: x.clientX, y: x.clientY }; };
    window.addEventListener("mousemove", move, { passive: true });
    return () => window.removeEventListener("mousemove", move);
  }, []);
  /** マウスの下の日と時刻（週・日の表の上だけ。15 分刻み） */
  const pointerSlot = (): Date | null => {
    const p = pointer.current;
    if (!p) return null;
    const col = document.elementFromPoint(p.x, p.y)?.closest<HTMLElement>("[data-day]");
    if (!col?.dataset.day) return null;
    const r = col.getBoundingClientRect();
    const min = Math.max(0, Math.min(24 * 60 - SNAP_MIN, snap(((p.y - r.top) / HOUR_PX) * 60)));
    const d = new Date(`${col.dataset.day}T00:00:00`);
    return new Date(d.getTime() + min * 60000);
  };
  /** 開いている詳細を、保存してから閉じる（EventPanel が入れる） */
  const panelCloser = useRef<(() => Promise<boolean>) | null>(null);
  const openCopy = async (ev: MacEvent, at: Date) => {
    const mac = macRef.current;
    const cals = mac.calendars;
    const fallback = defaultCalendar(mac);
    const draft = copyOfEvent(ev, at, cals, fallback);
    if (!draft) return toast("書き込めるカレンダーがありません");
    // 前の下書き・直しかけがあれば、先に保存して閉じる（続けて貼り付けても失わない）。閉じなければ開かない
    if (panelCloser.current && !(await panelCloser.current())) return;
    select(draft, null, null);
  };
  const openCopyRef = useRef(openCopy);
  openCopyRef.current = openCopy;
  /** 選んでいる予定を消す（Backspace・詳細の「削除」）。先に画面から消し、失敗したら読み直す */
  const removing = useRef(false);
  const removed = useRef(new Set<string>());
  const removeSelected = async () => {
    if (removing.current) return;
    removing.current = true;
    try {
      // 作っている途中なら、id が付くまで待つ
      await selRef.current?.job?.run;
      const sel = selRef.current;
      if (!sel || !sel.event.id || !sel.event.writable) return;
      const ev = sel.event;
      const plan = await planDelete(ev, macRef.current.calendars?.find((c) => c.id === ev.calendarId)?.account);
      if (!plan) return;
      removed.current.add(ev.id);
      macRef.current.patchEvent(ev.id, null);
      setSelected((cur) => (cur?.key === sel.key ? null : cur));
      api.deleteEvent(ev.id, plan.send, plan.scope).then(
        () => toast("予定を消しました"),
        (err) => {
          removed.current.delete(ev.id);
          toast(`消せませんでした：${errorMessage(err)}`);
          macRef.current.reload();
        },
      );
    } finally {
      removing.current = false;
    }
  };
  const removeRef = useRef(removeSelected);
  removeRef.current = removeSelected;
  const pointerSlotRef = useRef(pointerSlot);
  pointerSlotRef.current = pointerSlot;
  useEffect(() => {
    const key = (x: KeyboardEvent) => {
      const t = x.target instanceof Element ? x.target : null;
      const typing = (t && t.closest("input, textarea, select, [contenteditable=true]")) || document.querySelector("dialog[open]");
      if ((x.metaKey || x.ctrlKey) && !x.altKey && !x.shiftKey && (x.key === "c" || x.key === "v")) {
        if (typing) return;
        if (x.key === "c") {
          // 文字を選んでいるときは、ふつうのコピー
          if (window.getSelection()?.toString()) return;
          const sel = selRef.current;
          if (!sel || !sel.event.id) return;
          copied.current = sel.event;
          toast(`「${sel.event.title || "（題名なし）"}」をコピーしました。貼りたい時間にマウスを置いて ${isMac ? "⌘V" : "Ctrl+V"}`);
          return;
        }
        const ev = copied.current;
        if (!ev) return;
        x.preventDefault();
        const at = pointerSlotRef.current();
        if (!at) return toast("週・日の表で、貼りたい時間にマウスを置いてから貼り付けてください");
        void openCopyRef.current(ev, at);
        return;
      }
      if (x.key !== "Delete" && x.key !== "Backspace") return;
      if (typing) return;
      const sel = selRef.current;
      if (!sel || !sel.event.writable || (!sel.event.id && !sel.job?.run)) return;
      x.preventDefault();
      // 押しっぱなしで確認の画面を重ねない
      if (!x.repeat) void removeRef.current();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);

  useEffect(() => {
    let alive = true;
    if (view === "list") {
      // listCalendar は端末で記憶した全会議を期間で絞る。過去を読む時も表示中の行を残す。
      api.listCalendar(range.from.toISOString(), range.to.toISOString()).then(
        (list) => alive && (setItems(list), setError(null)),
        (e) => alive && setError(errorMessage(e)),
      );
      return () => { alive = false; };
    }
    // 覚えていれば、すぐ出す（そのあと読み直して差し替える）。前後の期間も裏で読んでおく
    const hit = cacheGet(meetingsCache, range.fetchFrom, range.fetchTo);
    // 週の表は、読み直すあいだも前の中身を出しておく（表を消さない）
    setItems((prev) => (hit ? hit.data : grid && prev ? prev : null));
    const load = (f: Date, t: Date) => api.listCalendar(f.toISOString(), t.toISOString());
    // 1 分以内に読んだ週ばかりなら読み直さない（会議が変われば meeting_changed で捨てる）
    if (hit?.fresh) {
      setError(null);
      prefetchAround(meetingsCache, range.fetchFrom, range.fetchTo, load);
      return;
    }
    load(range.fetchFrom, range.fetchTo).then(
      (l) => {
        cachePut(meetingsCache, range.fetchFrom, range.fetchTo, l);
        if (!alive) return;
        setItems(l);
        setError(null);
        prefetchAround(meetingsCache, range.fetchFrom, range.fetchTo, load);
      },
      (e) => alive && setError(errorMessage(e)),
    );
    return () => {
      alive = false;
    };
  }, [view === "list", range.fetchFrom.getTime(), range.fetchTo.getTime(), tick]); // eslint-disable-line react-hooks/exhaustive-deps

  const shown = useMemo(() => {
    const ts = terms(query);
    const mine = mac.colors.myrec;
    const meetings = (meetingsOn ? (items ?? []) : []).map((m) => (mine && !m.color ? { ...m, color: mine } : m));
    const merged = mergeMac(meetings, mac.events.filter((e) => !mac.hidden.has(e.calendarId)), mac.calendars ?? [], mac.primary);
    return merged.filter((i) => matchesAll(`${i.title}\n${i.people ?? ""}\n${i.event?.attendees.map((a) => a.email).join(" ") ?? ""}`, ts));
  }, [items, query, mac.events, mac.hidden, mac.calendars, mac.colors, mac.primary, meetingsOn, calEnabled]);

  // 開いている予定の記録との紐付けを、読み直した表に合わせる（繰り返しの前・次の回へ移ったとき）
  useEffect(() => {
    const sel = selRef.current;
    if (!sel?.event.id) return;
    const it = shown.find((x) => x.event?.id === sel.event.id);
    if (it && it.meetingId !== sel.meetingId) setSelected({ ...sel, meetingId: it.meetingId });
  }, [shown]);

  const move = (dir: number) => {
    if (view === "month") jump(new Date(anchor.getFullYear(), anchor.getMonth() + dir, 1));
    else shiftDays(dir * span);
  };
  /** 週の表を n 日動かす（横スクロール・前へ／次へ） */
  const shiftDays = (n: number) => {
    setStartDay((d) => addDays(d, n));
    setAnchor((a) => addDays(a, n));
  };
  const last = addDays(range.to, -1);
  const period = view === "month" ? anchor : startDay;
  const label = view === "list" ? "新しい順"
    : view === "day" ? `${monthDay(startDay)}（${WD[startDay.getDay()]}）`
    : view === "week" && range.from.getMonth() !== last.getMonth() ? `${monthDay(range.from)} 〜 ${monthDay(last)}`
    : `${period.getFullYear()}年${period.getMonth() + 1}月`;
  const visible = shown.filter((it) => {
    const start = new Date(it.start);
    return start < range.to && (start >= range.from || endOf(it) > range.from);
  });
  const toDay = (d: Date) => {
    jump(d, true);
    setView("day");
  };
  const pickDate = (d: Date) => {
    if (view === "list") toDay(d);
    else jump(d);
    picker.current?.close();
  };
  const openPicker = async () => {
    if (panelCloser.current && !(await panelCloser.current())) return;
    if (drawer) {
      if (dateInput.current) dateInput.current.value = dayKey(anchor);
      picker.current?.showModal();
      picker.current?.querySelector(".cal-picker-scroll")?.scrollTo(0, 0);
    } else if (folded) {
      setRailFolded(false);
    } else {
      dateInput.current?.focus();
    }
  };
  const create = async () => {
    if (panelCloser.current && !(await panelCloser.current())) return;
    const cal = defaultCalendar(mac);
    if (!cal) return openPicker();
    const date = view === "day" ? startDay : anchor;
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 10);
    select(newEvent(cal.id, start, new Date(start.getTime() + 3600000)), null, null);
  };

  // 会議はモーダルで開く。↑↓で、見えている並びの前後の会議へ移れる
  // list：画面に並んでいる順（リスト）。週・月の表は、時刻の順
  // 予定を選んでいる・枠を作っているときに別の所を押したら、まず選ぶのをやめるだけ（もう一度押すと選ぶ）。
  // 押した瞬間（mousedown）に決め、そのあとの click も飲み込む
  const swallowUntil = useRef(0);
  const blocked = (id?: string | null) => {
    if (Date.now() < swallowUntil.current) return true;
    const s = selRef.current;
    if (!s || (id && s.event.id === id)) return false;
    swallowUntil.current = Date.now() + 600;
    return true;
  };
  const open = (it: CalendarItem, list?: CalendarItem[], anchor?: DOMRect | null) => {
    if (blocked(it.event?.id)) return;
    if (it.event) {
      // 検索などの欄にフォーカスが残っていると Backspace で消せない（表の mousedown は既定の動きを止めている）
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && focused.matches("input, textarea, select, [contenteditable=true]")) focused.blur();
      // もう開いている予定なら、直しかけの中身を残す
      if (selRef.current?.event.id !== it.event.id) select(it.event, it.meetingId, anchor ?? null);
      return;
    }
    if (!it.meetingId) return;
    const order = list ?? [...(items ?? [])].sort((a, b) => a.start.localeCompare(b.start));
    const ids = order.flatMap((x) => (x.meetingId ? [x.meetingId] : []));
    openMeeting(it.meetingId, [...new Set(ids)]);
  };

  const actions = (
    <div className="cal-actions">
      <button type="button" className="mm-btn mm-ghost mm-sm cal-free-btn" disabled={!mac.loaded}
        onClick={() => mac.calendars?.some((c) => !mac.hidden.has(c.id)) ? setFreeOpen(true) : void openPicker()}
        title="表示中のカレンダーを合わせて空いている時間を探す">
        <Icon name="clock" />空き日程
      </button>
      <button type="button" className="mm-btn mm-primary" disabled={!mac.loaded} onClick={() => void create()}>
        <Icon name="plus" />予定を作成
      </button>
    </div>
  );
  const ready = items !== null && mac.loaded;
  const count = view === "month" ? visible.filter((it) => {
    const month = anchor.getMonth();
    return new Date(it.start) < new Date(anchor.getFullYear(), month + 1, 1) && endOf(it) > new Date(anchor.getFullYear(), month, 1);
  }).length : visible.length;
  const sidebar = (
    <div className="cal-picker">
      <div className="cal-picker-head">
        <h2 id="cal-picker-title">月・カレンダーを選ぶ</h2>
        {drawer ? (
          <button type="button" className="mm-btn mm-ghost mm-sm" aria-label="閉じる" onClick={() => picker.current?.close()}><Icon name="x" /></button>
        ) : (
          <button type="button" className="mm-btn mm-ghost mm-sm" ref={railOpen ? railToggle : undefined}
            aria-label="カレンダーの一覧を折りたたむ" title="カレンダーの一覧を折りたたむ" aria-expanded={railOpen} aria-controls="cal-picker"
            onClick={() => setRailFolded(true)}><Icon name="panel-left" size={18} /></button>
        )}
      </div>
      <div className="cal-picker-scroll">
        {mac.loaded && !defaultCalendar(mac) && <p className="mm-status">予定を作成するには、書き込めるカレンダーを接続してください。</p>}
        {mac.calendars && mac.calendars.length > 0 && mac.calendars.every((c) => mac.hidden.has(c.id)) && <p className="mm-status">空き日程を探すカレンダーを選んでください。</p>}
        <form className="cal-picker-date" onSubmit={(e) => {
          e.preventDefault();
          if (dateInput.current?.value) pickDate(new Date(`${dateInput.current.value}T00:00:00`));
        }}>
          <input className="mm-input" type="date" key={dayKey(anchor)} defaultValue={dayKey(anchor)} ref={dateInput} aria-label="日付を選択" required />
          <button type="submit" className="mm-btn mm-secondary">移動</button>
        </form>
        <CalSidebar anchor={anchor} onPick={pickDate} mac={mac} meetingsOn={meetingsOn} setMeetingsOn={setMeetingsOn} enabled={calEnabled || isWeb} />
      </div>
      {drawer && <footer><button type="button" className="mm-btn mm-primary" onClick={() => picker.current?.close()}>完了</button></footer>}
    </div>
  );
  return (
    <div className={`page cal-page cal-mint${grid ? " fill" : ""}${view === "day" ? " day" : ""}${railOpen ? " rail-open" : ""}`}>
      <h1 className="sr-only">カレンダー</h1>
      {drawer ? (
        <dialog id="cal-picker" ref={picker} className="cal-drawer" aria-labelledby="cal-picker-title"
          onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
          {sidebar}
        </dialog>
      ) : (
        <section id="cal-picker" className="cal-rail" aria-labelledby="cal-picker-title" hidden={folded}>{sidebar}</section>
      )}
      <div className="cal-workspace">
        {actionSlot ? createPortal(actions, actionSlot) : actions}
        <div className="cal-bar">
          <div className="cal-nav">
            {!railOpen && (
              <button type="button" className="mm-btn mm-sm mm-ghost cal-rail-toggle" ref={railToggle}
                aria-label="月・カレンダーを選ぶ" title="月・カレンダーを選ぶ" aria-controls="cal-picker"
                aria-expanded={drawer ? undefined : false} aria-haspopup={drawer ? "dialog" : undefined} onClick={() => void openPicker()}>
                <Icon name="panel-left" size={18} />
              </button>
            )}
            <button type="button" className="mm-btn mm-secondary" onClick={() => view === "list" ? toDay(new Date()) : jump(new Date(), true)}>今日</button>
            {view !== "list" && <>
              <button type="button" className="mm-btn mm-ghost mm-sm" onClick={() => move(-1)} aria-label="前へ"><Icon name="chevron-left" /></button>
              <button type="button" className="mm-btn mm-ghost mm-sm" onClick={() => move(1)} aria-label="次へ"><Icon name="chevron-right" /></button>
            </>}
            <h2 aria-live="polite" className="cal-title">{label}</h2>
          </div>
          <label className="cal-find">
            <Icon name="search" />
            <input className="mm-input cal-search" type="search" placeholder="件名・相手で検索" aria-label="件名・相手で検索" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <div className="mm-segment cal-views" role="group" aria-label="カレンダーの表示">
            {views.filter(([v]) => !(narrow && v === "week")).map(([v, l]) => (
              <button key={v} type="button" aria-pressed={view === v} onClick={() => setView(v)}>{l}</button>
            ))}
          </div>
        </div>
        <div className="cal-main">
          {error ? (
            <p className="error-text">予定を読めませんでした：{error}</p>
          ) : !ready ? (
            <p className="empty">読み込んでいます…</p>
          ) : grid ? (
            <WeekView
              span={span}
              from={range.from}
              items={shown}
              open={open}
              mac={mac}
              onCreate={(ev, anchor) => select(ev, null, anchor)}
              blocked={blocked}
              onShift={shiftDays}
              onDay={toDay}
              selectedId={selected?.event.id || null}
              draft={selected && !selected.event.id ? selected.event : null}
            />
          ) : view === "month" ? (
            <MonthView anchor={anchor} from={range.from} to={range.to} items={visible} open={open} onPick={jump} onDay={toDay} />
          ) : (
            <ListMode items={visible} from={range.from} to={range.to} open={open} loading={mac.loading}
              lastStep={history.lastStep} more={(step) => setHistory((h) => ({ days: h.days + step, lastStep: step }))} />
          )}
        </div>
        <div className="cal-foot">
          <span aria-live="polite">{ready && !error && `${count}件${!count ? query ? "　検索結果はありません" : "　表示する予定がありません" : ""}`}</span>
          {!railOpen && (
            <button type="button" className="mm-btn mm-sm mm-ghost" onClick={() => void openPicker()}
              aria-controls="cal-picker" aria-haspopup={drawer ? "dialog" : undefined}>
              <Icon name="calendar" />表示するカレンダー
            </button>
          )}
        </div>
      </div>
      {freeOpen && mac.calendars && <FreeSlotsDialog calendars={mac.calendars} hidden={mac.hidden} primary={mac.primary} onClose={() => setFreeOpen(false)} />}
      {selected && mac.calendars && (
        <EventPanel
          key={selected.key}
          event={selected.event}
          job={selected.job}
          closer={panelCloser}
          calendars={mac.calendars}
          accountOrder={mac.accountOrder}
          meetingId={selected.meetingId}
          meetings={(items ?? []).filter((x) => x.source === "myrec")}
          onLinked={() => (meetingsCache.weeks.clear(), setTick((t) => t + 1))}
          anchor={selected.anchor}
          onClose={() => setSelected((cur) => (cur?.key === selected.key ? null : cur))}
          onPatched={(id, next) => mac.patchEvent(id, next)}
          onSaved={(ev, gone) => {
            if (gone) mac.patchEvent(gone, null);
            // 消したあとに保存が返っても、表に戻さない
            if (removed.current.has(ev.id)) return;
            mac.upsertEvent(ev);
            // 選んでいる予定も保存した中身にする（下書きには id が付く。閉じていれば開き直さない）
            setSelected((cur) => (cur?.key === selected.key && cur.event.id === selected.event.id ? { ...cur, event: ev, job: undefined } : cur));
          }}
          onCreated={(id) => {
            // 17.44 前回つかったカレンダーをメインにする（次に新しく作るとき、そこが最初から選ばれる）
            if (mac.primary !== id) mac.setPrimary(id);
          }}
          onStep={(ev) => {
            // 繰り返しの前・次の回：その週を出して、その回を開く（記録との紐付けは、表を読み直したあと合わせる）
            // その回が今の表に見えていれば動かさない
            const t = new Date(ev.start);
            if (t < range.from || t >= range.to) {
              if (view === "list") toDay(t);
              else jump(t);
            }
            setSelected({ key: selected.key, event: ev, meetingId: null, anchor: null });
          }}
          onDuplicate={(ev) => void openCopy(ev, new Date(ev.start))}
          onDelete={() => void removeSelected()}
          onOpenMeeting={(id) => openMeeting(id, [id])}
          onStart={(e, bot, openedUrl) => {
            // 会議の画面へは、会議を作ったところでコアが移す（録音の開始を待たない）
            meetingStart.run(() => api.startFromEvent(e.id, !bot, bot, e, openedUrl)).then(
              () => {},
              (err) => toast(`${bot ? "ボットを呼べませんでした" : "記録を始められませんでした"}：${errorMessage(err)}`),
            );
          }}
        />
      )}
    </div>
  );
}

function RecordCell({ it }: { it: CalendarItem }) {
  if (it.state === "processing") return <span className="badge">処理中</span>;
  if (it.state === "expired") return <span className="badge badge-err">保存期限切れ</span>;
  const tags = [it.hasVideo && "録画", it.hasTranscript && "字幕", it.hasRecording && "録音", it.hasSummary && "要約"].filter(Boolean) as string[];
  if (it.status === "active") tags.unshift("会議中");
  if (!tags.length) return <span className="muted">—</span>;
  return (
    <span className="cal-tags">
      {tags.map((t) => (
        <span key={t} className={`badge ${t === "会議中" ? "badge-live" : "badge-tag"}`}>
          {t}
        </span>
      ))}
    </span>
  );
}

function JoinCell({ it }: { it: CalendarItem }) {
  const live = Date.now() < endOf(it).getTime() && Date.now() > new Date(it.start).getTime() - 15 * 60000;
  if (!it.meetingUrl || !live) return null;
  return (
    <a className="btn btn-sm" href={safeHref(it.meetingUrl)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
      参加
    </a>
  );
}

/** 表の末尾が見えたら4週間分追加する。予定がない時は自動で読まず、手動で期間を広げる。 */
function ListMode({ items, from, to, open, loading, lastStep, more }: {
  items: CalendarItem[];
  from: Date;
  to: Date;
  open: (it: CalendarItem, list?: CalendarItem[]) => void;
  loading: boolean;
  lastStep: number;
  more: (days: number) => void;
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  const previous = addDays(from, lastStep);
  const empty = !items.some((it) => new Date(it.start) >= from && new Date(it.start) < previous);
  const step = empty && +previous !== +to ? Math.min(MAX_STEP_DAYS, lastStep * 2) : STEP_DAYS;
  useEffect(() => {
    const el = sentinel.current;
    if (!el || empty || loading) return;
    const io = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) {
        io.disconnect();
        more(step);
      }
    }, { rootMargin: "200px" });
    io.observe(el);
    return () => io.disconnect();
  }, [loading, empty, more, step]);

  return (
    <>
      <ListView items={items} open={open} includeToday={new Date() >= from && new Date() < to} />
      <div ref={sentinel} className="cal-more" aria-live="polite">
        <span className="muted small">{fullDate(from)}〜{fullDate(addDays(to, -1))}</span>
        {empty && !loading && <span className="muted small">{items.length ? "追加した期間に予定はありません。" : "この期間に表示できる予定はありません。"}</span>}
        <button type="button" className="mm-btn mm-secondary" onClick={() => more(step)} disabled={loading}>
          {loading ? "読み込んでいます…" : `さらに前を表示（${step >= 365 ? "1年" : step >= 56 ? `${Math.round(step / 28)}か月` : "4週間"}）`}
        </button>
      </div>
    </>
  );
}

function ListView({ items, open, includeToday }: { items: CalendarItem[]; includeToday: boolean; open: (it: CalendarItem, list?: CalendarItem[]) => void }) {
  const byDay = new Map<string, CalendarItem[]>();
  for (const it of items) {
    const k = dayKey(new Date(it.start));
    const l = byDay.get(k);
    if (l) l.push(it);
    else byDay.set(k, [it]);
  }
  const today = dayKey(new Date());
  // 会議のある日だけを、新しい日から並べる（今日は会議がなくても出す）
  if (includeToday && !byDay.has(today)) byDay.set(today, []);
  const days = [...byDay.keys()].sort().reverse().map((k) => new Date(`${k}T00:00:00`));
  // 画面に並ぶ順（新しい日が上、日の中は時刻の順）。↑↓で前後の会議へ移るときに使う
  const ordered = days.flatMap((d) => [...(byDay.get(dayKey(d)) ?? [])].sort((a, b) => a.start.localeCompare(b.start)));
  return (
    <div className="cal-table" role="table" aria-label="予定の一覧">
      <div className="cal-tr cal-th" role="row">
        <span role="columnheader">時間</span>
        <span role="columnheader">件名</span>
        <span role="columnheader">相手</span>
        <span role="columnheader">記録</span>
        <span role="columnheader" />
      </div>
      {days.map((d) => {
        const list = (byDay.get(dayKey(d)) ?? []).sort((a, b) => a.start.localeCompare(b.start));
        return (
          <div key={dayKey(d)} role="rowgroup">
            <div className={`cal-dayhead${dayKey(d) === today ? " today" : ""}`} role="row">
              <span role="cell" aria-colspan={5}>{monthDay(d)}（{WD[d.getDay()]}）・{list.length}件</span>
            </div>
            {list.map((it) => (
              <div
                key={it.id}
                className={`cal-tr cal-row${it.meetingId || it.event ? " link" : ""}`}
                role="row"
                tabIndex={it.meetingId || it.event ? 0 : -1}
                onClick={() => open(it, ordered)}
                onKeyDown={(e) => e.currentTarget === e.target && e.key === "Enter" && open(it, ordered)}
              >
                <span className="mono" role="cell">
                  {it.event?.allDay ? "終日" : `${hm(new Date(it.start))}–${hm(endOf(it))}`}
                </span>
                <span className="cal-name" role="cell">
                  {it.source === "crm" && <span className="badge">CRM</span>} {it.title}
                </span>
                <span className="cal-ellipsis" role="cell">
                  {it.people || <span className="muted">—</span>}
                </span>
                <span role="cell">
                  <RecordCell it={it} />
                </span>
                <span role="cell">
                  <JoinCell it={it} />
                </span>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

/** Mac の予定を表の項目にし、記録した会議と重ねる。開催回と明示リンクを優先し、曖昧な候補はまとめない */
function mergeMac(meetings: CalendarItem[], all: MacEvent[], calendars: { id: string; color: string; title: string; account: string; writable: boolean }[], primary: string | null = null): CalendarItem[] {
  const color = new Map(calendars.map((c) => [c.id, c.color]));
  const calOf = new Map(calendars.map((c) => [c.id, c]));
  // 同じ予定（参加者それぞれのカレンダーに入る会議など）は 1 つにまとめる。Google・Mac の共通の UID と開催日時で見分ける。
  // 残すのは、自分が主催・書き込めるカレンダーのもの
  const byKey = new Map<string, MacEvent[]>();
  for (const e of all) {
    const k = `${e.uid || `${e.calendarId}:${e.id}`}\u0000${e.start}\u0000${e.end}`;
    const g = byKey.get(k);
    if (g) g.push(e);
    else byKey.set(k, [e]);
  }
  // メインのカレンダー > メインと同じアカウント > 自分が主催 > 書き込める
  const primaryAccount = primary ? calOf.get(primary)?.account : undefined;
  const score = (e: MacEvent) =>
    (primary && e.calendarId === primary ? 100 : 0) + (primaryAccount && calOf.get(e.calendarId)?.account === primaryAccount ? 20 : 0) + (e.organizerIsSelf ? 4 : 0) + (e.writable ? 2 : 0) + (calOf.get(e.calendarId)?.writable ? 1 : 0);
  const events: MacEvent[] = [...byKey.values()].map((g) => {
    if (g.length === 1) return g[0];
    const best = [...g].sort((x, y) => score(y) - score(x))[0];
    const also = g.filter((x) => x !== best).map((x) => calOf.get(x.calendarId)).filter((c): c is NonNullable<typeof c> => !!c).map((c) => `${c.account}・${c.title}`);
    return { ...best, alsoIn: [...new Set(also)] };
  });
  const used = new Set<string>();
  const out: CalendarItem[] = [];
  const matches = matchEventMeetings(meetings, events, all);
  for (const e of events) {
    const s = new Date(e.start).getTime();
    const en = new Date(e.end).getTime();
    const m = matches.get(e);
    if (m) used.add(m.id);
    out.push({
      id: `mac:${e.id}:${e.start}`,
      source: "mac",
      event: e,
      // 17.53 予定の色があればその色。カレンダーの色は題名の前の丸で分かるようにする
      color: e.color || (color.get(e.calendarId) ?? "#8a8f98"),
      calColor: e.color ? (color.get(e.calendarId) ?? "#8a8f98") : undefined,
      title: e.title || "（題名なし）",
      start: e.start,
      end: e.end,
      durationMin: Math.round((en - s) / 60000),
      meetingId: m?.meetingId ?? null,
      hasTranscript: m?.hasTranscript ?? false,
      hasRecording: m?.hasRecording ?? false,
      hasVideo: m?.hasVideo ?? false,
      hasSummary: m?.hasSummary,
      status: m?.status ?? null,
      state: m?.state ?? "none",
      people: e.attendees.map((a) => a.name || a.email).filter(Boolean).join("、") || m?.people || null,
      meetingUrl: e.meet || e.url,
      link: m?.link ?? null,
    });
  }
  for (const m of meetings) if (!used.has(m.id)) out.push(m);
  return out;
}

const SNAP_MIN = 15;
/** ドラッグの結果の始まり・終わり（ms）。長さは 15 分より短くしない */
function dragTimes(kind: "move" | "resize" | "resize-top", s0: number, e0: number, dyMin: number, dDays: number): { ns: number; ne: number } {
  const dy = dyMin * 60000;
  if (kind === "move") return { ns: s0 + dy + dDays * 86400000, ne: e0 + dy + dDays * 86400000 };
  if (kind === "resize-top") return { ns: Math.min(s0 + dy, e0 - SNAP_MIN * 60000), ne: e0 };
  return { ns: s0, ne: Math.max(s0 + SNAP_MIN * 60000, e0 + dy) };
}
const snap = (min: number) => Math.round(min / SNAP_MIN) * SNAP_MIN;


/** 終日の予定：何日も続くものは 1 本の帯にし、重ならないように段を分ける */
function allDayBars(list: CalendarItem[], days: Date[]): { it: CalendarItem; from: number; to: number; row: number }[] {
  const first = dayKey(days[0]);
  const idx = (k: string) => days.findIndex((d) => dayKey(d) === k);
  const bars: { it: CalendarItem; from: number; to: number; row: number }[] = [];
  const rows: number[][] = [];
  const sorted = [...list].sort((a, b) => a.start.localeCompare(b.start) || (b.end ?? "").localeCompare(a.end ?? ""));
  for (const it of sorted) {
    const s = new Date(it.start);
    const eRaw = new Date(it.end ?? it.start);
    const lastDay = eRaw.getTime() > s.getTime() ? addDays(eRaw, eRaw.getHours() || eRaw.getMinutes() ? 0 : -1) : s;
    let a = dayKey(s) < first ? 0 : idx(dayKey(s));
    let b = idx(dayKey(lastDay));
    if (b === -1) b = dayKey(lastDay) < first ? -1 : days.length - 1;
    if (a === -1 || b < 0 || b < a) continue;
    a = Math.max(0, a);
    let row = 0;
    while ((rows[row] ?? []).some((x, i) => i >= a && i <= b && x)) row++;
    rows[row] = rows[row] ?? [];
    for (let i = a; i <= b; i++) rows[row][i] = 1;
    bars.push({ it, from: a, to: b, row });
  }
  return bars;
}

/** 予定が入っている時間でも、日の右端で新しい予定を作れる。 */
const CREATE_GUTTER_PX = 10;

/** 重なりが途切れるまでを一組とし、終了した予定の列は次の予定に再利用する。
 * 右隣の列が空いている時間だけ幅を広げる。長い予定の途中に別の予定が入っても件名を覆わない。 */
function layout(list: CalendarItem[]) {
  type Slot = { id: string; start: number; end: number };
  const sorted = list.map((it) => ({ id: it.id, start: Date.parse(it.start), end: +endOf(it) }))
    .sort((a, b) => a.start - b.start || b.end - a.end);
  const out = new Map<string, { left: number; width: number }>();
  const columns: Slot[][] = [];
  let end = -Infinity;
  const place = () => {
    columns.forEach((column, index) => {
      for (const item of column) {
        let right = index + 1;
        while (right < columns.length && !columns[right].some((other) => other.start < item.end && other.end > item.start)) right++;
        out.set(item.id, { left: 100 * index / columns.length, width: 100 * (right - index) / columns.length });
      }
    });
    columns.length = 0;
  };
  for (const item of sorted) {
    if (item.start >= end) place();
    const free = columns.find((column) => column[column.length - 1].end <= item.start);
    if (free) free.push(item);
    else columns.push([item]);
    end = Math.max(end, item.end);
  }
  place();
  return out;
}

type Drag =
  | { kind: "new"; day: Date; a: number; b: number }
  | { kind: "move" | "resize" | "resize-top"; it: CalendarItem; day: Date; dy: number; dDays: number; x0: number; y0: number; moved: boolean; rect: DOMRect };

function WeekView({
  from,
  items: all,
  open,
  mac,
  onCreate,
  blocked,
  onShift,
  onDay,
  selectedId,
  draft,
  span = 7,
}: {
  from: Date;
  items: CalendarItem[];
  open: (it: CalendarItem, list?: CalendarItem[], anchor?: DOMRect | null) => void;
  mac: MacState;
  onCreate: (e: MacEvent, anchor: DOMRect | null) => void;
  /** 17.27 選んでいるものがあれば、押しても選ぶのをやめるだけにする（true なら何もしない） */
  blocked?: (id?: string | null) => boolean;
  /** 17.29 横スクロールで表を n 日動かした */
  onShift?: (n: number) => void;
  onDay: (day: Date) => void;
  /** 17.20 選んでいる予定（詳細を開いている予定）。枠で分かるようにする */
  selectedId?: string | null;
  /** 17.20 作っている途中の予定（ドラッグで選んだ枠）。作るか閉じるまで残す */
  draft?: MacEvent | null;
  /** 17.39 見せる日数（週 7・日 1） */
  span?: number;
}) {
  const days = Array.from({ length: span }, (_, i) => addDays(from, i));
  const spanRef = useRef(span);
  spanRef.current = span;
  // 17.29 見えている 7 日の前後 7 日も並べておき、横スクロールで指に合わせて滑らせる。止めたら近い日にそろえる
  const strip = Array.from({ length: span * 3 }, (_, i) => addDays(from, i - span));
  const weekRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const alldayRef = useRef<HTMLDivElement>(null);
  const [cw, setCw] = useState(0);
  const cwRef = useRef(0);
  cwRef.current = cw;
  const off = useRef(0);
  const swiped = useRef(false);
  const shiftRef = useRef(onShift);
  shiftRef.current = onShift;
  // 24 時間以上続く時刻つきの予定は、Google と同じく終日の段に帯で出す（時刻の表を突き抜けないように）
  const long = (i: CalendarItem) => !i.event?.allDay && endOf(i).getTime() - new Date(i.start).getTime() >= 24 * 3600000;
  const items = useMemo(() => all.filter((i) => !i.event?.allDay && !long(i)), [all]); // eslint-disable-line react-hooks/exhaustive-deps
  const allDay = useMemo(() => all.filter((i) => (i.event?.allDay || long(i)) && new Date(i.start) < addDays(from, span) && endOf(i) > from), [all, from, span]); // eslint-disable-line react-hooks/exhaustive-deps
  // 日ごとの予定と並べ方。ドラッグ・ホバー・時計で描き直すたびに 3 週分を数え直していたので、予定か期間が変わったときだけ数える
  const perDay = useMemo(() => {
    const m = new Map<string, { list: CalendarItem[]; clips: Map<CalendarItem, { s: Date; e: Date; cut: boolean }>; place: ReturnType<typeof layout> }>();
    for (let k = 0; k < span * 3; k++) {
      const d = addDays(from, k - span);
      // 日をまたぐ予定は、またいだ日にも出す（その日の 0:00〜24:00 に切って描く）
      const d0 = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
      const d1 = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
      const clips = new Map<CalendarItem, { s: Date; e: Date; cut: boolean }>();
      const list: CalendarItem[] = [];
      for (const i of items) {
        const st = new Date(i.start).getTime();
        const en = endOf(i).getTime();
        if (!((st >= d0 && st < d1) || (st < d0 && en > d0))) continue;
        list.push(i);
        clips.set(i, { s: new Date(Math.max(st, d0)), e: new Date(Math.min(en, d1)), cut: st < d0 || en > d1 });
      }
      const place = layout(list.map((i) => ({ ...i, start: clips.get(i)!.s.toISOString(), end: clips.get(i)!.e.toISOString() })));
      m.set(dayKey(d), { list, clips, place });
    }
    return m;
  }, [items, from.getTime(), span]); // eslint-disable-line react-hooks/exhaustive-deps
  const [drag, setDrag] = useState<Drag | null>(null);
  // 17.19 カーソルを合わせたら詳細（少し待ってから出す。ドラッグ中は出さない）
  const [hover, setHover] = useState<{ it: CalendarItem; rect: DOMRect } | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const hoverOn = (it: CalendarItem, el: HTMLElement) => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => setHover({ it, rect: el.getBoundingClientRect() }), 380);
  };
  const hoverOff = () => {
    if (hoverTimer.current) clearTimeout(hoverTimer.current);
    setHover(null);
  };
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;
  const colW = useRef(0);
  const defaultCal = defaultCalendar(mac);
  const canWrite = !!defaultCal;
  // ドラッグを離したときの処理は、ドラッグを始めたときに作られる。そこから今の既定を読めるよう、入れ物に入れておく
  const defaultCalRef = useRef(defaultCal);
  defaultCalRef.current = defaultCal;
  const minOf = (e: React.MouseEvent | MouseEvent, col: HTMLElement) => {
    const r = col.getBoundingClientRect();
    return Math.max(0, Math.min(24 * 60, ((e.clientY - r.top) / HOUR_PX) * 60));
  };
  // ドラッグの途中と終わり（どこで離しても拾う）
  useEffect(() => {
    if (!drag) return;
    const mv = (e: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      if (d.kind === "new") {
        const col = document.querySelector<HTMLElement>(`[data-day="${dayKey(d.day)}"]`);
        if (!col) return;
        const b = snap(minOf(e, col));
        // 15 分の目盛りが変わらないうちは描き直さない（マウスが動くたびに 3 週分を描き直していた）
        if (b !== d.b) setDrag({ ...d, b });
      } else {
        const dy = snap(((e.clientY - d.y0) / HOUR_PX) * 60);
        const dDays = d.kind === "move" && colW.current ? Math.round((e.clientX - d.x0) / colW.current) : 0;
        const moved = d.moved || Math.abs(e.clientY - d.y0) > 4 || Math.abs(e.clientX - d.x0) > 4;
        if (dy !== d.dy || dDays !== d.dDays || moved !== d.moved) setDrag({ ...d, dy, dDays, moved });
      }
    };
    const up = () => {
      const d = dragRef.current;
      setDrag(null);
      if (!d) return;
      if (d.kind === "new") {
        const a = Math.min(d.a, d.b);
        let b = Math.max(d.a, d.b);
        if (b - a < SNAP_MIN) b = a + 60;
        const st = new Date(d.day.getTime() + a * 60000);
        const en = new Date(d.day.getTime() + Math.min(b, 24 * 60) * 60000);
        const dc = defaultCalRef.current;
        if (!dc) return toast("書き込めるカレンダーがありません");
        const ghost = document.querySelector(".cal-ghost")?.getBoundingClientRect() ?? null;
        onCreate(newEvent(dc.id, st, en), ghost);
        return;
      }
      if (!d.moved) {
        open(d.it, undefined, d.rect);
        return;
      }
      const ev = d.it.event!;
      const s0 = new Date(ev.start).getTime();
      const e0 = new Date(ev.end).getTime();
      const { ns, ne } = dragTimes(d.kind, s0, e0, d.dy, d.dDays);
      if (ns === s0 && ne === e0) return;
      const others = ev.attendees.some((x) => x.email && !x.self);
      const isGoogle = ev.id.startsWith("g:");
      void (async () => {
        let scope: "this" | "following" | "all" = "this";
        if (ev.recurring) {
          const sc = await askRepeatScope("save", isGoogle);
          if (!sc) return;
          scope = sc;
        }
        let send: "all" | "externalOnly" | "none" | undefined;
        if (isGoogle) {
          const s2 = await askSendUpdates("save", ev.attendees, mac?.calendars?.find((c) => c.id === ev.calendarId)?.account);
          if (s2 === null) return;
          send = s2;
        } else if (others && !(await askConfirm("この予定には参加者がいます。日時を変えると、Google などから参加者に知らせが届くことがあります。変えますか？", { ok: "変える" }))) return;
        // 先に画面を動かし、失敗したら戻す
        const before = { start: ev.start, end: ev.end };
        mac?.patchEvent(ev.id, { start: new Date(ns).toISOString(), end: new Date(ne).toISOString() });
        api.saveEvent({ id: ev.id, start: new Date(ns).toISOString(), end: new Date(ne).toISOString() }, send, scope).then(
          () => {
            // 読み直しは、コアが出す calendar_changed がする（ここでも読むと二重になる）
            toast(`${new Date(ns).getMonth() + 1}/${new Date(ns).getDate()} ${hm(new Date(ns))}〜${hm(new Date(ne))} に動かしました`);
          },
          (err) => {
            mac?.patchEvent(ev.id, before);
            toast(`動かせませんでした：${errorMessage(err)}`);
          },
        );
      })();
    };
    window.addEventListener("mousemove", mv);
    window.addEventListener("mouseup", up, { once: true });
    return () => {
      window.removeEventListener("mousemove", mv);
      window.removeEventListener("mouseup", up);
    };
  }, [drag !== null]); // eslint-disable-line react-hooks/exhaustive-deps
  const editable = (it: CalendarItem) => {
    const ev = it.event;
    return !!ev && ev.writable && !(ev.attendees.some((x) => x.email) && !ev.organizerIsSelf);
  };
  const startItemDrag = (e: React.MouseEvent, it: CalendarItem, day: Date, kind: "move" | "resize" | "resize-top") => {
    if (e.button === 0 && blocked?.(it.event?.id)) {
      // 外を押したことを詳細に伝えて閉じさせるため、止めない
      e.preventDefault();
      return;
    }
    if (!editable(it) || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    colW.current = (e.currentTarget.closest(".cal-col") as HTMLElement | null)?.getBoundingClientRect().width ?? 0;
    setDrag({ kind, it, day, dy: 0, dDays: 0, x0: e.clientX, y0: e.clientY, moved: false, rect: (e.currentTarget.closest(".cal-ev") ?? e.currentTarget).getBoundingClientRect() });
  };
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(t);
  }, []);
  // 初めの表示：9 時から。その日（今日がこの週にあれば今日、なければ週）の最初の予定が 9 時より早ければ、その予定から。
  // 予定はあとから届くので、自分でスクロールするまでは届くたびに合わせ直す
  const userScrolled = useRef(false);
  useLayoutEffect(() => {
    // 横スクロールで動いたときは、縦の位置をそのままにする
    if (swiped.current) {
      userScrolled.current = true;
      swiped.current = false;
      return;
    }
    userScrolled.current = false;
  }, [from.getTime()]);
  const todayInWeek = days.some((d) => dayKey(d) === dayKey(now));
  const firstMin = Math.min(
    9 * 60,
    ...items
      .filter((i) => todayInWeek ? dayKey(new Date(i.start)) === dayKey(now) : new Date(i.start) >= from && new Date(i.start) < addDays(from, span))
      .map((i) => {
        const d = new Date(i.start);
        return d.getHours() * 60 + d.getMinutes();
      }),
  );
  useLayoutEffect(() => {
    if (userScrolled.current || !scroller.current) return;
    scroller.current.scrollTop = Math.max(0, (firstMin / 60) * HOUR_PX);
  }, [from.getTime(), firstMin]); // eslint-disable-line react-hooks/exhaustive-deps
  // ---- 17.29 横スクロール
  const setX = (x: number) => {
    const base = spanRef.current * cwRef.current + x;
    for (const r of [headRef, alldayRef, scroller]) if (r.current) r.current.scrollLeft = base;
  };
  // 1 列の幅：見えている 7 日で横幅を分ける
  useLayoutEffect(() => {
    const el = weekRef.current;
    if (!el) return;
    const measure = () => {
      const gut = parseFloat(getComputedStyle(el).getPropertyValue("--gut")) || 52;
      setCw(Math.max(44, ((scroller.current?.clientWidth || el.clientWidth) - gut) / spanRef.current));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (scroller.current) ro.observe(scroller.current);
    return () => ro.disconnect();
  }, [span]);
  // 表を動かした（日が替わった）・幅が変わった：同じ見た目の位置に置き直す
  useLayoutEffect(() => setX(off.current), [from.getTime(), cw, allDay.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const el = weekRef.current;
    if (!el) return;
    let idle = 0;
    let anim = 0;
    let horizontal = false;
    const shift = (n: number) => {
      swiped.current = true;
      shiftRef.current?.(n);
    };
    const snap = () => {
      horizontal = false;
      const w = cwRef.current;
      if (!w) return;
      const n = Math.round(off.current / w);
      const a = off.current;
      const b = n * w;
      const t0 = performance.now();
      const step = (t: number) => {
        const k = Math.min(1, (t - t0) / 180);
        off.current = a + (b - a) * (1 - Math.pow(1 - k, 3));
        setX(off.current);
        if (k < 1) {
          anim = requestAnimationFrame(step);
          return;
        }
        anim = 0;
        off.current = 0;
        if (n) shift(n);
        else setX(0);
      };
      anim = requestAnimationFrame(step);
    };
    const onWheel = (e: WheelEvent) => {
      // 横の動きが縦より大きいときだけ（いったん横に動き出したら、止まるまで横として扱う）
      if (!horizontal && Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      const w = cwRef.current;
      if (!w) return;
      e.preventDefault();
      horizontal = true;
      userScrolled.current = true;
      if (anim) cancelAnimationFrame(anim), (anim = 0);
      off.current += e.deltaX;
      // 7 日を越えて動いたら、表そのものを 7 日動かす（見た目の位置は変えない）
      const n = spanRef.current;
      if (off.current >= n * w) {
        off.current -= n * w;
        shift(n);
      } else if (off.current <= -n * w) {
        off.current += n * w;
        shift(-n);
      } else setX(off.current);
      clearTimeout(idle);
      idle = window.setTimeout(snap, 120);
    };
    // 17.39 指で左右に払うと、見えている日数だけ前後へ（スマホ）
    let t0: { x: number; y: number } | null = null;
    const onTouchStart = (e: TouchEvent) => {
      t0 = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    };
    const onTouchEnd = (e: TouchEvent) => {
      if (!t0) return;
      const dx = e.changedTouches[0].clientX - t0.x;
      const dy = e.changedTouches[0].clientY - t0.y;
      t0 = null;
      if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      shift(dx < 0 ? spanRef.current : -spanRef.current);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchend", onTouchEnd);
      clearTimeout(idle);
      if (anim) cancelAnimationFrame(anim);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const todayKey = dayKey(now);
  return (
    <div className="cal-week slide" ref={weekRef} style={{ "--colw": `${cw}px`, "--cols": span * 3 } as React.CSSProperties}>
      <div className="cal-week-head" ref={headRef}>
        <span className="cal-gut" />
        {strip.map((d) => (
          <button type="button" key={dayKey(d)} className={`cal-week-day${dayKey(d) === todayKey ? " today" : ""}`}
            aria-current={dayKey(d) === todayKey ? "date" : undefined} aria-label={`${fullDate(d)}の日表示`}
            tabIndex={d >= from && d < addDays(from, span) && span > 1 ? 0 : -1}
            disabled={span === 1} onClick={() => onDay(d)}>
            <small>{WD[d.getDay()]}</small>
            <b>{d.getDate()}</b>
          </button>
        ))}
      </div>
      {allDay.length > 0 && (
        <div className="cal-allday" ref={alldayRef}>
          <span className="muted small cal-gut" style={{ gridColumn: 1, gridRow: 1 }}>
            終日
          </span>
          {allDayBars(allDay, days).map(({ it, from: c0, to: c1, row }) => (
            <button
              key={it.id}
              type="button"
              onMouseEnter={(ev) => hoverOn(it, ev.currentTarget)}
              onMouseLeave={hoverOff}
              aria-label={`${it.title}　${monthDay(new Date(it.start))} ${it.event?.allDay ? "終日" : spanText(new Date(it.start), endOf(it))}`}
              className={`cal-allday-ev${selectedId && it.event?.id === selectedId ? " selected" : ""}${it.event?.myResponse ? ` rsvp-${it.event.myResponse}` : ""}`}
              style={{ "--ev": it.color, gridColumn: `${c0 + span + 2} / ${c1 + span + 3}`, gridRow: row + 1 } as React.CSSProperties}
              onClick={(ev) => open(it, undefined, ev.currentTarget.getBoundingClientRect())}
            >
              {it.calColor && <i className="cal-ev-cal" style={{ background: it.calColor }} aria-hidden="true" />}
              {it.title}
            </button>
          ))}
        </div>
      )}
      {hover && !drag && <HoverCard it={hover.it} rect={hover.rect} calendars={mac?.calendars ?? []} />}
      <div className="cal-week-body" ref={scroller} onWheel={() => (userScrolled.current = true)} onPointerDown={() => (userScrolled.current = true)}>
        <div className="cal-hours" style={{ height: 24 * HOUR_PX }}>
          {Array.from({ length: 24 }, (_, h) => (
            <span key={h} style={{ top: h * HOUR_PX }}>
              {p2(h)}:00
            </span>
          ))}
        </div>
        {strip.map((d) => {
          const { list, clips, place } = perDay.get(dayKey(d))!;
          const clip = (i: CalendarItem) => clips.get(i)!;
          const gut = canWrite ? CREATE_GUTTER_PX : 0;
          const isToday = dayKey(d) === todayKey;
          return (
            <div
              key={dayKey(d)}
              data-day={dayKey(d)}
              className={`cal-col${isToday ? " today" : ""}${d.getDay() === 6 || d.getDay() === 0 ? " weekend" : ""}${canWrite ? " can-create" : ""}`}
              style={{ height: 24 * HOUR_PX }}
              onMouseDown={(e) => {
                const strip = (e.target as HTMLElement).classList?.contains("cal-add-strip");
                if (!canWrite || e.button !== 0 || (e.target !== e.currentTarget && !strip)) return;
                e.preventDefault();
                if (blocked?.()) return;
                const m = snap(minOf(e, e.currentTarget) - SNAP_MIN / 2);
                setDrag({ kind: "new", day: d, a: m, b: m + 60 });
              }}
            >
              {Array.from({ length: 24 }, (_, h) => (
                <i key={h} className="cal-hline" style={{ top: h * HOUR_PX }} />
              ))}
              {gut > 0 && <i className="cal-add-strip" style={{ width: gut }} title="押す・ドラッグで、この時間に新しい予定を作る" />}
              {isToday && <i className="cal-now" style={{ top: ((now.getHours() * 60 + now.getMinutes()) / 60) * HOUR_PX }} />}
              {!drag && draft && dayKey(new Date(draft.start)) === dayKey(d) && (
                <div
                  className="cal-ghost draft"
                  style={{
                    top: ((new Date(draft.start).getHours() * 60 + new Date(draft.start).getMinutes()) / 60) * HOUR_PX,
                    height: Math.max(SNAP_MIN, (new Date(draft.end).getTime() - new Date(draft.start).getTime()) / 60000) / 60 * HOUR_PX,
                  }}
                >
                  <b>{draft.title || "（新しい予定）"}</b>
                  <br />
                  {hm(new Date(draft.start))}–{hm(new Date(draft.end))}
                </div>
              )}
              {drag?.kind === "new" && dayKey(drag.day) === dayKey(d) && (
                <div className="cal-ghost" style={{ top: (Math.min(drag.a, drag.b) / 60) * HOUR_PX, height: Math.max(SNAP_MIN, Math.abs(drag.b - drag.a)) / 60 * HOUR_PX }}>
                  {p2(Math.floor(Math.min(drag.a, drag.b) / 60))}:{p2(Math.min(drag.a, drag.b) % 60)}–{p2(Math.floor(Math.max(drag.a, drag.b) / 60))}:{p2(Math.max(drag.a, drag.b) % 60)}
                </div>
              )}
              {list.map((it) => {
                const c = clip(it);
                const s = c.s;
                const e = c.e;
                // 日をまたいで切った予定は、ドラッグで動かさない（押すと開く）
                const movable = !c.cut;
                const dragging = drag && drag.kind !== "new" && drag.it.id === it.id && drag.moved ? drag : null;
                // ドラッグ中は、動かした先の時刻で描く（上の端：始まり、下の端：終わり、本体：両方）
                const pv = dragging ? dragTimes(dragging.kind, s.getTime(), e.getTime(), dragging.dy, 0) : null;
                const ps = pv ? new Date(pv.ns) : s;
                const pe = pv ? new Date(pv.ne) : e;
                const top = ((ps.getHours() * 60 + ps.getMinutes()) / 60) * HOUR_PX;
                const h = Math.max(14, ((pe.getTime() - ps.getTime()) / 3600000) * HOUR_PX - 4);
                const time = c.cut ? spanText(new Date(it.start), endOf(it)) : `${hm(ps)} – ${hm(pe)}`;
                const l = place.get(it.id) ?? { left: 0, width: 100 };
                const width = (cw - gut) * l.width / 100 - 4;
                const rec = it.hasTranscript || it.hasRecording || it.hasVideo || (it.source === "mac" && !!it.meetingId);
                const live = now >= s && now < e;
                const style: React.CSSProperties & { "--ev"?: string } = {
                  top: top + 2,
                  height: h,
                  // 右端の空き（gut）を除いた幅の中に並べる
                  left: dragging ? "2px" : `calc((100% - ${gut}px) * ${l.left / 100} + 2px)`,
                  width: dragging ? "calc(100% - 4px)" : `calc((100% - ${gut}px) * ${l.width / 100} - 4px)`,
                  transform: dragging?.dDays ? `translateX(calc(${dragging.dDays} * (100% + 4px)))` : undefined,
                  zIndex: dragging ? 50 : undefined,
                };
                if (it.color) style["--ev"] = it.color;
                return (
                  <button
                    key={it.id}
                    type="button"
                    tabIndex={d >= from && d < addDays(from, span) ? 0 : -1}
                    aria-label={`${monthDay(d)}　${it.title}　${time}${rec ? live ? "　記録中" : "　記録あり" : ""}`}
                    className={`cal-ev${h < 36 ? " short" : h >= 48 ? " long" : ""}${rec ? " rec" : ""}${live ? " live" : ""}${it.source === "crm" ? " crm" : ""}${it.source === "mac" || it.color ? " mac" : ""}${dragging ? " dragging" : ""}${width < 64 ? " narrow" : ""}${it.event?.myResponse ? ` rsvp-${it.event.myResponse}` : ""}${selectedId && it.event?.id === selectedId ? " selected" : ""}`}
                    style={style}
                    onMouseDown={(ev) => {
                      hoverOff();
                      if (it.event && movable) startItemDrag(ev, it, d, "move");
                    }}
                    onMouseEnter={(ev) => !drag && hoverOn(it, ev.currentTarget)}
                    onMouseLeave={hoverOff}
                    onClick={(ev) => (ev.detail === 0 || !editable(it) || !movable) && open(it, undefined, ev.currentTarget.getBoundingClientRect())}
                  >
                    <b>
                      {it.calColor && <i className="cal-ev-cal" style={{ background: it.calColor }} title="カレンダーの色" aria-hidden="true" />}
                      {it.title}
                    </b>
                    {(h >= 36 || (span === 1 && width > 200) || dragging) && (
                      <small className={dragging ? "cal-ev-time-live" : undefined}>
                        {width < 92 && !dragging ? hm(ps) : time}
                      </small>
                    )}
                    {rec && <i className={`cal-ev-mark${live ? " live" : ""}`} title={live ? "記録中" : "記録あり"} aria-label={live ? "記録中" : "記録あり"} />}
                    {editable(it) && movable && (
                      <>
                        <span className="cal-ev-resize top" aria-hidden="true" title="ドラッグで始まりを変える" onMouseDown={(ev) => startItemDrag(ev, it, d, "resize-top")} />
                        <span className="cal-ev-resize" aria-hidden="true" title="ドラッグで終わりを変える" onMouseDown={(ev) => startItemDrag(ev, it, d, "resize")} />
                      </>
                    )}
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MonthView({ anchor, from, to, items, open, onPick, onDay }: {
  anchor: Date;
  from: Date;
  to: Date;
  items: CalendarItem[];
  open: (it: CalendarItem, list?: CalendarItem[]) => void;
  onPick: (day: Date) => void;
  onDay: (day: Date) => void;
}) {
  const sel = dayKey(anchor);
  const grid: Date[] = [];
  const byDay = new Map<string, CalendarItem[]>();
  for (let d = from; d < to; d = addDays(d, 1)) {
    grid.push(d);
    const next = addDays(d, 1);
    byDay.set(dayKey(d), items.filter((it) => new Date(it.start) < next && endOf(it) > d).sort((a, b) => Date.parse(a.start) - Date.parse(b.start)));
  }
  const today = dayKey(new Date());
  const list = byDay.get(sel) ?? [];
  // 月の表の右に、選んだ日の会議を並べる（サイドピーク）。狭い画面では表の下
  return (
    <div className="cal-month">
      <section className="cal">
        <div className="cal-grid" role="group" aria-label="日付を選択">
          {[...WD.slice(1), WD[0]].map((w) => (
            <span key={w} className="cal-wd">
              {w}
            </span>
          ))}
          {grid.map((d) => {
            const k = dayKey(d);
            const its = byDay.get(k) ?? [];
            return (
              <button
                key={k}
                type="button"
                className={`cal-day${d.getMonth() !== anchor.getMonth() ? " out" : ""}${k === sel ? " sel" : ""}${k === today ? " today" : ""}`}
                aria-pressed={k === sel}
                aria-current={k === today ? "date" : undefined}
                aria-label={`${monthDay(d)} 予定${its.length}件`}
                onClick={() => onPick(d)}
              >
                <span className="cal-num">{d.getDate()}</span>
                {its.length > 0 && <small className="cal-chip-count">{its.length}件</small>}
                <span className="cal-chips">
                  {its.slice(0, 3).map((i) => (
                    <span key={i.id} className={`cal-chip${i.hasTranscript || i.hasRecording || i.hasVideo ? " rec" : ""}`}>
                      {i.title}
                    </span>
                  ))}
                  {its.length > 3 && <span className="cal-extra">ほか{its.length - 3}件</span>}
                </span>
              </button>
            );
          })}
        </div>
      </section>
      <aside className="cal-peek" aria-label="選んだ日の予定">
        <div className="cal-peek-head">
          <h2 className="cal-peek-date">
            {monthDay(anchor)}（{WD[anchor.getDay()]}）
          </h2>
          <span className="small muted">{list.length}件</span>
          <button className="mm-btn mm-sm mm-ghost" type="button" onClick={() => onDay(anchor)}>日表示へ <Icon name="chevron-right" /></button>
        </div>
        {list.length === 0 ? (
          <p className="empty">この日の予定はありません。</p>
        ) : (
          <ul className="cal-peek-list">
            {list.map((it) => {
              const body = (
                <>
                  <span className="cal-peek-time mono">
                    {it.event?.allDay ? "終日" : `${hm(new Date(it.start))} – ${hm(endOf(it))}`}
                  </span>
                  <span className="cal-peek-title">{it.title}</span>
                  <span className="cal-peek-tags">
                    <RecordCell it={it} />
                  </span>
                </>
              );
              return (
                <li key={it.id}>
                  {it.meetingId || it.event ? (
                    <>
                      <button type="button" className="cal-peek-row" onClick={() => open(it, list)}>
                        {body}
                      </button>
                      {!it.meetingId && <JoinCell it={it} />}
                    </>
                  ) : (
                    <div className="cal-peek-row static">
                      {body}
                      <JoinCell it={it} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </aside>
    </div>
  );
}

/** 17.19 予定にカーソルを合わせたときの小さな詳細（題名・時刻・カレンダー・場所と会議 URL・参加者・出欠・記録） */
function HoverCard({ it, rect, calendars }: { it: CalendarItem; rect: DOMRect; calendars: { id: string; title: string; account: string; color: string }[] }) {
  const ev = it.event;
  const s = new Date(it.start);
  const e = endOf(it);
  const cal = ev ? calendars.find((c) => c.id === ev.calendarId) : undefined;
  const W = 300;
  const vw = window.innerWidth;
  const left = rect.right + 8 + W <= vw - 8 ? rect.right + 8 : Math.max(8, rect.left - 8 - W);
  const top = Math.max(8, Math.min(rect.top, window.innerHeight - 220));
  const guests = ev ? ev.attendees.filter((a) => !a.self) : [];
  const RS: Record<string, string> = { accepted: "参加", tentative: "未定", declined: "不参加", needsAction: "未回答" };
  const date = `${s.getMonth() + 1}/${s.getDate()}（${WD[s.getDay()]}）`;
  return (
    <div className="cal-hover" role="tooltip" style={{ left, top, width: W, "--ev": it.color ?? "var(--ink)" } as React.CSSProperties}>
      <div className="cal-hover-title">
        <span className="cal-swatch" style={{ background: it.color ?? "var(--ink)" }} aria-hidden="true" />
        <b>{it.title}</b>
      </div>
      <div className="cal-hover-row">{ev?.allDay ? `${date} 終日` : `${date} ${hm(s)}–${hm(e)}`}</div>
      {cal && (
        <div className="cal-hover-row muted cal-hover-cal">
          {it.calColor && <span className="cal-swatch" style={{ background: it.calColor }} aria-hidden="true" />}
          {cal.account}・{cal.title}
          {it.calColor && "（予定の色を変えています）"}
        </div>
      )}
      {ev?.alsoIn && ev.alsoIn.length > 0 && <div className="cal-hover-row muted">ほかに：{ev.alsoIn.join("、")}</div>}
      {ev?.location && <div className="cal-hover-row">{ev.location}</div>}
      {it.meetingUrl && <div className="cal-hover-row mono small">{it.meetingUrl.replace("https://", "")}</div>}
      {guests.length > 0 && (
        <div className="cal-hover-row">
          参加者 {guests.length}人：{guests.slice(0, 4).map((a) => `${a.name || a.email}${a.response && a.response !== "accepted" ? `（${RS[a.response] ?? a.response}）` : ""}`).join("、")}
          {guests.length > 4 ? " ほか" : ""}
        </div>
      )}
      {ev?.myResponse && !ev.organizerIsSelf && <div className="cal-hover-row">自分：{RS[ev.myResponse] ?? ev.myResponse}</div>}
      {it.meetingId && <div className="cal-hover-row cal-hover-rec">● 記録あり{it.hasSummary ? "・要約あり" : ""}</div>}
      {!ev && it.people && <div className="cal-hover-row">{it.people}</div>}
    </div>
  );
}
