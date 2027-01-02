import { Fragment, lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { InlineTitle, type InlineTitleHandle } from "../components/InlineTitle";
import { api, audioSrc, errorMessage, isTauri, isWeb, on } from "../api";
import type { BotSession, ExportFormat, Gap, Highlight, MediaRef, MeetingDetail, MeetingExtra, Utterance } from "../types";
import { botStateLabel, clock, engineLabel, fmtDateTime, hm, hms, isMeet, isNoiseText, joinAccount, joinUrl, speakerChipClass, speakerLabel, speakerTextClass } from "../format";
import { href, navigate, takeJump } from "../router";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { askConfirm } from "../components/askConfirm";
import { toast } from "../components/Toast";
import { Participants } from "../components/Participants";
import { MeetingLinks } from "../components/MeetingLinks";
import { AskClaude } from "../components/AskClaude";
import { MinutesView } from "../components/MinutesView";
import { SummaryView } from "../components/SummaryView";
import { TodoList } from "../components/TodoList";
import { useDigest } from "../components/useDigest";
import { PrevMeeting, useNeighbors } from "../components/PrevMeeting";
import { EventInfo } from "../components/EventInfo";
import { inEvent } from "../eventPlace";
import { todosOf } from "../digest";
import { SendMenu } from "../components/SendMenu";
import { MemoAI, MemoEditor, NotesState, putIntoMemo, useMeetingNotes } from "../components/MemoNotes";
import { CaptureImage, CaptureStrip, imageFromTransfer, pasteCapture, useCaptures } from "../components/Capture";
import { SpeakerDialog, canRemember, loadAliases, saveAlias, type SpeakerGroup } from "../components/SpeakerDialog";
import { Pop } from "../components/usePopup";
import { TermButton, useTermFixToasts } from "../components/TermFix";
import { PrepBox } from "../components/Prep";
import "./meeting-detail.css";

const MeetingEvent = lazy(() => import("../components/MeetingEvent").then((m) => ({ default: m.MeetingEvent })));

const RATES = [1, 1.25, 1.5, 2, 0.75];
const NOTE_DATE = new Intl.DateTimeFormat("ja-JP", { month: "long", day: "numeric", weekday: "short" });
// 幅だけで小さなPCウィンドウまで横並びにしない。履歴の折りたたみにも同じ判定を使う。
export const LANDSCAPE_PHONE = "(pointer: coarse) and (orientation: landscape) and (max-height: 540px)";
type NoteView = "main" | "caps" | "split";

/** 録音の再生。src があれば <audio>、なければ（ダミー）時計だけで再生を真似る */
/** companion：一緒に鳴らす 2 つ目の音（この Mac で録った「自分」と「ブラウザ音声」を重ねる） */
/** video：画面に置いた <video>。渡すと、音声の代わりにそれを動かす（字幕と連動させる） */
function usePlayer(src: string | null, simulated: boolean, estimateSec: number, companion: string | null = null, video: HTMLVideoElement | null = null) {
  const audioRef = useRef<HTMLMediaElement | null>(null);
  const [playing, setPlaying] = useState(false);
  // ダミーのときだけ ?seek=秒 で再生位置を決めて開ける（スクリーンショット用）
  const [current, setCurrent] = useState(() => (!isTauri && simulated ? Number(new URLSearchParams(location.search).get("seek")) || 0 : 0));
  const [duration, setDuration] = useState(simulated ? estimateSec : 0);
  const [rate, setRateState] = useState(1);

  useEffect(() => {
    if (!src && !video) return;
    const a: HTMLMediaElement = video ?? new Audio(src!);
    if (!video) a.preload = "metadata";
    audioRef.current = a;
    setCurrent(a.currentTime);
    setPlaying(!a.paused);
    if (Number.isFinite(a.duration)) setDuration(a.duration);
    const onTime = () => setCurrent(a.currentTime);
    const onMeta = () => setDuration(Number.isFinite(a.duration) ? a.duration : estimateSec);
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    a.addEventListener("timeupdate", onTime);
    a.addEventListener("loadedmetadata", onMeta);
    a.addEventListener("play", onPlay);
    a.addEventListener("pause", onPause);
    a.addEventListener("ended", onPause);
    // 2 つ目の音は、1 つ目に合わせて動かす（再生・停止・位置・速さ）。ずれたら寄せる
    const b = companion ? new Audio(companion) : null;
    let offB = () => {};
    if (b) {
      b.preload = "metadata";
      const follow = () => {
        if (Math.abs(b.currentTime - a.currentTime) > 0.25) b.currentTime = a.currentTime;
      };
      const bPlay = () => {
        follow();
        void b.play().catch(() => {});
      };
      const bPause = () => b.pause();
      const bRate = () => (b.playbackRate = a.playbackRate);
      a.addEventListener("play", bPlay);
      a.addEventListener("pause", bPause);
      a.addEventListener("ended", bPause);
      a.addEventListener("seeked", follow);
      a.addEventListener("timeupdate", follow);
      a.addEventListener("ratechange", bRate);
      // 動画は使い回すので、外さないと聞き手が積み重なる
      offB = () => {
        a.removeEventListener("play", bPlay);
        a.removeEventListener("pause", bPause);
        a.removeEventListener("ended", bPause);
        a.removeEventListener("seeked", follow);
        a.removeEventListener("timeupdate", follow);
        a.removeEventListener("ratechange", bRate);
      };
    }
    return () => {
      a.removeEventListener("timeupdate", onTime);
      a.removeEventListener("loadedmetadata", onMeta);
      a.removeEventListener("play", onPlay);
      a.removeEventListener("pause", onPause);
      a.removeEventListener("ended", onPause);
      offB();
      if (!video) {
        a.pause();
        a.src = "";
      }
      if (b) {
        b.pause();
        b.src = "";
      }
      audioRef.current = null;
    };
  }, [src, estimateSec, companion, video]);

  // ダミーの再生
  useEffect(() => {
    if (src || !simulated || !playing) return;
    const t = window.setInterval(() => {
      setCurrent((c) => {
        const n = c + 0.25 * rate;
        if (n >= duration) {
          setPlaying(false);
          return duration;
        }
        return n;
      });
    }, 250);
    return () => clearInterval(t);
  }, [src, simulated, playing, rate, duration]);

  const available = !!src || !!video || simulated;
  const seek = useCallback(
    (sec: number, autoplay = false) => {
      const s = Math.max(0, duration ? Math.min(sec, duration) : sec);
      setCurrent(s);
      const a = audioRef.current;
      if (a) {
        a.currentTime = s;
        if (autoplay) void a.play();
      } else if (autoplay) setPlaying(true);
    },
    [duration],
  );
  const toggle = () => {
    const a = audioRef.current;
    if (a) {
      if (a.paused) void a.play();
      else a.pause();
    } else if (simulated) setPlaying((p) => !p);
  };
  const setRate = (r: number) => {
    setRateState(r);
    if (audioRef.current) audioRef.current.playbackRate = r;
  };
  return { available, playing, current, duration, rate, seek, toggle, setRate };
}

/** 行を、スクロールする箱（字幕の列、またはページ）の見える範囲の真ん中に寄せる。上に貼り付いた再生のバー・録画の下を避ける */
function scrollRowToCenter(row: HTMLElement, smooth: boolean) {
  if (!row.offsetParent) return; // 狭い画面で「まとめ」を出しているあいだは、字幕は隠れている
  let box: HTMLElement | null = row.parentElement;
  while (box) {
    const o = getComputedStyle(box).overflowY;
    if ((o === "auto" || o === "scroll") && box.scrollHeight > box.clientHeight + 1) break;
    box = box.parentElement;
  }
  const c = box ?? (document.scrollingElement as HTMLElement);
  const cr = box ? box.getBoundingClientRect() : { top: 0, height: window.innerHeight };
  let inset = 0;
  c.querySelectorAll<HTMLElement>(".player-sticky, .watch-media, .tx-head").forEach((el) => {
    if (getComputedStyle(el).position === "sticky" && !el.contains(row)) inset = Math.max(inset, el.getBoundingClientRect().bottom - cr.top);
  });
  inset = Math.min(Math.max(0, inset), cr.height * 0.7);
  const r = row.getBoundingClientRect();
  const top = c.scrollTop + (r.top - cr.top) - inset - Math.max(0, (cr.height - inset - r.height) / 2);
  c.scrollTo({ top: Math.max(0, top), behavior: smooth ? "smooth" : "auto" });
}

function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault(); // モーダルで開いた会議ごと閉じない。
      close();
      ref.current?.querySelector<HTMLButtonElement>("button")?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);
  return ref;
}

const FORMATS: { id: ExportFormat; label: string; mime: string }[] = [
  { id: "txt", label: "テキスト（.txt）", mime: "text/plain" },
  { id: "md", label: "Markdown（.md）", mime: "text/markdown" },
  { id: "srt", label: "字幕 SRT（.srt）", mime: "application/x-subrip" },
  { id: "vtt", label: "WebVTT（.vtt）", mime: "text/vtt" },
];

export function Detail({ initial, reload }: { initial: MeetingDetail; reload: () => void }) {
  const [meeting, setMeeting] = useState(initial.meeting);
  const [utts, setUtts] = useState<Utterance[]>(initial.utterances);
  const [bot, setBot] = useState<BotSession>(initial.bot);
  const runs = initial.runs;
  const mid = meeting.id;
  const [gaps, setGaps] = useState<Gap[]>(initial.gaps ?? []);
  useEffect(() => setGaps(initial.gaps ?? []), [initial]);

  useEffect(() => {
    setMeeting(initial.meeting);
    setUtts(initial.utterances);
    setBot(initial.bot);
  }, [initial]);

  useEffect(() => {
    const uns = [
      on("utterance", (u) => u.meetingId === mid && setUtts((l) => [...l.filter((x) => x.id !== u.id), u])),
      on("bot_state", (e) => e.meetingId === mid && setBot(e.bot)),
    ];
    return () => uns.forEach((u) => u());
  }, [mid]);

  const start = new Date(meeting.startedAt);
  // 再生する録音：ボットの録音があればそれ。なければ、文字起こしのときに録った音（音声のある最初の回）。
  // 文字起こしの音は「自分」と「ブラウザ音声」が別のファイルなので、重ねて鳴らす
  const trackRun = bot.audioPath ? undefined : runs.find((r) => r.tracks.some((t) => t.audioPath));
  const mainTrack = trackRun?.tracks.find((t) => t.kind === "browser" && t.audioPath) ?? trackRun?.tracks.find((t) => t.audioPath);
  const sideTrack = trackRun?.tracks.find((t) => t.audioPath && t !== mainTrack);
  const localPath = bot.audioPath ?? mainTrack?.audioPath ?? null;
  // 録画（ある会議）と、ブラウザ版で録った音声は、置き場の期限つき URL で鳴らす
  const extra = useMemo<MeetingExtra>(() => initial.extra ?? {}, [initial]);
  const usable = (m?: MediaRef | null) => (m && m.status !== "processing" && m.status !== "expired" ? m : null);
  const videoRef = usable(extra.video);
  const webAudioRef = !localPath && !videoRef ? usable(extra.audio) : null;
  const remoteRef = videoRef ?? webAudioRef;
  const [remoteUrl, setRemoteUrl] = useState<string | null>(null);
  useEffect(() => {
    setRemoteUrl(null);
    if (!remoteRef) return;
    let alive = true;
    api.mediaUrl(mid, remoteRef).then((u) => alive && setRemoteUrl(u), () => {});
    return () => {
      alive = false;
    };
  }, [mid, remoteRef?.file, remoteRef?.url]); // eslint-disable-line react-hooks/exhaustive-deps
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const watching = !!videoRef && !!remoteUrl; // 左に録画、右に字幕
  // ブラウザ版の録音（rec-<回のID>.m4a）は、その回の開始から始まる
  const webRun = webAudioRef?.file ? runs.find((r) => webAudioRef.file === `rec-${r.id}` || webAudioRef.file!.startsWith(`rec-${r.id}.`)) : undefined;
  const offset = watching ? (bot.recordingOffsetMs ?? 0) : localPath ? (trackRun ? trackRun.startedMs : (bot.recordingOffsetMs ?? 0)) : (webRun?.startedMs ?? 0);
  const hasRecording = watching || !!localPath || (!!webAudioRef && !!remoteUrl);
  const src = watching ? null : localPath ? audioSrc(localPath) : remoteUrl;
  const companion = watching ? null : audioSrc(sideTrack?.audioPath ?? null);
  const estimateSec = useMemo(() => {
    if (trackRun) return Math.max(0, ((trackRun.stoppedMs ?? trackRun.startedMs) - trackRun.startedMs) / 1000);
    if (!bot.recordingStartedAt || !meeting.endedAt) return 0;
    return Math.max(0, (new Date(meeting.endedAt).getTime() - new Date(bot.recordingStartedAt).getTime()) / 1000);
  }, [trackRun, bot.recordingStartedAt, meeting.endedAt]);
  const player = usePlayer(src, !!localPath && !src && !watching, estimateSec, companion, watching ? videoEl : null);
  const moreRuns = trackRun ? runs.filter((r) => r !== trackRun && r.tracks.some((t) => t.audioPath)).length : 0;

  // ---- 字幕 ----
  // filter："all" か、話者のまとまりの key
  const [filter, setFilter] = useState<string>("all");
  const [showHidden, setShowHidden] = useState(false);
  // 「。」だけの発言（以前の版で入ったもの）は出さない
  const captures = useCaptures(mid, extra.captures);
  useTermFixToasts(mid);
  // 会議のあとでも、自分で撮った画像を ⌘V で貼れる（会議の終わりの時刻に入る）
  useEffect(() => {
    if (isWeb) return;
    const f = (e: ClipboardEvent) => {
      if ((e.target instanceof Element && e.target.closest(".prep-field")) || inEvent(e.target)) return;
      const img = imageFromTransfer(e.clipboardData);
      if (!img) return;
      e.preventDefault();
      void pasteCapture(mid, img);
    };
    document.addEventListener("paste", f);
    return () => document.removeEventListener("paste", f);
  }, [mid]);
  const sorted = useMemo(() => utts.filter((u) => !isNoiseText(u.text)).sort((a, b) => a.startMs - b.startMs), [utts]);
  const hiddenCount = sorted.filter((u) => u.hidden).length;
  // ---- 話者（17.2）：同じ話者・同じ名前の発言をまとめる。名前を押すと、まとめて直せる ----
  const names = useMemo(() => initial.speakerNames ?? {}, [initial.speakerNames]);
  const nameOf = (u: Utterance) => names[u.id] || u.speakerName || null;
  const keyOf = (u: Utterance) => `${u.speaker}|${nameOf(u) ?? ""}`;
  const labelOf = (u: Utterance) => nameOf(u) ?? speakerLabel(u.speaker);
  const groups = useMemo(() => {
    const m = new Map<string, SpeakerGroup>();
    for (const u of sorted) {
      if (u.hidden) continue;
      const k = keyOf(u);
      const g = m.get(k);
      if (g) g.count++;
      else m.set(k, { key: k, speaker: u.speaker, name: nameOf(u), label: labelOf(u), count: 1 });
    }
    return [...m.values()].sort((a, b) => b.count - a.count);
  }, [sorted, initial.speakerNames]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (filter !== "all" && !groups.some((g) => g.key === filter)) setFilter("all");
  }, [groups, filter]);
  const [renaming, setRenaming] = useState<SpeakerGroup | null>(null);
  const renameSpeaker = async (g: SpeakerGroup, to: string, remember: boolean) => {
    try {
      const n = await api.renameSpeaker(mid, g.speaker, g.name, to);
      if (canRemember(g)) saveAlias(g.label, remember && to ? to : null);
      toast(to ? `${n}件の発言を「${to}」にしました` : `${n}件の発言を元の名前に戻しました`);
      reload();
    } catch (e) {
      toast(`直せませんでした：${errorMessage(e)}`);
      throw e;
    }
  };
  // ほかの会議で覚えた名前を、この会議にも当てる（会議中は当てない）
  const aliasDone = useRef(false);
  useEffect(() => {
    if (aliasDone.current || meeting.status === "active" || groups.length === 0) return;
    aliasDone.current = true;
    const aliases = loadAliases();
    const todo = groups.filter((g) => canRemember(g) && aliases[g.label] && aliases[g.label] !== g.label);
    if (!todo.length) return;
    void (async () => {
      for (const g of todo) await api.renameSpeaker(mid, g.speaker, g.name, aliases[g.label]).catch(() => 0);
      reload();
    })();
  }, [groups, meeting.status, mid, reload]);
  const nameSuggestions = useMemo(
    () => [...(extra.participants ?? []).map((p) => p.name), ...(extra.organizer ? [extra.organizer.name] : []), ...groups.map((g) => g.label), ...Object.values(loadAliases())],
    [extra.participants, extra.organizer, groups],
  );

  // ---- 字幕の中を探す（一致を強調し、前後へ移る） ----
  const [q, setQ] = useState("");
  const [qi, setQi] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  // 17.43 再生中は 1 秒に 4 回描き直すので、ここは覚えておく（毎回全部をなめない）
  const shown = useMemo(() => sorted.filter((u) => (showHidden || !u.hidden) && (filter === "all" || keyOf(u) === filter)), [sorted, showHidden, filter, names]); // eslint-disable-line react-hooks/exhaustive-deps
  const qHits = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? shown.filter((u) => u.text.toLowerCase().includes(t) || labelOf(u).toLowerCase().includes(t)).map((u) => u.id) : [];
  }, [q, shown]); // eslint-disable-line react-hooks/exhaustive-deps
  const curHit = qHits.length ? qHits[Math.min(qi, qHits.length - 1)] : null;
  // 17.43 行と行の間に入る「途切れ」と画像を、1 回の通り抜けで行ごとに分けておく（行ごとに全部を filter しない）
  const buckets = useMemo(() => {
    const m = new Map<string, { gaps: Gap[]; caps: typeof captures }>();
    let gi = 0, ci = 0;
    const gs = [...gaps].sort((a, b) => a.startMs - b.startMs);
    const cs = [...captures].sort((a, b) => a.ms - b.ms);
    let prev = -Infinity;
    for (const u of shown) {
      while (gi < gs.length && gs[gi].startMs <= prev) gi++;
      while (ci < cs.length && cs[ci].ms <= prev) ci++;
      const g0 = gi, c0 = ci;
      while (gi < gs.length && gs[gi].startMs <= u.startMs) gi++;
      while (ci < cs.length && cs[ci].ms <= u.startMs) ci++;
      if (gi > g0 || ci > c0) m.set(u.id, { gaps: gs.slice(g0, gi), caps: cs.slice(c0, ci) });
      prev = u.startMs;
    }
    return m;
  }, [shown, gaps, captures]);
  // 行に渡す操作。中身は毎回入れ替えるが、渡す入れ物は同じ（行が描き直さずに済む）
  const rowActRef = useRef<RowAct | null>(null);
  rowActRef.current = {
    register: (id, el) => {
      if (el) rowRefs.current.set(id, el);
      else rowRefs.current.delete(id);
    },
    seek: (sec) => {
      setFollowPaused(false);
      player.seek(sec, true);
    },
    rename: (u) => setRenaming(groups.find((g) => g.key === keyOf(u)) ?? { key: keyOf(u), speaker: u.speaker, name: nameOf(u), label: labelOf(u), count: 1 }),
    edit: (u) => {
      setDraft(u.text);
      setEditing(u.id);
    },
    setDraft: (t) => setDraft(t),
    cancel: () => setEditing(null),
    save: (u) => void saveEdit(u),
  };
  const rowAct = useMemo<RowAct>(() => ({
    register: (id, el) => rowActRef.current!.register(id, el),
    seek: (sec) => rowActRef.current!.seek(sec),
    rename: (u) => rowActRef.current!.rename(u),
    edit: (u) => rowActRef.current!.edit(u),
    setDraft: (t) => rowActRef.current!.setDraft(t),
    cancel: () => rowActRef.current!.cancel(),
    save: (u) => rowActRef.current!.save(u),
  }), []);
  const goHit = (d: number) => {
    if (!qHits.length) return;
    const n = (Math.min(qi, qHits.length - 1) + d + qHits.length) % qHits.length;
    setQi(n);
    setFollowPaused(true);
    const row = rowRefs.current.get(qHits[n]);
    if (row) scrollRowToCenter(row, true);
  };
  useEffect(() => {
    setQi(0);
    if (qHits[0]) {
      const row = rowRefs.current.get(qHits[0]);
      if (row) {
        setFollowPaused(true);
        scrollRowToCenter(row, false);
      }
    }
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps

  const posMs = player.current * 1000 + offset;
  // activeId：強調する行（話している間と、その後4秒）。atId：今の位置より前で最後の行（話の合間も追いかける先）
  const [activeId, atId] = useMemo(() => {
    if (!hasRecording || (!player.playing && player.current === 0)) return [null, null];
    const list = sorted.filter((u) => !u.hidden);
    let found: Utterance | null = null;
    for (const u of list) {
      if (u.startMs <= posMs) found = u;
      else break;
    }
    return [found && posMs <= found.endMs + 4000 ? found.id : null, found?.id ?? null];
  }, [sorted, posMs, hasRecording, player.playing, player.current]);

  const rowRefs = useRef(new Map<string, HTMLDivElement>());

  // 履歴の開閉やモーダルによって変わる、会議詳細そのものの幅で判断する。
  const dockRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<"compact" | "regular" | "wide" | "landscape">("regular");
  const canSplit = layout === "wide" || layout === "landscape";
  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    const phone = window.matchMedia(LANDSCAPE_PHONE);
    const ro = new ResizeObserver(([{ contentRect: { width } }]) => setLayout(phone.matches ? "landscape" : width >= 860 ? "wide" : width < 540 ? "compact" : "regular"));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // スマホは向きごとに直近の表示を保つ。PC の幅変更は同じ選択を使う。
  const normalView = useState<NoteView>("split");
  const landscapeView = useState<NoteView>("split");
  const [view, setView] = layout === "landscape" ? landscapeView : normalView;
  const [captionTools, setCaptionTools] = useState(false);
  const compactCaptions = layout === "landscape" || (layout === "compact" && window.matchMedia("(pointer: coarse)").matches);
  const split = canSplit && view === "split";
  const splitRef = useRef(split);
  splitRef.current = split;
  const showCaps = split || view === "caps";
  const [askOpen, setAskOpen] = useState(false);
  const [askMounted, setAskMounted] = useState(false); // 一度開いたら残す（聞いた答え・書きかけの質問を失わない）
  useEffect(() => {
    // AI の下に隠れた操作へ Tab キーで移動しない。横並びなら右の字幕は操作できる。
    const body = bodyRef.current;
    body?.querySelector(".detail-main")?.toggleAttribute("inert", askOpen);
    body?.querySelector(".detail-caps")?.toggleAttribute("inert", askOpen && !split);
  }, [askOpen, split]);
  useEffect(() => {
    if (!askOpen) return;
    setAskMounted(true);
    const t = setTimeout(() => bodyRef.current?.querySelector<HTMLElement>(".detail-ask textarea")?.focus(), 50);
    return () => clearTimeout(t);
  }, [askOpen]);
  const askBtn = useRef<HTMLButtonElement>(null);
  const closeAsk = () => {
    setAskOpen(false);
    askBtn.current?.focus();
  };
  const openCaptions = () => {
    if (!splitRef.current) {
      setView("caps");
      setAskOpen(false);
    }
  };

  // ---- 概要（P0）：要約・メモ・印を最上部に ----
  const highlights: Highlight[] = extra.highlights ?? [];
  const jumpTo = (ms: number) => {
    openCaptions();
    if (hasRecording && ms - offset >= 0) {
      setFollowPaused(false);
      player.seek((ms - offset) / 1000, true);
      return;
    }
    const target = [...sorted].reverse().find((u) => u.startMs <= ms) ?? sorted[0];
    if (target) setTimeout(() => rowRefs.current.get(target.id)?.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
  };
  // 「AI に聞く（すべての会議）」の根拠から開いたとき：その時刻へ移る
  useEffect(() => {
    const ms = takeJump(mid);
    if (ms != null) setTimeout(() => jumpTo(ms), 400);
  }, [mid]); // eslint-disable-line react-hooks/exhaustive-deps
  // ---- 再生位置を追いかける。自分でスクロールしたら止め、「再生位置に戻る」で戻す ----
  const sideRef = useRef<HTMLDivElement>(null);
  const [followPaused, setFollowPaused] = useState(false);
  const scrollToRow = useCallback((id: string, smooth: boolean) => {
    const row = rowRefs.current.get(id);
    if (row) scrollRowToCenter(row, smooth);
  }, []);
  const follow = {
    paused: followPaused && hasRecording,
    resume: () => {
      setFollowPaused(false);
      if (atId) scrollToRow(atId, true);
    },
  };
  useEffect(() => {
    if (!hasRecording) return;
    const keys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);
    // 字幕の欄の中で動かしたときだけ止める（メモや要約を読み進めても、字幕は追いかけ続ける）
    const pause = (e: Event) => {
      if (sideRef.current?.contains(e.target as Node | null)) setFollowPaused(true);
    };
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (keys.has(e.key) && !(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON|VIDEO)$/.test(t.tagName)))) pause(e);
    };
    window.addEventListener("wheel", pause, { passive: true });
    window.addEventListener("touchmove", pause, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("wheel", pause);
      window.removeEventListener("touchmove", pause);
      window.removeEventListener("keydown", onKey);
    };
  }, [hasRecording]);
  useEffect(() => {
    if (atId && !followPaused) scrollToRow(atId, player.playing);
  }, [atId, view, split]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- キー操作：Space 再生・停止、←→ 5秒、Shift+←→ 15秒、< > 速さ、/ ⌘F 字幕を探す、? 一覧 ----
  const [helpOpen, setHelpOpen] = useState(false);
  const keyState = useRef({ player, hasRecording });
  keyState.current = { player, hasRecording };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector("dialog[open]") || inEvent(t)) return;
      const { player: p, hasRecording: rec } = keyState.current;
      const mod = e.metaKey || e.ctrlKey;
      if ((e.key === "f" && mod) || (e.key === "/" && !mod)) {
        e.preventDefault();
        openCaptions();
        setTimeout(() => searchRef.current?.focus(), 30);
        return;
      }
      if (mod || e.altKey) return;
      if (e.key === "?") {
        e.preventDefault();
        setHelpOpen(true);
        return;
      }
      if (!rec || !p.available) return;
      if (e.key === " " && !(t && /^(BUTTON|VIDEO|A)$/.test(t.tagName))) {
        e.preventDefault();
        p.toggle();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        if (t && t.tagName === "VIDEO") return;
        e.preventDefault();
        const step = (e.shiftKey ? 15 : 5) * (e.key === "ArrowLeft" ? -1 : 1);
        setFollowPaused(false);
        p.seek(p.current + step, p.playing);
      } else if (e.key === ">" || e.key === "<") {
        const order = [0.75, 1, 1.25, 1.5, 2];
        const i = order.indexOf(p.rate);
        const n = order[Math.max(0, Math.min(order.length - 1, (i < 0 ? 1 : i) + (e.key === ">" ? 1 : -1)))];
        p.setRate(n);
        toast(`再生速度 ${n}倍`);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // ---- 検索と置換（15章）：誤変換した固有名詞などを、まとめて直す ----
  const [replacing, setReplacing] = useState(false);
  const [find, setFind] = useState("");
  const [repl, setRepl] = useState("");
  const [replacingNow, setReplacingNow] = useState(false);
  const hits = useMemo(() => (find ? utts.filter((u) => !u.hidden && u.text.includes(find)) : []), [utts, find]);
  const replaceAll = async () => {
    if (!find || hits.length === 0) return;
    setReplacingNow(true);
    let done = 0;
    try {
      for (const u of hits) {
        const text = u.text.split(find).join(repl).trim();
        if (!text || text === u.text) continue;
        const nu = await api.updateUtterance(u.id, text);
        setUtts((l) => l.map((x) => (x.id === nu.id ? nu : x)));
        done++;
      }
      toast(`${done}件の発言を直しました`);
      setFind("");
      setRepl("");
    } catch (e) {
      toast(`${done}件を直したところで止まりました：${errorMessage(e)}`);
    } finally {
      setReplacingNow(false);
    }
  };

  // ---- 手直し ----
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const saveEdit = async (u: Utterance) => {
    const text = draft.trim();
    if (!text || text === u.text) {
      setEditing(null);
      return;
    }
    setSaving(true);
    try {
      const nu = await api.updateUtterance(u.id, text);
      setUtts((l) => l.map((x) => (x.id === nu.id ? nu : x)));
      setEditing(null);
      toast("字幕を直しました");
    } catch (e) {
      toast(`保存できませんでした：${errorMessage(e)}`);
    } finally {
      setSaving(false);
    }
  };

  // ---- 書き出し・名前・削除 ----
  const [exportOpen, setExportOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const exportRef = useDismiss(exportOpen, useCallback(() => setExportOpen(false), []));
  const moreRef = useDismiss(moreOpen, useCallback(() => setMoreOpen(false), []));
  const titleRef = useRef<InlineTitleHandle>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const copyText = async (format: ExportFormat = "txt") => {
    try {
      const text = await api.exportMeeting(mid, format);
      await navigator.clipboard.writeText(text);
      toast(format === "txt" ? "テキストをコピーしました" : `${format.toUpperCase()} をコピーしました`);
    } catch (e) {
      toast(`コピーできませんでした：${errorMessage(e)}`);
    }
  };
  const saveFile = async (format: ExportFormat) => {
    try {
      const text = await api.exportMeeting(mid, format);
      const f = FORMATS.find((x) => x.id === format)!;
      const url = URL.createObjectURL(new Blob([text], { type: `${f.mime};charset=utf-8` }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${meeting.title.replace(/[\\/:*?"<>|]/g, "_")}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportOpen(false);
    } catch (e) {
      toast(`書き出せませんでした：${errorMessage(e)}`);
    }
  };
  const doRename = async (t: string) => {
    try {
      await api.renameMeeting(mid, t);
      setMeeting({ ...meeting, title: t });
    } catch (e) {
      toast(`名前を変えられませんでした：${errorMessage(e)}`);
      throw e;
    }
  };
  const [naming, setNaming] = useState(false);
  const doNameAI = async () => {
    setNaming(true);
    try {
      const t = await api.nameMeeting(mid);
      if (t) {
        setMeeting({ ...meeting, title: t });
        toast(`会議名を「${t}」にしました`);
      }
      reload();
    } catch (e) {
      toast(`会議名を付けられませんでした：${errorMessage(e)}`);
    } finally {
      setNaming(false);
    }
  };
  const doDelete = async () => {
    try {
      await api.deleteMeeting(mid);
      setConfirmDelete(false);
      toast("会議を削除しました");
      navigate({ name: "home" });
    } catch (e) {
      toast(`削除できませんでした：${errorMessage(e)}`);
    }
  };

  const durMin = meeting.endedAt ? Math.round((new Date(meeting.endedAt).getTime() - start.getTime()) / 60000) : null;
  const engines = useMemo(() => {
    const labels = new Set(runs.map((r) => engineLabel(r.engine)));
    // 会議中に切り替えても、録音の回には最初のエンジンが残る。
    if (utts.some((u) => u.engine === "speechmatics")) labels.add(engineLabel("speechmatics"));
    return [...labels].join("・");
  }, [runs, utts]);
  const recMin = Math.round((player.duration || estimateSec) / 60);
  const minutesMode = !!(extra.minutes || extra.issueMode);
  const visibleCount = sorted.filter((u) => !u.hidden).length;
  const store = useDigest(mid, extra, reload);
  const todos = todosOf(store.value);
  const link = extra.calendarEvent;
  const hasEvent = !!link?.start && !link.detached && Number.isFinite(Date.parse(link.start));
  const { prev, next } = useNeighbors(meeting, link);
  const people = [...(extra.organizer ? [extra.organizer.name] : []), ...(extra.participants ?? []).map((p) => p.name)];
  const todoPeople = [...new Set(["自分", ...people, ...groups.filter((g) => g.name).map((g) => g.label)])];
  const mainRef = useRef<HTMLDivElement>(null);
  const openSection = (id: string) => {
    setAskOpen(false);
    if (!split) setView("main");
    requestAnimationFrame(() => {
      const target = mainRef.current?.querySelector<HTMLElement>(`#${id}`);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "start" });
    });
  };
  const date = NOTE_DATE.format(start);
  const guests = [...new Set(people.map((name) => name.trim()).filter(Boolean))];
  const playerNote = !localPath
    ? "ブラウザ版で録った音声です。"
    : trackRun
      ? `文字起こしのときに録った音声です${sideTrack ? "（自分とブラウザ音声を重ねて再生）" : mainTrack?.kind === "mic" ? "（自分のマイクだけ）" : "（ブラウザ音声だけ）"}。`
      : `録音は ${bot.recordingStartedAt ? hm(bot.recordingStartedAt) : "—"} から（ボットが録音を始めた時点）。`;

  const captureStrip = <CaptureStrip meetingId={mid} items={captures} start={start} onGo={() => setFollowPaused(true)} />;
  return (
    <div ref={dockRef} className={`detail-dock meeting-note${split ? " is-split" : ""}`} data-layout={layout}>
      <header className="note-header">
        <div className="note-meta">
          <a className="detail-back" href={href({ name: "home" })}>← 会議一覧</a>
          <Icon name="calendar" />
          <time dateTime={meeting.startedAt} title={fmtDateTime(meeting.startedAt)}>
            <span><span className="note-year">{start.getFullYear()}年</span>{date}</span>
            <span>{hm(meeting.startedAt)}{meeting.endedAt ? ` – ${hm(meeting.endedAt)}` : ""}</span>
            {durMin != null && <span className="note-duration">{durMin}分</span>}
          </time>
          {meeting.status === "interrupted" && <span className="mm-status mm-error">途中で終了</span>}
          <Contents
            box={mainRef}
            openSection={openSection}
            items={[
              ["sec-sum", minutesMode ? "議事メモ" : "要約"],
              ["sec-todo", `次にやること${todos.length ? ` ${todos.filter((t) => t.done).length}/${todos.length}` : ""}`],
              ["sec-memo", "メモ"],
              ["sec-info", "参加者・予定"],
            ]}
          />
          <div ref={moreRef} style={{ position: "relative" }}>
            <button
              type="button"
              className="mm-btn mm-ghost mm-sm"
              title="その他の操作"
              aria-label="その他の操作"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => {
                setMoreOpen((o) => !o);
                setExportOpen(false);
              }}
            >
              <Icon name="more-horizontal" />
            </button>
            {moreOpen && (
              <Pop className="menu" role="menu" aria-label="会議の操作">
                <div className="menu-label">
                  {extra.titleSource === "ai" && <div>AI が付けた名前</div>}
                  <div>字幕 {visibleCount}件{engines ? `・${engines}` : ""}</div>
                  {hasRecording && <div>録音 {recMin}分</div>}
                </div>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    setMoreOpen(false);
                    requestAnimationFrame(() => titleRef.current?.focus());
                  }}
                >
                  名前を変更
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  disabled={naming || visibleCount === 0}
                  onClick={() => {
                    setMoreOpen(false);
                    void doNameAI();
                  }}
                >
                  {naming ? "名前を考えています…" : "AI で名前を付け直す"}
                </button>
                {!isWeb && bot.audioPath && meeting.status !== "active" && (
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    onClick={() => {
                      setMoreOpen(false);
                      void (async () => {
                        // 17.33 ボットの録音を全部文字にし直す（今の字幕は隠す。消さない）
                        if (!(await askConfirm("録音ボットの録音を全部文字にし直して、この会議の字幕にします。今の字幕は「置き換え」として隠します（消しません）。", { title: "ボットの録音から字幕を作り直す", ok: "作り直す" }))) return;
                        try {
                          const n = await api.retranscribeFromBot(mid);
                          toast(`ボットの録音から字幕を作っています（${n} 区間）`);
                          reload();
                        } catch (e) {
                          toast(`作り直せませんでした：${errorMessage(e)}`);
                        }
                      })();
                    }}
                  >
                    {extra.imported ? "録音から字幕を作り直す" : "ボットの録音から字幕を作り直す"}
                  </button>
                )}
                <div className="menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item danger"
                  onClick={() => {
                    setConfirmDelete(true);
                    setMoreOpen(false);
                  }}
                >
                  会議を削除
                </button>
              </Pop>
            )}
          </div>
        </div>
        <h1 className="note-title" aria-label={meeting.title}>
          <InlineTitle ref={titleRef} value={meeting.title} onSave={doRename} />
        </h1>
        <div className="note-guests">
          <button type="button" className="note-roster" onClick={() => openSection("sec-info")} title="参加者・予定を確認">
            {guests.length > 0 && (
              <span className="note-avatars" aria-hidden="true">
                {guests.slice(0, 3).map((name) => <b key={name}>{[...name][0]}</b>)}
              </span>
            )}
            <span className="note-names">{guests.join("、") || "参加者・予定"}</span>
          </button>
          {hasEvent && (
            <button type="button" className="mm-btn mm-ghost mm-sm" onClick={() => openSection("sec-info")}>
              <Icon name="calendar" />予定を開く
            </button>
          )}
          {meeting.meetingUrl && meeting.status === "active" && <JoinMeeting url={meeting.meetingUrl} calendarId={extra.calendarEvent?.calendarId ?? null} />}
        </div>
        <div className="note-modes">
          <div className="mm-tabs" role="group" aria-label="ノートの表示">
            {canSplit && (
              <button type="button" aria-pressed={split} onClick={() => { setView("split"); setAskOpen(false); }}>
                <Icon name="columns" />横並び
              </button>
            )}
            <button type="button" aria-pressed={!showCaps} onClick={() => { setView("main"); setAskOpen(false); }}>まとめ・メモ</button>
            <button type="button" aria-pressed={view === "caps"} onClick={() => { setView("caps"); setAskOpen(false); }}>字幕</button>
          </div>
          <div className="note-actions">
            <button ref={askBtn} type="button" className="mm-btn mm-ghost mm-sm" aria-expanded={askOpen} onClick={() => setAskOpen((o) => !o)}>
              <Icon name="sparkles" /><span>AI に聞く</span>
            </button>
            <div ref={exportRef} style={{ position: "relative" }}>
              <button
                type="button"
                className="mm-btn mm-ghost mm-sm"
                aria-label="字幕を書き出す"
                aria-haspopup="true"
                aria-expanded={exportOpen}
                onClick={() => {
                  setExportOpen((o) => !o);
                  setMoreOpen(false);
                }}
                disabled={visibleCount === 0}
              >
                <Icon name="download" /><span>書き出す</span>
              </button>
              {exportOpen && (
                <Pop className="menu" role="group" aria-label="書き出す形式" style={{ minWidth: "min(300px, 100vw - 16px)" }}>
                  <div className="menu-label">SRT・WebVTT は録音の時刻に合わせます</div>
                  {FORMATS.map((f) => (
                    <div className="export-row" key={f.id}>
                      <span>{f.label}</span>
                      <button type="button" className="btn btn-sm" onClick={() => copyText(f.id)} aria-label={`${f.label}をコピー`}>
                        コピー
                      </button>
                      <button type="button" className="btn btn-sm" onClick={() => saveFile(f.id)} aria-label={`${f.label}を保存`}>
                        保存
                      </button>
                    </div>
                  ))}
                </Pop>
              )}
            </div>
            <SendMenu meetingId={mid} title={meeting.title} startedAt={meeting.startedAt} extra={{ ...extra, ...store.value }} />
          </div>
        </div>
      </header>
      {isWeb && (meeting.status === "active" || (bot.state !== "none" && bot.state !== "done")) && (
        <WebBotCard meetingId={mid} meetingUrl={meeting.meetingUrl} active={meeting.status === "active"} bot={bot} reload={reload} />
      )}
      <div ref={bodyRef} className={`detail-body${split ? "" : " narrow"}`}>
        <div className="detail-main" ref={mainRef} hidden={view === "caps"}>
          <section id="sec-sum" className="detail-sec" tabIndex={-1} aria-labelledby="h-sum">
            {minutesMode ? (
              <MinutesView meetingId={mid} store={store} start={start} onJump={jumpTo} expecting={!!extra.issueMode && !!meeting.endedAt && Date.now() - new Date(meeting.endedAt).getTime() < 180_000} />
            ) : (
              <SummaryView meetingId={mid} store={store} utts={sorted} start={start} onJump={jumpTo} />
            )}
          </section>
          <section id="sec-todo" className="detail-sec" tabIndex={-1} aria-labelledby="h-todo">
            <div className="sec-head">
              <h2 id="h-todo">次にやること</h2>
              {todos.length > 0 && (
                <span className="muted small">
                  {todos.filter((t) => t.done).length} / {todos.length} 完了
                </span>
              )}
            </div>
            <TodoList todos={todos} change={store.todos} people={todoPeople} start={start} onJump={jumpTo} />
          </section>
          <section id="sec-memo" className="detail-sec" tabIndex={-1} aria-labelledby="h-memo">
            <MemoPane meetingId={mid} extra={extra} start={start} highlights={highlights} onJump={jumpTo} disabled={visibleCount === 0} />
          </section>
          {(prev || next) && (
            <div className="detail-prev">
              {prev && <PrevMeeting key={prev.meeting.id} prev={prev} />}
              {next && (
                <a className="small next-meeting" href={href({ name: "meeting", id: next.meeting.id })}>
                  次回（{fmtDateTime(next.meeting.startedAt)}）を開く →
                </a>
              )}
            </div>
          )}
          <section id="sec-info" className="detail-sec" tabIndex={-1} aria-labelledby="h-info">
            <div className="sec-head">
              <h2 id="h-info">参加者・予定</h2>
            </div>
            {hasEvent && <Suspense fallback={<EventInfo link={link!} event={undefined} />}><MeetingEvent meetingId={mid} link={link!} place="inline" /></Suspense>}
            <Participants meetingId={mid} extra={extra} onSaved={reload} />
            {hasEvent && <p className="muted small">この参加者の欄の変更は、カレンダーの招待には反映されません。招待する相手は、上の予定で変えてください。</p>}
            <MeetingLinks key={mid} meetingId={mid} refreshKey={JSON.stringify([extra.participants ?? [], extra.organizer ?? null, link])} />
            {!watching && extra.video && <MediaCard meetingId={mid} media={extra.video} kind="video" />}
            {!(webAudioRef && hasRecording) && !extra.video && extra.audio && <MediaCard meetingId={mid} media={extra.audio} kind="audio" />}
            <PrepBox meetingId={mid} initial={extra.prep} defaultOpen={false} />
          </section>
        </div>
        <div className="detail-caps" hidden={!showCaps}>
        {watching && (
          <div className="watch-media">
            <video ref={setVideoEl} src={remoteUrl!} controls playsInline preload="metadata" aria-label="録画" />
          </div>
        )}
        {!compactCaptions && captureStrip}
        <div className="detail-tx-scroll" ref={sideRef}>
      <section aria-labelledby="tx-h" className="detail-tx">
        <div className="tx-head">
          <h2 id="tx-h" className="sr-only">
            字幕
          </h2>
          <div className="tx-tools">
            <div className="tx-search" role="search">
              <input
                ref={searchRef}
                className="input"
                type="search"
                aria-label="字幕の中を探す"
                placeholder="字幕の中を探す"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    goHit(e.shiftKey ? -1 : 1);
                  }
                  if (e.key === "Escape" && q) {
                    e.stopPropagation();
                    setQ("");
                  }
                }}
              />
              {q.trim() && (
                <>
                  <span className="tx-search-count" aria-live="polite">
                    {qHits.length ? `${Math.min(qi, qHits.length - 1) + 1} / ${qHits.length}` : "0件"}
                  </span>
                  <button type="button" className="btn btn-sm btn-icon" aria-label="前の一致" onClick={() => goHit(-1)} disabled={!qHits.length}>
                    ↑
                  </button>
                  <button type="button" className="btn btn-sm btn-icon" aria-label="次の一致" onClick={() => goHit(1)} disabled={!qHits.length}>
                    ↓
                  </button>
                </>
              )}
            </div>
            {compactCaptions && (
              <button type="button" className="btn btn-sm tx-more" aria-label="字幕の操作" aria-expanded={captionTools} onClick={() => setCaptionTools(v => !v)}>
                <Icon name="more-horizontal" />
              </button>
            )}
            <button type="button" className="btn btn-sm" aria-expanded={replacing} onClick={() => setReplacing((v) => !v)}>
              置換
            </button>
            {watching && (
              <button
                type="button"
                className="btn btn-sm"
                aria-label={`再生速度 ${player.rate}倍`}
                onClick={() => player.setRate(RATES[(RATES.indexOf(player.rate) + 1) % RATES.length])}
              >
                {player.rate}×
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={() => copyText("txt")} disabled={visibleCount === 0} title="字幕をテキストでコピー">
              コピー
            </button>
            <TermButton meetingId={mid} />
            <button type="button" className="btn btn-sm btn-icon" aria-label="キー操作の一覧" title="キー操作（?）" onClick={() => setHelpOpen(true)}>
              ?
            </button>
            {hiddenCount > 0 && (
              <label className="check" style={{ fontSize: 13 }}>
                <input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
                非表示の発言も表示（{hiddenCount}件）
              </label>
            )}
            {groups.length > 1 && (
              <label className="tx-speaker-filter">
                <span className="sr-only">表示する話者</span>
                <select className="select" value={filter} onChange={(e) => setFilter(e.target.value)}>
                  <option value="all">話者：すべて</option>
                  {groups.map((g) => (
                    <option key={g.key} value={g.key}>
                      {g.label}（{g.count}件）
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        </div>
        {compactCaptions && captionTools && captureStrip}
        {replacing && (
          <form
            className="card tx-replace"
            onSubmit={(e) => {
              e.preventDefault();
              void replaceAll();
            }}
          >
            <label>
              <span className="small muted">さがす語</span>
              <input className="input" value={find} onChange={(e) => setFind(e.target.value)} placeholder="例：マイレック" autoFocus />
            </label>
            <label>
              <span className="small muted">置きかえる語</span>
              <input className="input" value={repl} onChange={(e) => setRepl(e.target.value)} placeholder="例：myrec" />
            </label>
            <span className="small muted" aria-live="polite">
              {find ? `${hits.length}件の発言に見つかりました` : "字幕の中の語を、まとめて直せます。"}
            </span>
            <button type="submit" className="btn btn-primary btn-sm" disabled={!find || hits.length === 0 || replacingNow}>
              {replacingNow ? "置きかえています…" : "すべて置きかえる"}
            </button>
          </form>
        )}
        <div className="card tx">
          {shown.length === 0 ? (
            <p className="empty">{utts.length === 0 ? "この会議には字幕がありません。" : "該当する発言はありません。"}</p>
          ) : (
            shown.map((u) => {
              const b = buckets.get(u.id);
              const isEditing = editing === u.id;
              return (
                <TxRow
                  key={u.id}
                  u={u}
                  gapsHere={b?.gaps ?? NONE_GAPS}
                  capsHere={b?.caps ?? NONE_CAPS}
                  startIso={meeting.startedAt}
                  mid={mid}
                  offset={offset}
                  hasRecording={hasRecording}
                  active={activeId === u.id}
                  cur={curHit === u.id}
                  q={q}
                  name={nameOf(u)}
                  label={labelOf(u)}
                  editing={isEditing}
                  draft={isEditing ? draft : ""}
                  saving={isEditing && saving}
                  act={rowAct}
                />
              );
            })
          )}
          {shown.length > 0 && gaps.filter((g) => g.startMs > shown[shown.length - 1].startMs).map((g) => <GapRow key={`gap-${g.startMs}`} gap={g} start={start} />)}
          {captures.filter((c) => shown.length === 0 || c.ms > shown[shown.length - 1].startMs).map((c) => (
            <div className="tx-cap" key={c.id}>
              <CaptureImage meetingId={mid} item={c} start={start} />
            </div>
          ))}
        </div>
      </section>
        </div>
        {follow.paused && atId && (
          <button type="button" className="btn btn-md follow-btn" onClick={follow.resume}>
            再生位置に戻る
          </button>
        )}
        </div>
        {askMounted && (
          <aside
            className="detail-ask"
            aria-label="AI に聞く"
            hidden={!askOpen}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              e.preventDefault();
              closeAsk();
            }}
          >
            <div className="sec-head">
              <h2>AI に聞く</h2>
              <button type="button" className="btn btn-sm btn-icon" aria-label="AI に聞くを閉じる" onClick={closeAsk}>
                ×
              </button>
            </div>
            <AskClaude meetingId={mid} initial={extra.qa ?? []} live={meeting.status === "active"} start={start} onJump={jumpTo} onMemo={(t) => putIntoMemo(mid, t)} />
          </aside>
        )}
      </div>
      {hasRecording && (!watching || !showCaps) ? (
        <PlayerBar player={player} note={playerNote} warn={moreRuns > 0 ? `${moreRuns + 1} 回に分けた会議です。再生できるのは最初の回だけです` : ""} />
      ) : bot.state === "ingesting" || bot.state === "recording" ? (
        <p className="player-bar muted small">録音を取り込んでいます。できしだい、ここで再生できます。</p>
      ) : null}

      <SpeakerDialog group={renaming} suggestions={nameSuggestions} onSave={renameSpeaker} onClose={() => setRenaming(null)} />
      <ShortcutHelp open={helpOpen} onClose={() => setHelpOpen(false)} />
      <ConfirmDialog
        open={confirmDelete}
        title="この会議を削除しますか"
        body={`「${meeting.title}」の字幕と録音をこの Mac から削除します。元に戻せません。`}
        confirmLabel="削除する"
        danger
        onConfirm={doDelete}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  );
}

/** 目次を開いたとき、スクロール位置に対応する見出しを示す。 */
function Contents({ box, items, openSection }: { box: React.RefObject<HTMLDivElement>; items: [id: string, label: string][]; openSection: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, useCallback(() => setOpen(false), []));
  const [cur, setCur] = useState(items[0][0]);
  const ids = items.map(([id]) => id).join();
  useEffect(() => {
    const el = box.current;
    if (!el || !open) return;
    const f = () => {
      if (!el.clientHeight) return; // 狭い画面で「字幕」を出しているあいだ
      const top = el.getBoundingClientRect().top + 32;
      const end = el.scrollHeight - el.clientHeight - el.scrollTop < 4 && el.scrollTop > 0;
      const list = ids.split(",");
      setCur(end ? list[list.length - 1] : ([...list].reverse().find((id) => (el.querySelector(`#${id}`)?.getBoundingClientRect().top ?? Infinity) <= top) ?? list[0]));
    };
    f();
    el.addEventListener("scroll", f, { passive: true });
    const ro = new ResizeObserver(f);
    ro.observe(el);
    return () => {
      el.removeEventListener("scroll", f);
      ro.disconnect();
    };
  }, [box, ids, open]);
  return (
    <div className="note-index" ref={ref}>
      <button type="button" className="mm-btn mm-ghost mm-sm" aria-label="目次" title="目次" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="list" />
      </button>
      {open && (
        <Pop className="menu" role="navigation" aria-label="目次">
          {items.map(([id, label]) => (
            <button key={id} className="menu-item" type="button" aria-current={cur === id ? "true" : undefined} onClick={() => { setOpen(false); openSection(id); }}>
              {label}
            </button>
          ))}
        </Pop>
      )}
    </div>
  );
}

/** 録音の再生。画面の下に、いつも全幅で出す（17.85） */
function PlayerBar({ player, note, warn }: { player: ReturnType<typeof usePlayer>; note: string; warn: string }) {
  return (
    <section className="player-bar" aria-label="録音の再生" title={note}>
      <div className="player-row">
        <button type="button" className="play" aria-label={player.playing ? "一時停止" : "再生"} onClick={player.toggle} disabled={!player.available}>
          {player.playing ? (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="3.5" y="2.5" width="3" height="11" rx="1" />
              <rect x="9.5" y="2.5" width="3" height="11" rx="1" />
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M4 2.5L13 8L4 13.5Z" />
            </svg>
          )}
        </button>
        <span>{hms(player.current)}</span>
        <input
          className="range"
          type="range"
          min={0}
          max={Math.max(1, player.duration)}
          step={1}
          value={player.current}
          aria-label="再生位置"
          aria-valuetext={hms(player.current)}
          style={{ ["--p" as string]: `${player.duration ? (player.current / player.duration) * 100 : 0}%` }}
          onChange={(e) => player.seek(Number(e.target.value))}
        />
        <span>{hms(player.duration)}</span>
        <button
          type="button"
          className="rate"
          aria-label={`再生速度 ${player.rate}倍`}
          onClick={() => player.setRate(RATES[(RATES.indexOf(player.rate) + 1) % RATES.length])}
        >
          {player.rate}×
        </button>
      </div>
      {warn && <p className="muted small">{warn}</p>}
    </section>
  );
}

/** 記録が途切れた区間（スリープなど）。設計書 9章 */
export function GapRow({ gap, start }: { gap: Gap; start: Date }) {
  return (
    <div className="cap-gap" role="note">
      （中断 {clock(start, gap.startMs)}–{clock(start, gap.endMs)}）
    </div>
  );
}

/** ブラウザ版：録音ボットの状態と操作（退出・呼び直し・会議を終える） */
/** 17.40 会議の画面の「会議に参加」。Meet なら、結び付けた予定のアカウントで入る */
function JoinMeeting({ url, calendarId }: { url: string; calendarId: string | null }) {
  const [account, setAccount] = useState<string | null>(null);
  useEffect(() => {
    if (!calendarId || !isMeet(url)) return;
    let alive = true;
    api.listCalendars().then((r) => alive && setAccount(r.calendars.find((c) => c.id === calendarId)?.account ?? null), () => {});
    return () => {
      alive = false;
    };
  }, [calendarId, url]);
  const as = joinAccount(undefined, account);
  return (
    <a className="btn btn-md btn-primary" href={joinUrl(url, as)} target="_blank" rel="noreferrer" title={as ? `${as} で入る` : url}>
      {isMeet(url) ? "Google Meet に参加" : "会議に参加"}
    </a>
  );
}

function WebBotCard({ meetingId, meetingUrl, active, bot, reload }: { meetingId: string; meetingUrl: string | null; active: boolean; bot: BotSession; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const live = ["preparing", "waiting", "joined", "recording"].includes(bot.state);
  const run = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await f();
      reload();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card" aria-label="録音ボット" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
        <span style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 14 }}>
          録音ボット
          {bot.state === "none" ? (
            <span className="badge">未使用</span>
          ) : (
            <span className={`badge ${bot.state === "failed" ? "badge-err" : bot.state === "recording" ? "badge-live" : "badge-on"}`}>{botStateLabel[bot.state]}</span>
          )}
        </span>
        <span style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {live && (
            <button type="button" className="btn btn-md" disabled={busy} onClick={() => run(() => api.leaveBot(meetingId))}>
              退出させる
            </button>
          )}
          {(bot.state === "failed" || bot.state === "none") && meetingUrl && (
            <button type="button" className="btn btn-md" disabled={busy} onClick={() => run(() => api.callBot(meetingId, meetingUrl))}>
              {bot.state === "none" ? "ボットを呼ぶ" : "もう一度呼ぶ"}
            </button>
          )}
          {active && (
            <button type="button" className="btn btn-md" disabled={busy} onClick={() => run(() => api.endMeeting(meetingId))}>
              会議を終える
            </button>
          )}
        </span>
      </div>
      {bot.state === "waiting" && <p className="small muted" style={{ margin: 0 }}>待合室にいます。会議の主催者がボットを入室させると録音が始まります。</p>}
      {bot.error && <p className="error-text" style={{ margin: 0 }}>{bot.error}</p>}
      {live && <p className="small muted" style={{ margin: 0 }}>このページを開いている間、状態を確かめます。終わると録音をクラウドに保存し、ここで再生できます。</p>}
      {err && <p className="error-text" role="alert" style={{ margin: 0 }}>{err}</p>}
    </section>
  );
}

/** 一致した部分をすべて強調する */
type RowAct = {
  register: (id: string, el: HTMLDivElement | null) => void;
  seek: (sec: number) => void;
  rename: (u: Utterance) => void;
  edit: (u: Utterance) => void;
  setDraft: (t: string) => void;
  cancel: () => void;
  save: (u: Utterance) => void;
};
const NONE_GAPS: Gap[] = [];
const NONE_CAPS: never[] = [];

/** 17.43 字幕の 1 行。中身が変わった行だけ描き直す（再生中の位置が動いても、強調が移る 2 行だけ） */
const TxRow = memo(function TxRow(p: {
  u: Utterance; gapsHere: Gap[]; capsHere: ReturnType<typeof useCaptures>; startIso: string; mid: string; offset: number; hasRecording: boolean;
  active: boolean; cur: boolean; q: string; name: string | null; label: string; editing: boolean; draft: string; saving: boolean; act: RowAct;
}) {
  const { u, act } = p;
  const start = new Date(p.startIso);
  const recPos = (u.startMs - p.offset) / 1000;
  const beforeRec = p.hasRecording && recPos < 0;
  const at = clock(start, u.startMs);
  return (
    <>
      {p.gapsHere.map((g) => <GapRow key={`gap-${g.startMs}`} gap={g} start={start} />)}
      {p.capsHere.map((c) => (
        <div className="tx-cap" key={c.id}>
          <CaptureImage meetingId={p.mid} item={c} start={start} />
        </div>
      ))}
      <div
        ref={(el) => act.register(u.id, el)}
        className={`tx-row${p.active ? " playing" : ""}${u.hidden ? " hidden-utt" : ""}${p.cur ? " search-cur" : ""}`}
        aria-current={p.active ? "true" : undefined}
      >
        <span className="tx-time">
          {p.hasRecording && !beforeRec ? (
            <button type="button" onClick={() => act.seek(recPos)} aria-label={`${at} から再生`}>
              {at}
            </button>
          ) : (
            <span className="plain">{at}</span>
          )}
          {beforeRec && <span className="pre">録音前</span>}
        </span>
        <button
          type="button"
          className={`chip chip-btn ${speakerChipClass(u.speaker, p.name)}`}
          title="押すと、この話者の名前をまとめて直せます"
          aria-label={`話者「${p.label}」の名前を直す`}
          onClick={() => act.rename(u)}
        >
          <Mark text={p.label} q={p.q} />
        </button>
        {p.editing ? (
          <div className="tx-editor">
            <textarea
              className="textarea"
              aria-label="発言の本文"
              value={p.draft}
              autoFocus
              onChange={(e) => act.setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") act.cancel();
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) act.save(u);
              }}
            />
            <div className="tx-editor-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={() => act.save(u)} disabled={p.saving}>
                保存
              </button>
              <button type="button" className="btn btn-sm" onClick={() => act.cancel()}>
                やめる
              </button>
              <span className="hint">⌘Enter で保存、Esc でやめる</span>
            </div>
          </div>
        ) : (
          <span className={`tx-text ${speakerTextClass(u.speaker, p.name)}`}>
            <Mark text={u.text} q={p.q} />
            {u.revision > 1 && <span className="edited">（手直し済み）</span>}
            {u.hidden && <span className="tx-hidden-tag">（回り込みのため非表示）</span>}
          </span>
        )}
        {!p.editing && (
          <button type="button" className="tx-edit-btn" onClick={() => act.edit(u)} aria-label={`${at} の発言を直す`}>
            直す
          </button>
        )}
      </div>
    </>
  );
});

function Mark({ text, q }: { text: string; q: string }) {
  const t = q.trim();
  if (!t) return <>{text}</>;
  const low = text.toLowerCase();
  const k = t.toLowerCase();
  const out: React.ReactNode[] = [];
  let i = 0;
  for (let j = low.indexOf(k); j >= 0; j = low.indexOf(k, i)) {
    if (j > i) out.push(text.slice(i, j));
    out.push(<mark key={j} className="hl">{text.slice(j, j + t.length)}</mark>);
    i = j + t.length;
  }
  if (i < text.length) out.push(text.slice(i));
  return <>{out}</>;
}

const SHORTCUTS: [string, string][] = [
  ["Space", "再生・一時停止"],
  ["← / →", "5秒戻る・進む"],
  ["Shift + ← / →", "15秒戻る・進む"],
  ["< / >", "再生を遅く・速く"],
  ["/  または  ⌘F", "字幕の中を探す"],
  ["Enter / Shift + Enter", "（探しているとき）次・前の一致"],
  ["↑ / ↓", "（重ねて開いたとき）前後の会議"],
  ["Esc", "閉じる"],
  ["?", "この一覧"],
];

function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="confirm" aria-labelledby="keys-title" onCancel={(e) => (e.preventDefault(), onClose())} onKeyDown={(e) => e.key === "Escape" && e.stopPropagation()}>
      <h2 id="keys-title">キー操作</h2>
      <dl className="keys">
        {SHORTCUTS.map(([k, v]) => (
          <Fragment key={k}>
            <dt>
              <kbd>{k}</kbd>
            </dt>
            <dd>{v}</dd>
          </Fragment>
        ))}
      </dl>
      <div className="dialog-actions">
        <button type="button" className="btn btn-md" onClick={onClose} autoFocus>
          閉じる
        </button>
      </div>
    </dialog>
  );
}

function MediaCard({ meetingId, media, kind }: { meetingId: string; media: MediaRef; kind: "video" | "audio" }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (media.status === "processing" || media.status === "expired") return;
    let alive = true;
    api.mediaUrl(meetingId, media).then((u) => alive && setSrc(u), () => alive && setSrc(null));
    return () => {
      alive = false;
    };
  }, [meetingId, media]);
  const label = kind === "video" ? "録画" : "音声";
  if (media.status === "processing") return <section className="card player"><p style={{ margin: 0, fontSize: 14 }}>{label}を処理しています。できしだい、ここで見られます。</p></section>;
  if (media.status === "expired") return <section className="card player"><p style={{ margin: 0, fontSize: 14 }}>{label}は保存期限を過ぎたため、見られません。字幕は残っています。</p></section>;
  if (src === undefined) return <section className="card player"><p className="muted" style={{ margin: 0, fontSize: 14 }}>{label}を読み込んでいます…</p></section>;
  if (!src) return <section className="card player"><p className="error-text" style={{ margin: 0, fontSize: 14 }}>{label}を開けませんでした。</p></section>;
  return (
    <section className="card" aria-label={label} style={{ padding: 8, overflow: "hidden" }}>
      {kind === "video" ? (
        <video src={src} controls preload="metadata" style={{ width: "100%", maxHeight: "60vh", borderRadius: 8, background: "#000", display: "block" }} />
      ) : (
        <audio src={src} controls preload="metadata" style={{ width: "100%" }} />
      )}
    </section>
  );
}

function MemoPane({ meetingId, extra, start, highlights, onJump, disabled }: { meetingId: string; extra: MeetingExtra; start: Date; highlights: Highlight[]; onJump: (ms: number) => void; disabled: boolean }) {
  const notes = useMeetingNotes(meetingId, extra.notes ?? "");
  const [editing, setEditing] = useState(false);
  const pane = useRef<HTMLDivElement>(null);
  const toggle = () => {
    setEditing(!editing);
    if (editing) void notes.flush();
    else requestAnimationFrame(() => pane.current?.querySelector<HTMLElement>(".memo-body[contenteditable]")?.focus());
  };
  return (
    <div ref={pane} className={`memo-pane${editing ? " is-editing" : ""}`} onFocus={(e) => { if (e.target.isContentEditable) setEditing(true); }}>
      <div className="sec-head">
        <h2 id="h-memo">メモ</h2>
        <span className="note-private" title="自分用。共有リンクには出ません">
          <Icon name="lock" size={14} />自分用<span className="sr-only">。共有リンクには出ません</span>
        </span>
        <button type="button" className="mm-btn mm-ghost mm-sm" aria-expanded={editing} onClick={toggle}>
          <Icon name={editing ? "check" : "pencil"} />{editing ? "完了" : "編集"}
        </button>
      </div>
      <div hidden={!editing}><MemoAI meetingId={meetingId} live={false} disabled={disabled} /></div>
      <MemoEditor
        status={(editing || notes.state !== "saved") && <NotesState notes={notes} />}
        value={notes.value}
        onChange={(v) => notes.edit(v)}
        onImage={isWeb ? undefined : (img) => void pasteCapture(meetingId, img)}
        placeholder={isWeb ? "決まったこと、次にやることなど、自分用のメモ" : "決まったこと、次にやることなど、自分用のメモ。自分で撮った画面は ⌘V で貼り付けられます。"}
      />
      {highlights.length > 0 && (
        <details className="live-marks-box" open>
          <summary className="muted small">印 {highlights.length}件</summary>
          <ul className="ov-marks">
            {highlights.map((h, i) => (
              <li key={`${h.ms}-${i}`}>
                <button type="button" onClick={() => onJump(h.ms)}>
                  <span className="mono">{clock(start, h.ms)}</span>
                  <span>{h.text ?? "（発言なし）"}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
