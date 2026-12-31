import { meetingStart } from "../meetingStart";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hasAny, matchRanges, norm, terms } from "../searchText";
import { api, errorMessage, isWeb, on } from "../api";
import { canShareTab } from "../capture/capture";
import { getRecMode, setRecMode, type RecMode } from "../recmode";
import type { EngineId, MeetingSummary } from "../types";
import { fmtShort } from "../format";
import { navigate, useMeetingModal } from "../router";
import { Icon } from "../components/Icon";
import { AudioCheck } from "../components/AudioCheck";
import { MeetingControls, MeetingDialog, type MeetingPanel } from "./MeetingControls";
import { MeetingScreen } from "./MeetingScreen";
import { LANDSCAPE_PHONE } from "./Detail";
import "./meeting-home.css";
import { ImportDialog } from "../components/ImportDialog";
import { TodayEvents } from "../components/TodayEvents";
import { useConsent } from "../components/Consent";

/** 一覧に出す項目（日時・会議名はいつも出す）。選んだものはこの端末に覚える */
type Col = "people" | "summary" | "badges" | "duration";
const COLS: [Col, string][] = [
  ["people", "参加者"],
  ["summary", "要約"],
  ["badges", "記録の種類（字幕・録音・録画・要約）"],
  ["duration", "長さ"],
];
const COLS_KEY = "myrec.history.cols";
const COLS_DEFAULT: Col[] = ["people", "summary", "badges", "duration"];
function loadCols(): Col[] {
  try {
    const v = JSON.parse(localStorage.getItem(COLS_KEY) ?? "null");
    if (Array.isArray(v)) return COLS.map(([c]) => c).filter((c) => v.includes(c));
  } catch {
    /* 読めなければ既定 */
  }
  return COLS_DEFAULT;
}

/** find_meeting_url の reason を短い文にする（reason の値は CONTRACTS で未定義なので緩く判定） */
function findFailMessage(reason: string | undefined, browser: string): string {
  const r = (reason ?? "").toLowerCase();
  if (/not.?running|running|起動/.test(r)) return `${browser || "ブラウザ"}が起動していません`;
  if (/auth|permi|denied|allow|-1743|許可/.test(r)) return "システム設定 › プライバシーとセキュリティ › オートメーション で myrec を許可してください";
  return "会議のタブが見つかりませんでした";
}

/** タブの題名から会議名らしい部分を取り出す（「Meet - 週次定例」→「週次定例」）。会議コードだけなら空 */
function titleFromTab(t: string | null): string {
  if (!t) return "";
  const s = t
    .replace(/^Meet\s*[-–—]\s*/i, "")
    .replace(/\s*[-–—|]\s*(Zoom|Microsoft Teams|Webex|Google Meet)$/i, "")
    .trim();
  if (/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(s) || /^(Zoom|Microsoft Teams|Webex|Google Meet|Meet)$/i.test(s)) return "";
  return s;
}

type Kind = "all" | "transcript" | "recording" | "video" | "summary";
const KINDS: [Kind, string][] = [
  ["all", "すべて"],
  ["transcript", "字幕"],
  ["recording", "録音"],
  ["video", "録画"],
  ["summary", "要約"],
];

const hasText = (s: string, q: string) => !!q && hasAny(s, q);

/** 一致した部分を強調する */
function Hl({ text, q }: { text: string; q: string }) {
  const rs = q ? matchRanges(text, q) : [];
  if (!rs.length) return <>{text}</>;
  const parts: ReactNode[] = [];
  let at = 0;
  rs.forEach(([s, e], k) => {
    parts.push(text.slice(at, s), <mark key={k} className="hl">{text.slice(s, e)}</mark>);
    at = e;
  });
  parts.push(text.slice(at));
  return <>{parts}</>;
}

/** 探している人・絞り込んだ人を先頭に */
function orderPeople(names: string[], q: string, person: string): string[] {
  const top = (n: string) => (n === person || hasText(n, q) ? 0 : 1);
  return [...names].sort((a, b) => top(a) - top(b));
}

/** 一覧の見出し：今日・昨日・今週・先週・それより前は月ごと */
function dateGroup(iso: string): string {
  const d = new Date(iso);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const today = day(new Date());
  const diff = Math.round((today - day(d)) / 86_400_000);
  if (diff <= 0) return "今日";
  if (diff === 1) return "昨日";
  const dow = (new Date().getDay() + 6) % 7; // 月曜を週の始まりに
  if (diff <= dow) return "今週";
  if (diff <= dow + 7) return "先週";
  return d.getFullYear() === new Date().getFullYear() ? `${d.getMonth() + 1}月` : `${d.getFullYear()}年${d.getMonth() + 1}月`;
}

interface Props {
  meetingId?: string;
  /** navigate 事件で focus が来たときに変わる値。null なら何もしない */
  focusUrl?: number | null;
  onFocused?: () => void;
}

export function Home({ meetingId, focusUrl = null, onFocused }: Props) {
  const [title, setTitle] = useState("");
  const [recMode, setRecModeState] = useState<RecMode>(getRecMode);
  const tabOk = isWeb && canShareTab();
  const [url, setUrl] = useState("");
  const [engine, setEngine] = useState<EngineId>("mac");
  const [busy, setBusy] = useState<"tr" | "bot" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  const [calendarEnabled, setCalendarEnabled] = useState<boolean | null>(null);
  const [browser, setBrowser] = useState("");
  const [finding, setFinding] = useState(false);
  const [findMsg, setFindMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const [consentDialog, askConsent] = useConsent();
  const [loggedIn, setLoggedIn] = useState<boolean | null>(null);
  const audioChecked = (() => {
    try {
      return localStorage.getItem("myrec.audioChecked") === "1";
    } catch {
      return true;
    }
  })();
  const [query, setQuery] = useState("");
  const [panel, setPanel] = useState<MeetingPanel | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [resultQuery, setResultQuery] = useState("");
  const [list, setList] = useState<MeetingSummary[] | null>(null);
  // 一覧は最初の10件だけ出し、「もっと見る」で20件ずつ足す。検索の言葉を変えたら戻す
  const [limit, setLimit] = useState(10);
  const [kind, setKind] = useState<Kind>("all");
  const [person, setPerson] = useState("");
  const [cols, setColsState] = useState<Col[]>(loadCols);
  const setCols = (c: Col[]) => {
    setColsState(c);
    try {
      localStorage.setItem(COLS_KEY, JSON.stringify(c));
    } catch {
      /* 覚えられなくても表示は変える */
    }
  };
  const show = (c: Col) => cols.includes(c);
  const historyRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setLimit(10);
    if (historyRef.current) historyRef.current.scrollTop = 0;
  }, [query, kind, person]);
  // 参加者の選択肢：一覧に出てくる人を、出てくる回数の多い順に
  const peopleOptions = useMemo(() => {
    const n = new Map<string, number>();
    for (const m of list ?? []) for (const p of new Set((m.people ?? "").split("、").filter(Boolean))) n.set(p, (n.get(p) ?? 0) + 1);
    const options = [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ja")).slice(0, 50);
    if (person && !options.some(([name]) => name === person)) options.push([person, n.get(person) ?? 0]);
    return options;
  }, [list, person]);
  const filtered = useMemo(
    () =>
      list?.filter(
        (m) =>
          (kind === "all" || (kind === "video" ? m.hasVideo : kind === "recording" ? m.hasRecording : kind === "summary" ? m.hasSummary : m.hasTranscript)) &&
          (!person || (m.people ?? "").split("、").includes(person)),
      ) ?? null,
    [list, kind, person],
  );
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!isWeb) api.getSettings().then(
      (s) => {
        setLoggedIn(!!s.serverUrl && s.serverTokenSet);
        setEngine(s.defaultEngine);
        setCalendarEnabled(!!s.calendarEnabled);
        setBrowser(s.browser);
      },
      () => setCalendarEnabled(false),
    );
  }, []);
  const [liveStatus, setLiveStatus] = useState<{ id: string; live: boolean } | null>(null);
  const onLiveChange = useCallback((id: string, live: boolean) => setLiveStatus({ id, live }), []);
  const live = !!meetingId && (liveStatus?.id === meetingId
    ? liveStatus.live
    : !!list?.some((m) => m.id === meetingId && m.status === "active"));
  useEffect(() => {
    // 記録中は履歴を隠す。字幕が届くたびに一覧を読み直さない。
    if (live) return;
    return on("meeting_changed", () => setTick((t) => t + 1));
  }, [live]);

  useEffect(() => {
    if (live) return;
    let alive = true;
    const t = window.setTimeout(
      () => {
        api.listMeetings(query.trim() || undefined).then(
          (l) => { if (alive) { setList(l); setResultQuery(query); setListError(null); } },
          (e) => alive && setListError(errorMessage(e)),
        );
      },
      query ? 200 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query, tick, live]);

  // 通知やショートカットからも、入力できる状態で録音ボットのURL欄を開く。
  useEffect(() => {
    if (focusUrl == null) return;
    setPanel("bot");
    urlRef.current?.focus();
    onFocused?.();
  }, [focusUrl, onFocused]);

  const findUrl = async () => {
    setFinding(true);
    setFindMsg(null);
    try {
      const r = await api.findMeetingUrl();
      if (r.url) {
        setUrl(r.url);
        setUrlError(null);
        const t = titleFromTab(r.title);
        if (t) setTitle((name) => name.trim() ? name : t);
        setFindMsg({ ok: true, text: `${browser || "ブラウザ"}のタブから取得しました` });
      } else {
        setFindMsg({ ok: false, text: findFailMessage(r.reason, browser) });
      }
    } catch (e) {
      setFindMsg({ ok: false, text: `取得できませんでした：${errorMessage(e)}` });
    } finally {
      setFinding(false);
    }
  };

  const startTranscription = async () => {
    setBusy("tr");
    setError(null);
    try {
      const started = await meetingStart.run(async () => {
        const local = await api.webLiveMeeting();
        if (local) return { id: local };
        if (!(await askConsent())) return null;
        const m = await api.createMeeting(title.trim(), url.trim());
        await api.startTranscription(m.id, isWeb ? "openai" : engine);
        return m;
      });
      if (started) { setTitle(""); setUrl(""); setFindMsg(null); setPanel(null); }
    } catch (e) {
      setError(`文字起こしを開始できませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const callBot = async () => {
    if (!url.trim()) {
      setUrlError("録音ボットを呼ぶには、会議URLを入力してください。");
      urlRef.current?.focus();
      return;
    }
    setUrlError(null);
    setBusy("bot");
    setError(null);
    try {
      const started = await meetingStart.run(async () => {
        const m = await api.createMeeting(title.trim(), url.trim());
        await api.callBot(m.id, url.trim());
        return m;
      });
      if (started) { setTitle(""); setUrl(""); setFindMsg(null); setPanel(null); }
    } catch (e) {
      setError(`録音ボットを呼べませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const workspace = useRef<HTMLDivElement>(null);
  const modal = useMeetingModal();
  const [narrow, setNarrow] = useState(false);
  const [folded, setFolded] = useState(false);
  const [mobileList, setMobileList] = useState(!meetingId);
  const historyOpen = !live && (narrow ? mobileList : !folded);
  useLayoutEffect(() => {
    const box = workspace.current!;
    const phone = window.matchMedia(LANDSCAPE_PHONE);
    const resize = () => setNarrow(box.clientWidth <= 710 || phone.matches);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    setMobileList(!meetingId);
    if (!meetingId) setFolded(false);
  }, [meetingId]);
  useEffect(() => {
    if (live || modal) setPanel(null);
  }, [live, modal]);

  // 初回は直近の終了済み会議。会議中の項目は自動で開かず、利用者が選んだ時だけ全幅にする。
  const filtering = !!query || kind !== "all" || !!person;
  const [autoId, setAutoId] = useState<string>();
  const matched = filtered?.find((m) => m.id === autoId && m.status !== "active");
  const preferred = matched ?? filtered?.find((m) => m.status === "ended") ?? filtered?.find((m) => m.status === "interrupted");
  const selected = meetingId ?? preferred?.id;
  useEffect(() => {
    if (!meetingId && preferred) setAutoId(preferred.id);
  }, [meetingId, preferred]);
  // 外から来た会議のURLは検索結果に含まれなくても優先する。
  const filteringFrom = useRef<string>();
  const changeFilter = () => { filteringFrom.current = meetingId; };
  useEffect(() => {
    if (!filtered || query !== resultQuery || !filteringFrom.current) return;
    if (filteringFrom.current === meetingId && !filtered.some((m) => m.id === meetingId)) navigate({ name: "home" });
    filteringFrom.current = undefined;
  }, [filtered, query, resultQuery, meetingId]);
  const reset = () => { setKind("all"); setPerson(""); setQuery(""); };
  const choose = (id: string) => {
    filteringFrom.current = undefined;
    navigate({ name: "meeting", id });
    if (narrow) {
      setMobileList(false);
      document.querySelector<HTMLButtonElement>("#meeting-history-toggle button")?.focus({ preventScroll: true });
    }
  };
  // 追加読み込みや同期で閲覧位置を戻さない。選択が変わったときだけ対象の行へ移る。
  const revealed = useRef<string>();
  const focusRow = useRef(false);
  useLayoutEffect(() => {
    if (!historyOpen || !selected || !filtered || revealed.current === selected) return;
    const index = filtered.findIndex((m) => m.id === selected);
    if (index < 0) return;
    if (index >= limit) {
      setLimit(10 + 20 * Math.ceil((index - 9) / 20));
      return;
    }
    const row = historyRef.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    row?.scrollIntoView({ block: "nearest" });
    if (focusRow.current) row?.focus({ preventScroll: true });
    focusRow.current = false;
    revealed.current = selected;
  }, [selected, historyOpen, limit, filtered]);
  useEffect(() => {
    if (live || modal || panel || !filtered?.length) return;
    const move = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.isComposing) return;
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      const target = e.target as HTMLElement | null;
      if (target?.isContentEditable || target?.closest("input, textarea, select, video, [role=menu], [role=slider], [role=separator]") ||
          document.querySelector("dialog[open], .mm-backdrop, .menu")) return;
      const index = filtered.findIndex((m) => m.id === selected);
      const row = filtered[index + (e.key === "ArrowUp" ? -1 : 1)];
      if (!row) return;
      e.preventDefault();
      focusRow.current = !narrow && row.status !== "active" && !!target?.closest(".mh-entries");
      navigate({ name: "meeting", id: row.id });
    };
    window.addEventListener("keydown", move);
    return () => window.removeEventListener("keydown", move);
  }, [live, modal, panel, filtered, selected, narrow]);

  const close = () => setPanel(null);
  const open = (name: MeetingPanel) => { setError(null); setPanel(name); };
  const startHint = [
    title.trim() || "文字起こしを開始",
    isWeb ? (tabOk && recMode === "online" ? "オンライン会議" : "対面（マイクだけ）")
      : engine === "openai" ? "OpenAI" : "Mac 内蔵",
  ].join(" ・ ");
  const q = query.trim();
  return (
    <>
      {!live && <MeetingControls historyOpen={historyOpen} toggle={() => narrow ? setMobileList(!mobileList) : setFolded(!folded)}
        open={open} start={() => void startTranscription()} busy={busy} startHint={startHint} />}
      {error && !panel && (
        <div className="mh-line mh-alert" role="alert">
          <span>{error}</span>
          <button type="button" className="mm-btn mm-sm" onClick={() => setError(null)} aria-label="閉じる"><Icon name="x" /></button>
        </div>
      )}
      <div className="mh-workspace" ref={workspace}>
        <aside className="mh-history" aria-labelledby="hist-h" id="mh-history" hidden={!historyOpen}>
          <div className="mh-filters">
            <div className="mh-line mh-heading">
              <h2 id="hist-h">会議履歴</h2>
              <span aria-live="polite">{filtered && `${filtered.length}件`}</span>
              <button type="button" className="mm-btn mm-sm mm-ghost" onClick={() => open("fields")} aria-haspopup="dialog">
                <Icon name="sliders" />表示する項目
              </button>
            </div>
            <label className="mh-search">
              <Icon name="search" />
              <input type="search" className="mm-input" aria-label="会議名・参加者・発言・要約で検索"
                placeholder="会議名・参加者・発言・要約で検索" value={query} onChange={(e) => { changeFilter(); setQuery(e.target.value); }} />
            </label>
            <div className="mm-segment mh-kinds" role="group" aria-label="記録の種類で絞り込む">
              {KINDS.map(([k, label]) => (
                <button key={k} type="button" aria-pressed={kind === k} onClick={() => { changeFilter(); setKind(k); }}>{label}</button>
              ))}
            </div>
            <div className="mh-line mh-filter-extras">
              {(peopleOptions.length > 0 || person) && (
                <select className="mm-input" aria-label="参加者で絞り込む" value={person}
                  onChange={(e) => { changeFilter(); setPerson(e.target.value); }}>
                  <option value="">参加者：すべて</option>
                  {peopleOptions.map(([name, n]) => <option key={name} value={name}>{name}（{n}件）</option>)}
                </select>
              )}
              {filtering && <button type="button" className="mm-btn mm-sm" aria-label="絞り込みを解除" onClick={reset}>解除</button>}
              {!isWeb && <button type="button" className="mm-btn mm-sm mm-ghost" onClick={() => open("today")} aria-haspopup="dialog">
                <Icon name="calendar" />今日の予定
              </button>}
            </div>
          </div>
          <div className="mh-scroller" ref={historyRef}>
            {!audioChecked && (
              <div className="mh-check" role="note">
                <b>はじめに音声の確認をしましょう</b>
                <span>{isWeb && !tabOk ? "マイクの許可と声の入り方を確認できます。" : "マイクの許可と自分の声・ブラウザの音を確認できます。"}</span>
                <button className="mm-btn mm-secondary mm-sm" type="button" onClick={() => open("mic")}>音声の確認へ</button>
              </div>
            )}
            {!isWeb && loggedIn === false && (
              <div className="mh-check" role="note">
                <span>Mac 内蔵の文字起こしを使えます。同期と録音ボットにはサーバーへのログインが必要です。</span>
                <a className="mm-btn mm-secondary mm-sm" href="#/settings">ログインへ</a>
              </div>
            )}
            {listError && <p className="mm-status mm-error" role="alert">
              {listError} <button type="button" className="mm-btn mm-sm" onClick={() => setTick((t) => t + 1)}>再読み込み</button>
            </p>}
            {!filtered ? !listError && <p className="empty">読み込んでいます…</p> : filtered.length === 0 ? (
              <p className="empty">{query ? `「${query}」に一致する会議はありません。` : filtering ? "条件に合う会議はありません。" : "まだ会議はありません。"}</p>
            ) : (
              <ul className="mh-entries">
                {filtered.slice(0, limit).map((m, i, arr) => {
                  const group = dateGroup(m.startedAt);
                  const names = (m.people ?? "").split("、").filter(Boolean);
                  const emailHit = q && !names.some((n) => hasText(n, q)) ? (m.emails ?? "").split("、").find((e) => hasText(e, q)) : undefined;
                  const seen = norm([m.title, ...names, m.emails ?? "", show("summary") ? (m.summaryText ?? "") : ""].join("\n"));
                  const textHit = !!q && terms(q).some((t) => !seen.includes(t));
                  const tags = show("badges") ? [m.hasTranscript && "字幕", m.hasRecording && "録音", m.hasVideo && "録画",
                    !!m.captureCount && `画像 ${m.captureCount}`, m.hasSummary && "要約"].filter(Boolean).join("・") : "";
                  return (
                    <li key={m.id}>
                      {(i === 0 || dateGroup(arr[i - 1].startedAt) !== group) && <h3>{group}</h3>}
                      <button type="button" className="mm-item" aria-pressed={m.id === selected} onClick={() => choose(m.id)}>
                        <small>
                          <span>{fmtShort(m.startedAt)}{show("duration") && m.durationMin != null ? ` · ${m.durationMin}分` : ""}</span>
                          {tags && <span>{tags}</span>}
                        </small>
                        <strong>
                          {m.status === "active" && <span className="badge badge-live">会議中</span>}
                          {m.status === "interrupted" && <span className="badge badge-err">中断</span>}
                          <Hl text={m.title} q={q} />
                        </strong>
                        {show("people") && names.length > 0 && (
                          <span title={names.join("、")}>
                            {orderPeople(names, q, person).slice(0, 3).map((n, j) => (
                              <Fragment key={n}>{j > 0 && "、"}<Hl text={n} q={q || person} /></Fragment>
                            ))}
                            {names.length > 3 && `　ほか${names.length - 3}名`}
                          </span>
                        )}
                        {show("summary") && m.summaryText && <span className="mh-summary"><Hl text={m.summaryText} q={q} /></span>}
                        {emailHit && <span><Hl text={emailHit} q={q} /></span>}
                        {textHit && <span className="mh-hit">発言・メモ・要約に一致</span>}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {filtered && filtered.length > limit && (
              <button type="button" className="mm-btn mm-ghost mh-more" onClick={() => setLimit((n) => n + 20)}>
                もっと見る（残り {filtered.length - limit} 件）
              </button>
            )}
          </div>
        </aside>
        <div className="mh-content main-fill" hidden={narrow && historyOpen}>
          {selected ? !modal && <MeetingScreen key={selected} id={selected} onLiveChange={onLiveChange} /> : (
            <div className="mh-empty">
              {listError ? <p role="alert">{listError}</p>
               : !filtered ? <p>読み込んでいます…</p>
               : filtered.length > 0 ? <>
                 <p>進行中の会議があります</p>
                 <button className="mm-btn mm-secondary" type="button" onClick={() => choose(filtered[0].id)}>会議に戻る</button>
               </> : filtering ? <>
                 <p>条件に合う会議はありません。</p>
                 <button type="button" className="mm-btn mm-secondary" onClick={reset}>絞り込みを解除</button>
               </> : <>
                 <Icon name="audio-lines" size={28} />
                 <h2>最初の会議を記録しましょう</h2>
                 <p>録音や文字起こしのファイルも取り込めます。</p>
                 <button type="button" className="mm-btn mm-secondary" onClick={() => open("record")}>会議名・録り方を指定</button>
               </>}
            </div>
          )}
        </div>
      </div>
      {panel === "fields" && (
        <MeetingDialog title="履歴に表示する項目" close={close}>
          <p className="mm-status">日時と会議名はいつも表示します。</p>
          <div>
            {COLS.map(([c, label]) => (
              <label key={c} className="mm-check">
                <input type="checkbox" checked={show(c)} onChange={(e) => setCols(e.target.checked
                  ? COLS.map(([x]) => x).filter((x) => x === c || show(x))
                  : cols.filter((x) => x !== c))} />
                {label}
              </label>
            ))}
          </div>
          <footer>
            <button type="button" className="mm-btn mm-ghost" onClick={() => setCols(COLS_DEFAULT)}>元に戻す</button>
            <button type="button" className="mm-btn mm-primary" onClick={close}>完了</button>
          </footer>
        </MeetingDialog>
      )}
      {panel === "import" && <ImportDialog onClose={close} />}
      {panel === "mic" && <MeetingDialog title="音声の確認" wide close={close}><AudioCheck /></MeetingDialog>}
      {panel === "today" && !modal && <MeetingDialog title="今日の予定" wide close={close}><TodayEvents enabled={calendarEnabled} /></MeetingDialog>}
      {(panel === "record" || panel === "bot") && (
        <MeetingDialog title={panel === "bot" ? "録音ボットを呼ぶ" : "今すぐ記録"} close={close}>
          <form onSubmit={(e) => {
            e.preventDefault();
            if (!busy && !finding) void (panel === "bot" ? callBot() : startTranscription());
          }}>
            <label className="mm-field">
              会議名（任意）
              <input className="mm-input" value={title} data-initial={panel === "record" ? "" : undefined}
                onChange={(e) => setTitle(e.target.value)} placeholder="例：週次定例" />
            </label>
            {panel === "record" ? (
              <>
                {tabOk && <div className="mm-segment" role="group" aria-label="録り方">
                  {([["online", "オンライン会議"], ["inperson", "対面（マイクだけ）"]] as const).map(([v, label]) => (
                    <button key={v} type="button" aria-pressed={recMode === v} onClick={() => { setRecMode(v); setRecModeState(v); }}>
                      {label}
                    </button>
                  ))}
                </div>}
                <p className="mm-status">
                  {isWeb ? recMode === "online" && tabOk
                    ? "OpenAI で文字にします。Chrome・Edge で会議のタブを選び、「タブの音声も共有する」をオンにしてください。"
                    : "マイクの音を OpenAI で文字にします。録音中は画面をつけたまま、このページを開いておいてください。停止すると音声も保存します。"
                    : <>自分のマイクとブラウザの音を分けて、{engine === "openai" ? "OpenAI" : "Mac 内蔵（無料）"}で文字にします。<a href="#/settings">設定</a>で変えられます。</>}
                </p>
                <footer>
                  <button type="button" className="mm-btn mm-ghost" onClick={() => open("mic")}>音声の確認へ</button>
                  <button type="submit" className="mm-btn mm-primary" disabled={busy !== null}>{busy ? "開始しています…" : "文字起こしを開始"}</button>
                </footer>
              </>
            ) : (
              <>
                <div className="mm-field">
                  <label htmlFor="url-in">会議URL</label>
                  <div className="mh-line mh-url">
                    <input id="url-in" ref={urlRef} className="mm-input" data-initial="" type="url" inputMode="url" value={url}
                      onChange={(e) => { setUrl(e.target.value); setUrlError(null); setFindMsg(null); }}
                      placeholder="https://meet.google.com/…" aria-invalid={!!urlError}
                      aria-describedby={urlError ? "url-err" : findMsg ? "url-find" : undefined} />
                    {!isWeb && (
                      <button type="button" className="mm-btn mm-secondary" onClick={findUrl} disabled={finding || busy !== null}>
                        {finding ? "探しています…" : "ブラウザから取得"}
                      </button>
                    )}
                  </div>
                  {urlError && <span id="url-err" className="mm-status mm-error" role="alert">{urlError}</span>}
                  {!urlError && findMsg && <span id="url-find" className={findMsg.ok ? "mm-status" : "mm-status mm-error"} role="status">{findMsg.text}</span>}
                </div>
                <p className="mm-status">ボットが参加者として会議に入り、録音だけします。会議名は「今すぐ記録」と共通です。</p>
                <footer>
                  <button type="submit" className="mm-btn mm-primary" disabled={busy !== null || finding}>{busy ? "呼んでいます…" : "録音ボットを呼ぶ"}</button>
                </footer>
              </>
            )}
            {error && <p className="mm-status mm-error" role="alert">{error}</p>}
          </form>
        </MeetingDialog>
      )}
      {consentDialog}
    </>
  );
}
