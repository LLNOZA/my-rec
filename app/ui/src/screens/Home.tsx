import { meetingStart } from "../meetingStart";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hasAny, matchRanges, norm, terms } from "../searchText";
import { api, errorMessage, isWeb, on } from "../api";
import { canShareTab } from "../capture/capture";
import { getRecMode, setRecMode, type RecMode } from "../recmode";
import type { EngineId, MeetingSummary } from "../types";
import { fmtShort } from "../format";
import { openMeeting } from "../router";
import { Sparkle } from "../components/Sparkle";
import { ImportDialog } from "../components/ImportDialog";
import { TodayEvents } from "../components/TodayEvents";
import { useConsent } from "../components/Consent";
import { Pop } from "../components/usePopup";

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

/** 一覧の「表示する項目」 */
function ColumnMenu({ cols, setCols }: { cols: Col[]; setCols: (c: Col[]) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const f = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", f);
    return () => document.removeEventListener("mousedown", f);
  }, [open]);
  return (
    <div className="more-menu col-menu" ref={ref}>
      <button type="button" className="btn btn-sm" aria-expanded={open} onClick={() => setOpen((o) => !o)} title="一覧に出す項目を選ぶ">
        表示する項目
      </button>
      {open && (
        <Pop className="more-pop" role="group" aria-label="一覧に出す項目" onKeyDown={(e) => e.key === "Escape" && setOpen(false)}>
          <p className="muted small" style={{ margin: "4px 10px 2px" }}>日時と会議名はいつも出ます</p>
          {COLS.map(([c, label]) => (
            <label key={c} className="col-opt">
              <input type="checkbox" checked={cols.includes(c)} onChange={(e) => setCols(e.target.checked ? COLS.map(([x]) => x).filter((x) => x === c || cols.includes(x)) : cols.filter((x) => x !== c))} />
              {label}
            </label>
          ))}
          <button type="button" onClick={() => setCols(COLS_DEFAULT)}>
            元に戻す
          </button>
        </Pop>
      )}
    </div>
  );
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

function PeopleIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" className="history-icon">
      <circle cx="6" cy="5.5" r="2.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M1.5 13.5c.6-2.4 2.3-3.6 4.5-3.6s3.9 1.2 4.5 3.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M10.8 3.3a2.3 2.3 0 0 1 0 4.4M12.2 9.9c1.2.5 2 1.6 2.3 3.6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

interface Props {
  /** navigate 事件で focus が来たときに変わる値。null なら何もしない */
  focusUrl?: number | null;
  onFocused?: () => void;
}

export function Home({ focusUrl = null, onFocused }: Props) {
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
  const [importing, setImporting] = useState(false);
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
  useEffect(() => setLimit(10), [query, kind, person]);
  // 参加者の選択肢：一覧に出てくる人を、出てくる回数の多い順に
  const peopleOptions = useMemo(() => {
    const n = new Map<string, number>();
    for (const m of list ?? []) for (const p of new Set((m.people ?? "").split("、").filter(Boolean))) n.set(p, (n.get(p) ?? 0) + 1);
    if (person && !n.has(person)) n.set(person, 0);
    return [...n.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ja")).slice(0, 50);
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
    if (isWeb) {
      setCalendarEnabled(false);
      return on("meeting_changed", () => setTick((t) => t + 1));
    }
    api.getSettings().then(
      (s) => {
        setLoggedIn(!!s.serverUrl && s.serverTokenSet);
        setEngine(s.defaultEngine);
        setCalendarEnabled(!!s.calendarEnabled);
        setBrowser(s.browser);
      },
      () => setCalendarEnabled(false),
    );
    return on("meeting_changed", () => setTick((t) => t + 1));
  }, []);

  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(
      () => {
        api.listMeetings(query.trim() || undefined).then(
          (l) => alive && setList(l),
          (e) => alive && setError(errorMessage(e)),
        );
      },
      query ? 200 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [query, tick]);

  // ショートカット（⌃⌥B）や通知から来たとき、会議URL欄へ
  useEffect(() => {
    if (focusUrl == null) return;
    const el = urlRef.current;
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.focus({ preventScroll: true });
    }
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
        if (t && !title.trim()) setTitle(t);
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
      await meetingStart.run(async () => {
        const local = await api.webLiveMeeting();
        if (local) return { id: local };
        if (!(await askConsent())) return null;
        const m = await api.createMeeting(title.trim(), url.trim());
        await api.startTranscription(m.id, isWeb ? "openai" : engine);
        return m;
      });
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
      await meetingStart.run(async () => {
        const m = await api.createMeeting(title.trim(), url.trim());
        await api.callBot(m.id, url.trim());
        return m;
      });
    } catch (e) {
      setError(`録音ボットを呼べませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="page">
      <div className="home-head">
        <h1 className="h1">会議</h1>
        <span className="muted">{new Date().toLocaleDateString("ja-JP", { month: "long", day: "numeric", weekday: "short" })}</span>
      </div>

      {!isWeb && loggedIn === false && (
        <div className="card first-check" role="note">
          <span>
            <b>サーバーにログインすると、同期と録音ボットが使えます。</b>
            <span className="muted small">ログインしなくても、Mac 内蔵での文字起こしはできます。</span>
          </span>
          <a className="btn btn-md" href="#/settings">
            ログインへ
          </a>
        </div>
      )}
      {!audioChecked && (
        <div className="card first-check" role="note">
          <span>
            <b>はじめに音声の確認をしましょう。</b>
            <span className="muted small">{isWeb && !tabOk ? "マイクの許可と、声が入るかを確かめられます（1分ほど）。" : "マイクの許可と、自分の声・ブラウザの音が入るかを確かめられます（1分ほど）。"}</span>
          </span>
          <a className="btn btn-md" href="#/settings">
            音声の確認へ
          </a>
        </div>
      )}

      <div className="start-grid">
        <section className="card start-card" aria-labelledby="rec-h">
          <h2 id="rec-h" className="h2">
            今すぐ記録
          </h2>
          <label className="field">
            会議名（任意）
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="例：週次定例" />
          </label>
          {tabOk && (
            <div className="seg" role="radiogroup" aria-label="録り方">
              {(
                [
                  ["online", "オンライン会議"],
                  ["inperson", "対面（マイクだけ）"],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={recMode === v}
                  className={`seg-item${recMode === v ? " on" : ""}`}
                  onClick={() => {
                    setRecMode(v);
                    setRecModeState(v);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <button type="button" className="btn btn-primary start-main" onClick={() => void startTranscription()} disabled={busy !== null}>
            <Sparkle />
            {busy === "tr" ? "開始しています…" : "文字起こしを開始"}
          </button>
          <p className="hint" style={{ margin: 0 }}>
            {isWeb ? (
              recMode === "online" && tabOk ? (
                <>OpenAI で文字にします。開始すると会議のタブを選ぶ画面が出るので、「タブの音声も共有する」をオンにしてください（Chrome・Edge）。</>
              ) : (
                <>この端末のマイクで録って、OpenAI で文字にします。録音中は画面をつけたまま、このページを開いておいてください。止めると音声も保存します。</>
              )
            ) : (
              <>
                自分のマイクとブラウザの音を分けて、{engine === "openai" ? "OpenAI" : "Mac 内蔵（無料）"}で文字にします。<a href="#/settings">設定</a>で変えられます。
              </>
            )}
          </p>
        </section>

        <section className="card start-card" aria-labelledby="bot-h">
          <h2 id="bot-h" className="h2">
            録音ボットを呼ぶ
          </h2>
          <div className="field">
            <label htmlFor="url-in">会議URL</label>
            <div className="url-row">
              <input
                id="url-in"
                ref={urlRef}
                className="input mono"
                type="url"
                inputMode="url"
                value={url}
                onChange={(e) => {
                  setUrl(e.target.value);
                  setUrlError(null);
                  setFindMsg(null);
                }}
                placeholder="https://meet.google.com/…"
                aria-invalid={!!urlError}
                aria-describedby={urlError ? "url-err" : findMsg ? "url-find" : undefined}
              />
              {!isWeb && (
                <button type="button" className="btn btn-md" onClick={findUrl} disabled={finding}>
                  {finding ? "探しています…" : "ブラウザから取得"}
                </button>
              )}
            </div>
            {urlError && (
              <span id="url-err" className="error-text">
                {urlError}
              </span>
            )}
            {!urlError && findMsg && (
              <span id="url-find" className={findMsg.ok ? "hint" : "error-text"} role="status">
                {findMsg.text}
              </span>
            )}
          </div>
          <button type="button" className="btn btn-secondary start-main" onClick={callBot} disabled={busy !== null}>
            {busy === "bot" ? "呼んでいます…" : "録音ボットを呼ぶ"}
          </button>
          <p className="hint" style={{ margin: 0 }}>
            ボットが参加者として会議に入り、録音だけします。会議名は「今すぐ記録」の欄に入れた名前を使います。
          </p>
        </section>
      </div>
      {error && (
        <p className="error-text" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      {consentDialog}

      {!isWeb && <TodayEvents enabled={calendarEnabled} />}

      <section aria-labelledby="hist-h" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <div className="history-head">
          <h2 id="hist-h" className="h2">
            履歴
          </h2>
          <input
            className="input"
            type="search"
            aria-label="会議名・参加者・発言・要約で検索"
            placeholder="会議名・参加者・発言・要約で検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button type="button" className="btn btn-md" onClick={() => setImporting(true)}>
            取り込む
          </button>
        </div>
        {importing && <ImportDialog onClose={() => setImporting(false)} />}
        <div className="history-filters">
          <div className="seg" role="group" aria-label="記録の種類で絞り込む">
            {KINDS.map(([k, label]) => (
              <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>
                {label}
              </button>
            ))}
          </div>
          {peopleOptions.length > 0 && (
            <label className="history-person">
              <span className="sr-only">参加者で絞り込む</span>
              <select className="select" value={person} onChange={(e) => setPerson(e.target.value)}>
                <option value="">参加者：すべて</option>
                {peopleOptions.map(([name, n]) => (
                  <option key={name} value={name}>
                    {name}（{n}件）
                  </option>
                ))}
              </select>
            </label>
          )}
          {(kind !== "all" || person || query) && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setKind("all");
                setPerson("");
                setQuery("");
              }}
            >
              絞り込みを解除
            </button>
          )}
          {filtered && (kind !== "all" || person || query) && <span className="muted small" aria-live="polite">{filtered.length}件</span>}
          <span style={{ flex: 1 }} />
          <ColumnMenu cols={cols} setCols={setCols} />
        </div>
        <div className="card">
          {filtered === null ? (
            <p className="empty">読み込んでいます…</p>
          ) : filtered.length === 0 ? (
            <p className="empty">{query ? `「${query}」に一致する会議はありません。` : kind !== "all" || person ? "条件に合う会議はありません。" : "まだ会議はありません。"}</p>
          ) : (
            <ul className={`history${show("duration") ? "" : " no-dur"}`}>
              {filtered.slice(0, limit).map((m, i, arr) => {
                const g = dateGroup(m.startedAt);
                const showHead = i === 0 || dateGroup(arr[i - 1].startedAt) !== g;
                const q = query.trim();
                const names = (m.people ?? "").split("、").filter(Boolean);
                const emailHit = q && !names.some((n) => hasText(n, q)) ? (m.emails ?? "").split("、").find((e) => hasText(e, q)) : undefined;
                // 見えている所（会議名・参加者・メール・要約の抜粋）にない言葉があれば、発言・メモ・要約で一致した
                const seen = norm([m.title, ...names, m.emails ?? "", show("summary") ? (m.summaryText ?? "") : ""].join("\n"));
                const textHit = !!q && terms(q).some((t) => !seen.includes(t));
                return (
                  <Fragment key={m.id}>
                    {showHead && (
                      <li className="history-group" aria-hidden="true">
                        {g}
                      </li>
                    )}
                    <li>
                      <button type="button" className="history-row" onClick={() => openMeeting(m.id, filtered.map((x) => x.id))}>
                        <span className="mono muted when" style={{ fontSize: 13 }}>
                          {fmtShort(m.startedAt)}
                        </span>
                        <span className="history-main">
                          <span className="history-title">
                            <Hl text={m.title} q={q} />
                          </span>
                          {((show("people") && names.length > 0) || emailHit || textHit) && (
                            <span className="history-people">
                              {show("people") && names.length > 0 && (
                                <span className="history-names" title={names.join("、")}>
                                  <PeopleIcon />
                                  {orderPeople(names, q, person)
                                    .slice(0, 3)
                                    .map((n, j) => (
                                      <Fragment key={n}>
                                        {j > 0 && "、"}
                                        <Hl text={n} q={q || person} />
                                      </Fragment>
                                    ))}
                                  {names.length > 3 && <span className="muted">　ほか{names.length - 3}名</span>}
                                </span>
                              )}
                              {emailHit && (
                                <span className="history-hit">
                                  <Hl text={emailHit} q={q} />
                                </span>
                              )}
                              {textHit && <span className="history-hit">発言・メモ・要約に一致</span>}
                            </span>
                          )}
                          {show("summary") && m.summaryText && (
                            <span className="history-summary">
                              <Hl text={m.summaryText} q={q} />
                            </span>
                          )}
                        </span>
                        <span className="history-badges">
                          {/* 会議中・中断はいつも出す */}
                          {m.status === "active" && <span className="badge badge-live">会議中</span>}
                          {m.status === "interrupted" && <span className="badge badge-err">中断</span>}
                          {show("badges") && m.hasTranscript && <span className="badge badge-tag">字幕</span>}
                          {show("badges") && m.hasVideo && <span className="badge badge-tag">録画</span>}
                          {show("badges") && m.hasRecording && <span className="badge badge-tag">録音</span>}
                          {show("badges") && !!m.captureCount && <span className="badge badge-tag">画像 {m.captureCount}</span>}
                          {show("badges") && m.hasSummary && <span className="badge badge-tag">要約</span>}
                        </span>
                        <span className="history-dur">{show("duration") && m.durationMin != null ? `${m.durationMin}分` : ""}</span>
                      </button>
                    </li>
                  </Fragment>
                );
              })}
            </ul>
          )}
          {filtered && filtered.length > limit && (
            <button type="button" className="history-more" onClick={() => setLimit((n) => n + 20)}>
              もっと見る（残り {filtered.length - limit} 件）
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
