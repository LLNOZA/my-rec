import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { InlineTitle } from "../components/InlineTitle";
import { api, errorMessage, isWeb, on } from "../api";
import { GapRow } from "./Detail";
import type { AssistMode, BotSession, CaptureItem, MeetingDetail, Speaker, TranscriptionRun, Utterance, Gap } from "../types";
import { botStateLabel, clock, engineLabel, hm, hms, isNoiseText, runStateLabel, speakerLabel, speakerTextClass } from "../format";
import { href } from "../router";
import { Sparkle } from "../components/Sparkle";
import { toast } from "../components/Toast";
import { copyConsent, useConsent } from "../components/Consent";
import { AskClaude } from "../components/AskClaude";
import { SpeechmaticsSwitch, useSpeechmaticsPartials } from "../components/Speechmatics";
import { BrowserPicker } from "../components/BrowserPicker";
import { CaptureControls, CaptureImage, imageFromTransfer, pasteCapture, useCaptures } from "../components/Capture";
import { IssuesPanel } from "../components/Issues";
import { ASSIST_MODE, AssistPanel } from "../components/Assist";
import { Dock, type DockPane } from "../components/Dock";
import { DOCK_INITIAL, placePane } from "../components/dockLayout";
import type { Highlight } from "../types";
import { Pop } from "../components/usePopup";
import { TermButton, useTermFixToasts } from "../components/TermFix";
import { LiveEventLinks } from "../components/EventLinks";
import { PrepBox } from "../components/Prep";

const sortUtts = (list: Utterance[]) => [...list].sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));
const uttOrder = (a: Utterance, b: Utterance) => a.startMs - b.startMs || a.id.localeCompare(b.id);
/** 字幕を 1 つ足す・差し替える。新しいものは末尾に付けるだけ（毎回、全部を並べ直していた） */
function putUtt(list: Utterance[], u: Utterance): Utterance[] {
  const i = list.findIndex((x) => x.id === u.id);
  if (i >= 0) {
    const old = list[i];
    if (old.startMs === u.startMs) {
      const next = list.slice();
      next[i] = u;
      return next;
    }
    return sortUtts([...list.slice(0, i), ...list.slice(i + 1), u]);
  }
  const last = list[list.length - 1];
  if (!last || uttOrder(last, u) <= 0) return [...list, u];
  return sortUtts([...list, u]);
}

type CaptionBuckets = { byUtterance: Map<string, { gaps: Gap[]; captures: CaptureItem[] }>; trailingGaps: Gap[]; trailingCaptures: CaptureItem[] };
/**
 * 字幕の行。メモを打つ・だれかが話し始める・待ちの数が変わるたびに、全部の行を描き直していたので分けた
 * （字幕・空白・画像が変わったときだけ描き直す）
 */
const LiveLog = memo(function LiveLog({ visible, buckets, startMs, mid, names }: { visible: Utterance[]; names?: MeetingDetail["speakerNames"]; buckets: CaptionBuckets; startMs: number; mid: string }) {
  const start = useMemo(() => new Date(startMs), [startMs]);
  return (
    <div role="log" aria-live="polite" aria-relevant="additions text">
      {visible.map((u) => {
        const bucket = buckets.byUtterance.get(u.id);
        const name = names?.[u.id] || u.speakerName;
        return (
          <Fragment key={u.id}>
            {(bucket?.gaps ?? []).map((g) => <GapRow key={`gap-${g.startMs}`} gap={g} start={start} />)}
            {(bucket?.captures ?? []).map((c) => <CaptureImage key={c.id} meetingId={mid} item={c} start={start} compact />)}
            <p className={`cap-line ${speakerTextClass(u.speaker, name)}`}>
              <span className="cap-time">{clock(start, u.startMs).slice(0, 5)}</span> <b className="cap-who">{name || speakerLabel(u.speaker)}</b> {u.text}
            </p>
          </Fragment>
        );
      })}
      {buckets.trailingGaps.map((g) => <GapRow key={`gap-${g.startMs}`} gap={g} start={start} />)}
      {buckets.trailingCaptures.map((c) => <CaptureImage key={c.id} meetingId={mid} item={c} start={start} compact />)}
    </div>
  );
});

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** 17.43 経過時間。1 秒ごとに変わるのはここだけ（以前は画面ぜんたいと字幕の一覧を毎秒描き直していた） */
function Elapsed({ since }: { since: string }) {
  const now = useNow();
  return <>{hms((now - new Date(since).getTime()) / 1000)}</>;
}

/** 音量メーター（10回/秒で更新されるので、ここだけで再描画する） */
function Levels({ meetingId, run }: { meetingId: string; run: TranscriptionRun }) {
  const [lv, setLv] = useState({ mic: 0, browser: 0 });
  useEffect(() => on("levels", (e) => e.meetingId === meetingId && setLv({ mic: e.mic, browser: e.browser })), [meetingId]);
  const track = (k: "mic" | "browser") => run.tracks.find((t) => t.kind === k);
  const meter = (k: "mic" | "browser", label: string) => {
    const t = track(k);
    if (t?.state === "failed") {
      return (
        <span className="level failed" title={t.device ?? undefined}>
          {label} 取得できません
        </span>
      );
    }
    if (t && t.state !== "running") return null;
    const v = Math.round(Math.min(1, Math.max(0, lv[k])) * 100);
    return (
      <span className="level" title={t?.device ?? undefined}>
        {label}
        <span className={`level-bar ${k}`} role="meter" aria-label={`${label}の音量`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={v}>
          <span style={{ width: `${v}%` }} />
        </span>
      </span>
    );
  };
  return (
    <>
      {meter("mic", "自分")}
      {meter("browser", "ブラウザ")}
    </>
  );
}

const BOT_STEPS = ["preparing", "waiting", "joined", "recording"] as const;

export function Live({ initial, onEnded, remote = false }: { initial: MeetingDetail; onEnded: () => void; remote?: boolean }) {
  const [meeting, setMeeting] = useState(initial.meeting);
  const mid = meeting.id;
  const [utts, setUtts] = useState<Utterance[]>(() => sortUtts(initial.utterances));
  const [gaps, setGaps] = useState<Gap[]>(initial.gaps ?? []);
  // 会議以外のタブの音も入ることを、最初の1回だけ案内する（設計書 4.2）
  const [tabHint, setTabHint] = useState(() => {
    try {
      return localStorage.getItem("myrec.tabHintSeen") !== "1";
    } catch {
      return true;
    }
  });
  const closeTabHint = () => {
    setTabHint(false);
    try {
      localStorage.setItem("myrec.tabHintSeen", "1");
    } catch {
      /* 保存できなくても閉じる */
    }
  };
  const [run, setRun] = useState<TranscriptionRun | null>(initial.runs[initial.runs.length - 1] ?? null);
  // Parent owns bounded reconciliation; preserve notes and other local state.
  useEffect(() => {
    setRun(initial.runs[initial.runs.length - 1] ?? null);
  }, [initial]);
  useEffect(() => on("run_state", (e) => {
    if (e.meetingId === mid) setRun(e.run);
  }), [mid]);
  const [bot, setBot] = useState<BotSession>(initial.bot);
  const [speaking, setSpeaking] = useState<Record<Speaker, boolean>>({ me: false, browser: false });
  const [pending, setPending] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [botUrl, setBotUrl] = useState(meeting.meetingUrl ?? "");
  const [botForm, setBotForm] = useState(false);
  const [consentDialog, askConsent] = useConsent();

  // ---- 印とメモ（P0）：同期で他の端末にも届く ----
  const [highlights, setHighlights] = useState<Highlight[]>(initial.extra?.highlights ?? []);
  const [notes, setNotes] = useState(initial.extra?.notes ?? "");
  // ---- 17.7 論点整理モード（会議ごとに明示的にオン）と、欄の大きさ（ドラッグで変え、この端末に覚える）----
  const [issueMode, setIssueModeState] = useState(!!initial.extra?.issueMode);
  const toggleIssueMode = (on: boolean) => {
    setIssueModeState(on);
    api.setIssueMode(mid, on).then(
      () => toast(on ? "論点整理モードにしました。ここまでの字幕から整理します" : "論点整理モードをやめました（それまでの整理は残ります）"),
      (e) => (setIssueModeState(!on), toast(`切り替えられませんでした：${errorMessage(e)}`)),
    );
  };
  // ---- 17.50 カンペモード・ブレストモード（会議ごと）----
  const [assistMode, setAssistModeState] = useState<AssistMode | null>(initial.extra?.assistMode ?? null);
  const setAssistMode = (m: AssistMode | null) => {
    const was = assistMode;
    setAssistModeState(m);
    api.setAssistMode(mid, m).then(
      () => toast(m ? `${ASSIST_MODE[m].title}にしました` : "カンペ・ブレストをやめました（出たコメントは残ります）"),
      (e) => (setAssistModeState(was), toast(`切り替えられませんでした：${errorMessage(e)}`)),
    );
  };
  const [capsOpen, setCapsOpen] = useState(() => {
    try {
      return localStorage.getItem("myrec.live.capsHidden") !== "1";
    } catch {
      return true;
    }
  });
  const showCaps = (v: boolean) => {
    setCapsOpen(v);
    try {
      localStorage.setItem("myrec.live.capsHidden", v ? "0" : "1");
    } catch {
      /* 覚えられなくても動く */
    }
  };
  const [dockReset, setDockReset] = useState(0);
  const [notesState, setNotesState] = useState<"saved" | "saving" | "dirty">("saved");
  const notesTimer = useRef<number | null>(null);
  const onNotes = (v: string) => {
    setNotes(v);
    setNotesState("dirty");
    if (notesTimer.current) clearTimeout(notesTimer.current);
    notesTimer.current = window.setTimeout(() => {
      setNotesState("saving");
      api.setMeetingExtra(mid, "notes", v).then(
        () => setNotesState("saved"),
        (e) => (setNotesState("dirty"), toast(`メモを保存できませんでした：${errorMessage(e)}`)),
      );
    }, 800);
  };
  const mark = () => {
    const ms = Math.max(0, Date.now() - new Date(meeting.startedAt).getTime());
    const last = [...utts].reverse().find((u) => !u.hidden);
    const next = [...highlights, { ms, text: last?.text ?? null }];
    setHighlights(next);
    api.setMeetingExtra(mid, "highlights", next).then(
      () => toast("印をつけました"),
      (e) => toast(`印を保存できませんでした：${errorMessage(e)}`),
    );
  };

  useEffect(() => {
    const uns = [
      on("utterance", (u) => {
        if (u.meetingId !== mid) return;
        setUtts((list) => putUtt(list, u));
      }),
      on("gap", (e) => e.meetingId === mid && setGaps((g) => [...g.filter((x) => x.startMs !== e.gap.startMs), e.gap].sort((a, b) => a.startMs - b.startMs))),
      on("speaking", (e) => e.meetingId === mid && setSpeaking((s) => ({ ...s, [e.speaker]: e.active }))),
      on("bot_state", (e) => e.meetingId === mid && setBot(e.bot)),
      on("queue", (e) => e.meetingId === mid && setPending(e.pending)),
      on("highlights_changed", (e) => {
        if (e.meetingId !== mid) return;
        setHighlights(e.highlights);
        if (!(e as { _remote?: boolean })._remote) toast("印をつけました");
      }),
      // 17.11：ほかの端末で書いたメモ。いま自分が打っていなければ取り込む
      on("extra_changed", (e) => {
        if (e.meetingId !== mid || e.key !== "notes" || !e._remote) return;
        setNotesState((st) => {
          if (st === "saved") setNotes(typeof e.value === "string" ? e.value : "");
          return st;
        });
      }),
    ];
    return () => uns.forEach((u) => u());
  }, [mid, onEnded]);

  const canSwitch = !isWeb && !remote && !!run && ["running", "degraded", "reconnecting"].includes(run.state);
  const partials = useSpeechmaticsPartials(mid, canSwitch ? run.id : undefined);

  // ---- 自動スクロール ----
  const scrollRef = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const visible = useMemo(() => utts.filter((u) => !u.hidden && !isNoiseText(u.text)), [utts]);
  const lastCount = useRef(visible.length);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    setStick(atBottom);
    if (atBottom) setUnseen(0);
  };

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const added = visible.length - lastCount.current;
    lastCount.current = visible.length;
    if (!el) return;
    if (stick) el.scrollTop = el.scrollHeight;
    else if (added > 0) setUnseen((n) => n + added);
  }, [visible, speaking, stick, partials, capsOpen]);

  const toLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setStick(true);
    setUnseen(0);
  };

  // ---- 操作 ----
  const act = async (key: string, fn: () => Promise<unknown>, failMsg: string) => {
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      toast(`${failMsg}：${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const transcribing = run !== null && run.state !== "stopped" && run.state !== "failed";
  const startTr = () =>
    act(
      "tr",
      async () => {
        if (!run && !(await askConsent())) return;
        const engine = run?.engine ?? (await api.getSettings()).defaultEngine;
        setRun(await api.startTranscription(mid, engine));
      },
      "文字起こしを開始できませんでした",
    );
  const stopTr = () => act("tr", () => api.stopTranscription(mid), "停止できませんでした");
  const callBot = () => {
    const u = botUrl.trim();
    if (!u) {
      toast("会議URLを入力してください");
      return;
    }
    void act("bot", async () => setBot(await api.callBot(mid, u)), "録音ボットを呼べませんでした");
  };
  const leaveBot = () => act("bot", () => api.leaveBot(mid), "ボットを退出させられませんでした");
  const endMeeting = () =>
    act(
      "end",
      async () => {
        await api.endMeeting(mid);
        onEnded();
      },
      "会議を終了できませんでした",
    );

  const start = new Date(meeting.startedAt);

  // ---- ボットの表示 ----
  const stepIdx = BOT_STEPS.indexOf(bot.state as (typeof BOT_STEPS)[number]);
  const botActive = stepIdx >= 0;
  let botMsg: React.ReactNode = "";
  if (bot.state === "preparing") botMsg = "参加の準備をしています";
  else if (bot.state === "waiting") botMsg = "主催者の入室許可を待っています";
  else if (bot.state === "joined") botMsg = "入室済み・まだ録音していません";
  else if (bot.state === "recording" && bot.recordingStartedAt)
    botMsg = (
      <>
        <Elapsed since={bot.recordingStartedAt} /> ・ {hm(bot.recordingStartedAt)} から保存
      </>
    );
  else if (bot.state === "ingesting") botMsg = "録音を取り込んでいます";
  else if (bot.state === "done") botMsg = "録音を取り込みました";

  const botBadgeClass =
    bot.state === "recording" ? "badge badge-on" : bot.state === "failed" ? "badge badge-err" : "badge";
  const runBadgeClass = !run
    ? "badge"
    : run.state === "running"
      ? "badge badge-on"
      : run.state === "failed"
        ? "badge badge-err"
        : "badge";

  const speakers = (["me", "browser"] as Speaker[]).filter((s) => speaking[s] || (canSwitch && partials[s]));
  // ブラウザ版：会議のタブの音を取り込めているか（選ばなかった・共有が止まったときは、会議中にあとから選べる）
  const tabLive = !!run?.tracks.some((t) => t.kind === "browser" && t.state === "running");
  const captures = useCaptures(mid, initial.extra?.captures);
  // 字幕の行ごとに gap / capture を filter せず、時刻順の1回の走査で行ごとに振り分ける。
  const captionBuckets = useMemo(() => {
    const byUtterance = new Map<string, { gaps: Gap[]; captures: CaptureItem[] }>();
    const sortedGaps = [...gaps].sort((a, b) => a.startMs - b.startMs);
    const sortedCaptures = [...captures].sort((a, b) => a.ms - b.ms);
    let gi = 0;
    let ci = 0;
    let previousStart = -Infinity;
    for (const utterance of visible) {
      while (gi < sortedGaps.length && sortedGaps[gi].startMs <= previousStart) gi++;
      while (ci < sortedCaptures.length && sortedCaptures[ci].ms <= previousStart) ci++;
      const gapStart = gi;
      const captureStart = ci;
      while (gi < sortedGaps.length && sortedGaps[gi].startMs <= utterance.startMs) gi++;
      while (ci < sortedCaptures.length && sortedCaptures[ci].ms <= utterance.startMs) ci++;
      if (gi > gapStart || ci > captureStart) {
        byUtterance.set(utterance.id, {
          gaps: sortedGaps.slice(gapStart, gi),
          captures: sortedCaptures.slice(captureStart, ci),
        });
      }
      previousStart = utterance.startMs;
    }
    return { byUtterance, trailingGaps: sortedGaps.slice(gi), trailingCaptures: sortedCaptures.slice(ci) };
  }, [visible, gaps, captures]);
  useTermFixToasts(mid);
  // 自分で撮った画像（⌘⇧⌃4 など）を ⌘V で貼る。会議の画面のどこにいても、メモ欄でも。文字の貼り付けはそのまま
  const canPaste = !remote && !isWeb;
  useEffect(() => {
    if (!canPaste) return;
    const f = (e: ClipboardEvent) => {
      const img = imageFromTransfer(e.clipboardData);
      if (!img) return;
      e.preventDefault();
      void pasteCapture(mid, img);
    };
    document.addEventListener("paste", f);
    return () => document.removeEventListener("paste", f);
  }, [mid, canPaste]);
  // 17.9：自分のマイクのミュート（記録を始めるたびに戻る）
  const [micMuted, setMicMuted] = useState(false);
  useEffect(() => {
    api.micMuted().then(setMicMuted, () => {});
    return on("mic_muted", (e) => e.meetingId === mid && setMicMuted(e.muted));
  }, [mid, run?.id]);

  // ---- 欄（17.7）：メモ・論点整理・AI に聞く・字幕。上下左右どこにでも動かせる ----
  const panes: DockPane[] = [
    {
      id: "memo",
      title: "メモ",
      actions: (
        <>
          <span className="muted small">{notesState === "saved" ? "保存済み" : notesState === "saving" ? "保存しています…" : "入力中"}</span>
          {!assistMode && (
            <>
              <button type="button" className="btn btn-sm issue-cta" onClick={() => setAssistMode("cue")} title={ASSIST_MODE.cue.hint}>
                ＋ カンペ
              </button>
              <button type="button" className="btn btn-sm issue-cta" onClick={() => setAssistMode("brainstorm")} title={ASSIST_MODE.brainstorm.hint}>
                ＋ ブレスト
              </button>
            </>
          )}
          {!issueMode && (
            <button type="button" className="btn btn-sm issue-cta" onClick={() => toggleIssueMode(true)}>
              ＋ 論点整理モードにする
            </button>
          )}
        </>
      ),
      body: (
        <div className="live-memo">
          {!remote && <LiveEventLinks link={initial.extra?.calendarEvent} />}
          {!issueMode && !assistMode && !remote && <PrepBox meetingId={mid} initial={initial.extra?.prep} defaultOpen={false} />}
          <textarea
            className="input live-notes-text"
            value={notes}
            onChange={(e) => onNotes(e.target.value)}
            onDragOver={(e) => canPaste && e.dataTransfer.types.includes("Files") && e.preventDefault()}
            onDrop={(e) => {
              const img = canPaste ? imageFromTransfer(e.dataTransfer) : null;
              if (!img) return;
              e.preventDefault();
              void pasteCapture(mid, img);
            }}
            placeholder={canPaste ? "自分用のメモ。会議のあとも詳細画面で読めます。自分で撮った画面は ⌘V で貼り付けると、字幕のその時刻に入ります。" : "自分用のメモ。会議のあとも詳細画面で読めます。"}
            aria-label="メモ"
          />
          {highlights.length > 0 && (
            <details className="live-marks-box">
              <summary className="muted small">印 {highlights.length}件</summary>
              <ul className="live-marks">
                {highlights.map((h, i) => (
                  <li key={`${h.ms}-${i}`}>
                    <span className="mono muted">{clock(start, h.ms)}</span> {h.text ?? "（発言なし）"}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      ),
    },
    ...(issueMode
      ? [
          {
            id: "issues",
            title: "論点整理",
            body: (
              <div className="live-issues">
                {/* 論点整理の欄を広く使う：前提・議題は畳んでおく（押すと開く） */}
                {!remote && <PrepBox meetingId={mid} initial={initial.extra?.prep} defaultOpen={false} />}
                <IssuesPanel meetingId={mid} initial={initial.extra?.issues ?? null} count={visible.length} />
              </div>
            ),
          },
        ]
      : []),
    ...(assistMode
      ? [
          {
            id: "assist",
            title: ASSIST_MODE[assistMode].title,
            body: (
              <div className="live-issues">
                {!remote && !issueMode && <PrepBox meetingId={mid} initial={initial.extra?.prep} defaultOpen={false} />}
                <AssistPanel
                  meetingId={mid}
                  mode={assistMode}
                  setMode={setAssistMode}
                  initial={initial.extra?.assist ?? null}
                  count={visible.length}
                  lastId={visible.length ? visible[visible.length - 1].id : null}
                  active={transcribing}
                  remote={remote}
                  start={start}
                />
              </div>
            ),
          },
        ]
      : []),
    {
      id: "ask",
      title: "AI に聞く",
      body: (
        <div className="live-ask">
          <AskClaude meetingId={mid} initial={initial.extra?.qa ?? []} live start={start} />
        </div>
      ),
    },
    ...(capsOpen
      ? [
          {
            id: "caps",
            title: "字幕",
            actions: (
              <>
                {!remote && <TermButton meetingId={mid} />}
                <button type="button" className="btn btn-sm" onClick={() => showCaps(false)} aria-label="字幕を隠す">
                  隠す
                </button>
              </>
            ),
            body: (
              <div className="captions captions-side">
                <div className="captions-scroll" ref={scrollRef} onScroll={onScroll} tabIndex={0} aria-label="字幕の一覧">
                  <LiveLog visible={visible} buckets={captionBuckets} startMs={start.getTime()} mid={mid} names={initial.speakerNames} />
                  {transcribing &&
                    speakers.map((s) => {
                      const line = canSwitch && partials[s];
                      return line ? (
                        <p className={`cap-line cap-partial ${speakerTextClass(s, line.speakerName)}`} key={`sp-${s}`}>
                          <span className="cap-time">未確定</span> <b className="cap-who">{line.speakerName || speakerLabel(s)}</b> {line.text}
                        </p>
                      ) : (
                        <p className="cap-line muted" key={`sp-${s}`} aria-hidden="true">{speakerLabel(s)}が話しています…</p>
                      );
                    })}
                  {!transcribing && <p className="cap-note">文字起こしは停止中です。再開すると、ここに続きが表示されます。</p>}
                  {transcribing && visible.length === 0 && speakers.length === 0 && <p className="cap-note">話し始めると、ここに字幕が表示されます。</p>}
                </div>
                {!stick && (
                  <button type="button" className="to-latest" onClick={toLatest}>
                    ↓ 最新へ{unseen > 0 ? `（${unseen}件）` : ""}
                  </button>
                )}
              </div>
            ),
          },
        ]
      : []),
  ];

  return (
    <main className="live">
      <header className="live-header">
        <a className="back" href={href({ name: "home" })} aria-label="会議一覧へ戻る">
          ←
        </a>
        <h1 className="title">
          <InlineTitle
            className="live-title"
            value={meeting.title}
            onSave={async (t) => {
              try {
                await api.renameMeeting(mid, t);
                setMeeting((m) => ({ ...m, title: t }));
              } catch (e) {
                toast(`名前を変えられませんでした：${errorMessage(e)}`);
                throw e;
              }
            }}
          />
        </h1>
        <span className="meta">
          開始 {hm(meeting.startedAt)} ・ 経過 <Elapsed since={meeting.startedAt} />
        </span>
        {transcribing ? (
          <span className="rec-ind" role="status">
            <i aria-hidden="true" />
            録音・文字起こし中
          </span>
        ) : run ? (
          <span className="rec-ind paused" role="status">
            一時停止中
          </span>
        ) : null}
        <span className="live-actions">
          <button type="button" className="btn btn-sm" onClick={mark} title="今の時点に印をつける（あとで詳細画面から飛べます）">
            ★ 印をつける
          </button>
          {!remote && <CaptureControls meetingId={mid} />}
          <label className={`btn btn-sm issue-toggle${issueMode ? " on" : ""}`} title="この会議だけ、AI が論点を自動で整理し、終えたら議事メモにします">
            <input type="checkbox" checked={issueMode} onChange={(e) => toggleIssueMode(e.target.checked)} />
            論点整理モード
          </label>
          {!capsOpen && (
            <button type="button" className="btn btn-sm" onClick={() => showCaps(true)}>
              字幕を出す
            </button>
          )}
          <details className="more-menu">
            <summary className="btn btn-sm" aria-label="その他">…</summary>
            <Pop className="more-pop" role="menu">
              <button type="button" role="menuitem" onClick={(e) => (setDockReset((n) => n + 1), (e.currentTarget.closest("details") as HTMLDetailsElement).open = false)}>
                配置を戻す
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={(e) => {
                  (e.currentTarget.closest("details") as HTMLDetailsElement).open = false;
                  void copyConsent().then((ok) => toast(ok ? "録音の告知文をコピーしました。チャットに貼ってください" : "コピーできませんでした"));
                }}
              >
                告知文をコピー
              </button>
            </Pop>
          </details>
        </span>
        {remote ? (
          <span className="badge badge-on remote-badge" title="録音と文字起こしは、記録している端末が続けています。ここでは、メモ・論点・AI に聞く・印が使えます">
            ほかの端末で記録中
          </span>
        ) : (
          <button type="button" className="btn btn-secondary btn-md end" onClick={endMeeting} disabled={busy === "end"}>
            {busy === "end" ? "終了しています…" : "会議を終了"}
          </button>
        )}
      </header>

      <div className={canSwitch ? "strip strip-switchable" : "strip"}>
        <section aria-label="文字起こし">
          <span className="strip-label">文字起こし</span>
          <span className={runBadgeClass}>{run ? runStateLabel[run.state] : "停止中"}</span>
          {canSwitch
            ? <SpeechmaticsSwitch key={run.id} meetingId={mid} original={engineLabel(run.engine)} disabled={busy === "tr" || busy === "end"} />
            : run && <span className="strip-meta engine">{engineLabel(run.engine)}</span>}
          {transcribing && run && !remote && <Levels meetingId={mid} run={run} />}
          {remote && <span className="strip-meta">ほかの端末で記録しています。字幕・メモ・論点はすぐ届きます</span>}
          {pending > 0 && <span className="queue">送信待ち {pending}件</span>}
          {transcribing && !remote && (
            <button
              type="button"
              className={`btn btn-sm mute-btn${micMuted ? " on" : ""}`}
              aria-pressed={micMuted}
              onClick={() => {
                const next = !micMuted;
                setMicMuted(next);
                api.setMicMuted(mid, next).then(
                  () => toast(next ? "マイクをミュートしました（自分の声は字幕にも録音にも入りません）" : "マイクのミュートを外しました"),
                  (e) => (setMicMuted(!next), toast(`切り替えられませんでした：${errorMessage(e)}`)),
                );
              }}
              title="自分のマイクをミュートする（会議アプリのミュートとは別。myrec に入れないだけ）"
            >
              {micMuted ? "🔇 マイクをミュート中" : "🎤 マイクをミュート"}
            </button>
          )}
          {!isWeb && !remote && <BrowserPicker />}
          {isWeb && transcribing && !remote && (
            <button
              type="button"
              className={`btn btn-sm${tabLive ? "" : " btn-secondary"}`}
              onClick={() => void api.shareTab().then(() => toast("会議のタブの音を取り込みます"), (e) => toast(`タブを共有できませんでした：${errorMessage(e)}`))}
              title="会議を開いているタブを選んで、相手の声を取り込みます（「タブの音声も共有する」をオンに）"
            >
              {tabLive ? "タブを替える" : "会議のタブを選ぶ"}
            </button>
          )}
          {remote ? null : transcribing ? (
            <button type="button" className="btn btn-sm strip-push" onClick={stopTr} disabled={busy === "tr" || run?.state === "stopping"}>
              一時停止
            </button>
          ) : (
            <button type="button" className="btn btn-primary btn-sm strip-push" onClick={startTr} disabled={busy === "tr"}>
              <Sparkle size={14} />
              {run ? "再開" : "開始"}
            </button>
          )}
        </section>

        <section aria-label="録音ボット">
          <span className="strip-label">録音ボット</span>
          <span className={botBadgeClass}>{botStateLabel[bot.state]}</span>
          {botActive && (
            <span className="steps" role="img" aria-label={`進み具合 ${stepIdx + 1}/4`}>
              {BOT_STEPS.map((s, i) => (
                <span key={s} className={i < stepIdx ? "done" : i === stepIdx ? "now" : undefined} />
              ))}
            </span>
          )}
          {botMsg && <span className={`strip-meta${bot.state === "recording" ? " mono" : ""}`}>{botMsg}</span>}
          {bot.state === "failed" && <span className="strip-meta error-text">{bot.error ?? "ボットが入室できませんでした"}</span>}
          {botActive && (
            <button type="button" className="btn btn-sm strip-push" onClick={leaveBot} disabled={busy === "bot"}>
              {bot.state === "recording" || bot.state === "joined" ? "退出" : "取り消す"}
            </button>
          )}
          {(bot.state === "none" || bot.state === "failed") &&
            (meeting.meetingUrl && bot.state === "none" ? (
              <button type="button" className="btn btn-secondary btn-sm strip-push" onClick={callBot} disabled={busy === "bot"}>
                ボットを呼ぶ
              </button>
            ) : !botForm && bot.state === "none" ? (
              <button type="button" className="btn btn-sm strip-push" onClick={() => setBotForm(true)}>
                ボットを呼ぶ…
              </button>
            ) : (
              <form
                className="strip-url"
                onSubmit={(e) => {
                  e.preventDefault();
                  callBot();
                }}
              >
                <input
                  className="input mono"
                  type="url"
                  aria-label="会議URL"
                  placeholder="会議URLを入れて呼べます"
                  value={botUrl}
                  onChange={(e) => setBotUrl(e.target.value)}
                />
                <button type="submit" className="btn btn-secondary btn-sm" disabled={busy === "bot"}>
                  {bot.state === "failed" ? "もう一度呼ぶ" : "呼ぶ"}
                </button>
              </form>
            ))}
        </section>
      </div>

      {tabHint && transcribing && (
        <div className="tab-hint" role="note">
          <span>
            {isWeb
              ? "共有したタブの音だけを取り込みます。このタブを閉じたり再読み込みしたりすると文字起こしが止まります。"
              : "ブラウザ全体の音を取り込むため、会議以外のタブで動画などを流すと、その音も字幕に入ります。"}
          </span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={closeTabHint}>わかりました</button>
        </div>
      )}
      <div className="live-body">
        <Dock storageKey="myrec.live.dock" initial={DOCK_INITIAL} panes={panes} order={["memo", "issues", "assist", "ask", "caps"]} place={placePane} resetKey={dockReset} />
      </div>
      {consentDialog}
    </main>
  );
}
