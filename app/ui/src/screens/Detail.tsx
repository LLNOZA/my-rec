import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { InlineTitle, type InlineTitleHandle } from "../components/InlineTitle";
import { api, audioSrc, errorMessage, isTauri, isWeb, on } from "../api";
import type { BotSession, ExportFormat, Gap, Highlight, MediaRef, MeetingDetail, MeetingExtra, Utterance, SummaryData } from "../types";
import { botStateLabel, clock, engineLabel, fmtDateTime, hm, hms, isMeet, isNoiseText, joinAccount, joinUrl, speakerChipClass, speakerLabel, speakerTextClass } from "../format";
import { href, navigate, takeJump } from "../router";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { askConfirm } from "../components/askConfirm";
import { toast } from "../components/Toast";
import { Participants } from "../components/Participants";
import { MeetingLinks } from "../components/MeetingLinks";
import { AskClaude } from "../components/AskClaude";
import { MinutesView } from "../components/MinutesView";
import { Dock, type DockPane } from "../components/Dock";
import { DOCK_INITIAL, placePane } from "../components/dockLayout";
import { SendMenu } from "../components/SendMenu";
import { CaptureImage, imageFromTransfer, pasteCapture, useCaptures } from "../components/Capture";
import { SpeakerDialog, canRemember, loadAliases, saveAlias, type SpeakerGroup } from "../components/SpeakerDialog";
import { Pop } from "../components/usePopup";
import { TermButton, useTermFixToasts } from "../components/TermFix";
import { PrepBox } from "../components/Prep";

const RATES = [1, 1.25, 1.5, 2, 0.75];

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
  let box: HTMLElement | null = row.parentElement;
  while (box) {
    const o = getComputedStyle(box).overflowY;
    if ((o === "auto" || o === "scroll") && box.scrollHeight > box.clientHeight + 1) break;
    box = box.parentElement;
  }
  const c = box ?? (document.scrollingElement as HTMLElement);
  const cr = box ? box.getBoundingClientRect() : { top: 0, height: window.innerHeight };
  let inset = 0;
  c.querySelectorAll<HTMLElement>(".player-sticky, .watch-media").forEach((el) => {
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
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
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
      on("meeting_changed", (e) => e.meetingId === mid && reload()),
    ];
    return () => uns.forEach((u) => u());
  }, [mid, reload]);

  const start = new Date(meeting.startedAt);
  // 再生する録音：ボットの録音があればそれ。なければ、文字起こしのときに録った音（音声のある最初の回）。
  // 文字起こしの音は「自分」と「ブラウザ音声」が別のファイルなので、重ねて鳴らす
  const trackRun = bot.audioPath ? undefined : runs.find((r) => r.tracks.some((t) => t.audioPath));
  const mainTrack = trackRun?.tracks.find((t) => t.kind === "browser" && t.audioPath) ?? trackRun?.tracks.find((t) => t.audioPath);
  const sideTrack = trackRun?.tracks.find((t) => t.audioPath && t !== mainTrack);
  const localPath = bot.audioPath ?? mainTrack?.audioPath ?? null;
  // 録画（ある会議）と、ブラウザ版で録った音声は、置き場の期限つき URL で鳴らす
  const extra = initial.extra ?? {};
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

  // ---- 概要（P0）：要約・メモ・印を最上部に ----
  const highlights: Highlight[] = extra.highlights ?? [];
  const [tab, setTab] = useState<"minutes" | "overview" | "transcript" | "ask">(() => (extra.minutes || extra.issueMode ? "minutes" : !videoRef && (extra.summary || extra.summaryData || extra.notes || highlights.length) ? "overview" : "transcript"));
  const jumpTo = (ms: number) => {
    if (hasRecording && ms - offset >= 0) {
      setFollowPaused(false);
      player.seek((ms - offset) / 1000, true);
      return;
    }
    setTab("transcript");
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
    paused: followPaused && hasRecording && tab === "transcript",
    resume: () => {
      setFollowPaused(false);
      if (atId) scrollToRow(atId, true);
    },
  };
  useEffect(() => {
    if (!hasRecording) return;
    const keys = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"]);
    const pause = () => setFollowPaused(true);
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (keys.has(e.key) && !(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON|VIDEO)$/.test(t.tagName)))) pause();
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
  }, [atId, tab]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- キー操作：Space 再生・停止、←→ 5秒、Shift+←→ 15秒、< > 速さ、/ ⌘F 字幕を探す、? 一覧 ----
  const [helpOpen, setHelpOpen] = useState(false);
  const keyState = useRef({ player, hasRecording, tab });
  keyState.current = { player, hasRecording, tab };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (document.querySelector("dialog[open]")) return;
      const { player: p, hasRecording: rec } = keyState.current;
      const mod = e.metaKey || e.ctrlKey;
      if ((e.key === "f" && mod) || (e.key === "/" && !mod)) {
        e.preventDefault();
        setTab("transcript");
        setTimeout(() => searchRef.current?.focus(), 0);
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
  const [dockReset, setDockReset] = useState(0);
  // ---- 会議中と同じ欄の並び（17.10）：メモ・議事メモ（要約）・AI に聞く・字幕。配置は会議中と共通で覚える ----
  const minutesMode = !!(extra.minutes || extra.issueMode);
  const panes: DockPane[] = [
    {
      id: "memo",
      title: "メモ",
      body: (
        <div className="detail-memo">
          <MeetingInfo meetingId={mid} extra={extra} hideMedia={watching || (!!webAudioRef && hasRecording)} onChanged={reload} />
          <MemoPane meetingId={mid} extra={extra} start={start} highlights={highlights} onJump={jumpTo} />
        </div>
      ),
    },
    {
      id: "issues",
      title: minutesMode ? "議事メモ" : "要約",
      actions: <SendMenu meetingId={mid} title={meeting.title} startedAt={meeting.startedAt} extra={extra} />,
      body: (
        <div className="detail-pane-scroll">
          {minutesMode ? (
            <MinutesView meetingId={mid} initial={extra.minutes ?? null} start={start} onJump={jumpTo} expecting={!!extra.issueMode && !!meeting.endedAt && Date.now() - new Date(meeting.endedAt).getTime() < 180_000} />
          ) : (
            <SummaryPane meetingId={mid} extra={extra} utts={sorted} start={start} onJump={jumpTo} />
          )}
        </div>
      ),
    },
    {
      id: "ask",
      title: "AI に聞く",
      body: (
        <div className="live-ask">
          <AskClaude meetingId={mid} initial={extra.qa ?? []} live={meeting.status === "active"} start={start} onJump={jumpTo} />
        </div>
      ),
    },
    {
      id: "caps",
      title: `字幕 ${sorted.filter((u) => !u.hidden).length}件`,
      body: (
      <div className="detail-caps">
      {hasRecording && !watching ? (
        <section className="card player player-sticky" aria-label="録音の再生">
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
            <div className="seek">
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
              <div className="seek-times">
                <span>{hms(player.current)}</span>
                <span>{hms(player.duration)}</span>
              </div>
            </div>
            <button
              type="button"
              className="rate"
              aria-label={`再生速度 ${player.rate}倍`}
              onClick={() => player.setRate(RATES[(RATES.indexOf(player.rate) + 1) % RATES.length])}
            >
              {player.rate.toFixed(player.rate === 1.25 ? 2 : 1)}×
            </button>
          </div>
          <p className="small muted" style={{ margin: 0 }}>
            {!localPath
              ? "ブラウザ版で録った音声です。"
              : trackRun
              ? `文字起こしのときに録った音声です${sideTrack ? "（自分とブラウザ音声を重ねて再生）" : mainTrack?.kind === "mic" ? "（自分のマイクだけ）" : "（ブラウザ音声だけ）"}。${moreRuns > 0 ? `文字起こしを ${moreRuns + 1} 回に分けた会議のため、再生できるのは最初の回です。` : ""}`
              : `録音は ${bot.recordingStartedAt ? hm(bot.recordingStartedAt) : "—"} から（ボットが録音を始めた時点）。`}
            字幕の時刻を押すと、その位置から再生します。
          </p>
        </section>
      ) : bot.state === "ingesting" || bot.state === "recording" ? (
        <section className="card player" aria-label="録音">
          <p style={{ margin: 0, fontSize: 14 }}>録音を取り込んでいます。できしだい、ここで再生できます。</p>
        </section>
      ) : null}

        {watching && (
          <div className="watch-media">
            <video ref={setVideoEl} src={remoteUrl!} controls playsInline preload="metadata" aria-label="録画" />
          </div>
        )}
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
      ),
    },
  ];

  const visibleCount = sorted.filter((u) => !u.hidden).length;

  return (
    <div className="detail-dock">
      <div className="detail-head">
        <div className="left">
          <a className="detail-back" href={href({ name: "home" })} style={{ fontSize: 14, textDecoration: "none", alignSelf: "flex-start" }}>
            ← 会議一覧
          </a>
          <h1 className="h1" style={{ margin: 0 }}>
            <InlineTitle ref={titleRef} className="h1" value={meeting.title} onSave={doRename} />
          </h1>
          <div className="detail-meta">
            <span className="mono muted" style={{ fontSize: 13 }}>
              {fmtDateTime(meeting.startedAt)}
              {meeting.endedAt ? `–${hm(meeting.endedAt)}` : ""}
              {durMin != null ? ` ・ ${durMin}分` : ""}
            </span>
            {meeting.status === "interrupted" && <span className="badge badge-err">途中で終了</span>}
            {extra.titleSource === "ai" && (
              <span className="badge badge-meta" title="字幕と参加者から AI（Claude）が付けた名前です。名前を押すと直せます">
                AI が付けた名前
              </span>
            )}
            {visibleCount > 0 && (
              <span className="badge badge-meta">
                字幕 {visibleCount}件{engines ? `・${engines}` : ""}
              </span>
            )}
            {hasRecording && <span className="badge badge-meta">録音 {recMin}分</span>}
          </div>
        </div>
        <div className="detail-actions">
          {meeting.meetingUrl && meeting.status === "active" && <JoinMeeting url={meeting.meetingUrl} calendarId={extra.calendarEvent?.calendarId ?? null} />}
          <button type="button" className="btn btn-md" onClick={() => copyText("txt")} disabled={visibleCount === 0}>
            テキストをコピー
          </button>
          <div ref={exportRef} style={{ position: "relative" }}>
            <button
              type="button"
              className="btn btn-md"
              aria-haspopup="true"
              aria-expanded={exportOpen}
              onClick={() => {
                setExportOpen((o) => !o);
                setMoreOpen(false);
              }}
              disabled={visibleCount === 0}
            >
              書き出す
            </button>
            {exportOpen && (
              <Pop className="menu" role="group" aria-label="書き出す形式" style={{ minWidth: 300 }}>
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
          <div ref={moreRef} style={{ position: "relative" }}>
            <button
              type="button"
              className="btn btn-md btn-icon"
              aria-label="その他の操作"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => {
                setMoreOpen((o) => !o);
                setExportOpen(false);
              }}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                <circle cx="3" cy="8" r="1.4" fill="currentColor" />
                <circle cx="8" cy="8" r="1.4" fill="currentColor" />
                <circle cx="13" cy="8" r="1.4" fill="currentColor" />
              </svg>
            </button>
            {moreOpen && (
              <Pop className="menu" role="menu">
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
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  onClick={() => {
                    setMoreOpen(false);
                    setDockReset((n) => n + 1);
                  }}
                >
                  配置を戻す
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
                    ボットの録音から字幕を作り直す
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
      </div>

      {isWeb && (meeting.status === "active" || (bot.state !== "none" && bot.state !== "done")) && (
        <WebBotCard meetingId={mid} meetingUrl={meeting.meetingUrl} active={meeting.status === "active"} bot={bot} reload={reload} />
      )}
      <div className="live-body">
        <Dock storageKey="myrec.live.dock" initial={DOCK_INITIAL} panes={panes} order={["memo", "issues", "ask", "caps"]} place={placePane} resetKey={dockReset} />
      </div>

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

/** 9章：主催者・参加者・AI 要約・録画（CRM などが足した情報） */
function MeetingInfo({ meetingId, extra, hideMedia = false, onChanged }: { meetingId: string; extra: MeetingExtra; hideMedia?: boolean; onChanged: () => void }) {
  const link = extra.calendarEvent;
  const fields = (
    <>
      <Participants meetingId={meetingId} extra={extra} onSaved={onChanged} />
      <MeetingLinks key={meetingId} meetingId={meetingId} refreshKey={JSON.stringify([extra.participants ?? [], extra.organizer ?? null, link])} />
    </>
  );
  return (
    <>
      {link?.start && !link.detached && Number.isFinite(Date.parse(link.start)) ? (
        <>
          <section className="cal-section cal-external">
            <strong>{link.calendarId?.startsWith("g:") ? "Google カレンダー" : "カレンダー"}</strong>
            <span>{link.title || "（題名なし）"}</span>
            <span className="small muted">{fmtDateTime(link.start)}{link.end && Number.isFinite(Date.parse(link.end)) && "〜" + hm(link.end)}（紐づけ時）</span>
          </section>
          <section className="cal-section cal-private">
            <strong>myrec 専用</strong>
            <span className="small muted">この記録の変更はカレンダーの招待には反映されません。</span>
            {fields}
          </section>
        </>
      ) : fields}
      {!hideMedia && extra.video && <MediaCard meetingId={meetingId} media={extra.video} kind="video" />}
      {!hideMedia && !extra.video && extra.audio && <MediaCard meetingId={meetingId} media={extra.audio} kind="audio" />}
    </>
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

/** 概要タブ：要約（あれば）・数字・メモ・印 */
function SummaryPane({ meetingId, extra, utts, start, onJump }: { meetingId: string; extra: MeetingExtra; utts: Utterance[]; start: Date; onJump: (ms: number) => void }) {
  const { visibleCount, me, them } = useMemo(() => {
    let visibleCount = 0;
    let me = 0;
    let them = 0;
    for (const u of utts) {
      if (u.hidden) continue;
      visibleCount++;
      const dur = u.endMs - u.startMs;
      if (u.speaker === "me") me += dur;
      else if (u.speaker === "browser") them += dur;
    }
    return { visibleCount, me, them };
  }, [utts]);
  const total = me + them;
  // ---- 要約（15章）----
  const [sum, setSum] = useState<SummaryData | null>(extra.summaryData ?? null);
  const [making, setMaking] = useState(false);
  useEffect(() => setSum(extra.summaryData ?? null), [extra.summaryData?.generatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  const makeSummary = async () => {
    setMaking(true);
    try {
      setSum(await api.summarizeMeeting(meetingId));
      toast("要約を作りました");
    } catch (e) {
      toast(`要約を作れませんでした：${errorMessage(e)}`);
    } finally {
      setMaking(false);
    }
  };
  return (
    <div className="overview">
      <section className="card ov-card" aria-labelledby="ov-sum">
        <div className="ov-row">
          <h2 id="ov-sum" className="ov-h">要約</h2>
          {visibleCount > 0 && (
            <button type="button" className="btn btn-sm" onClick={makeSummary} disabled={making}>
              {making ? "作っています…" : sum || extra.summary ? "作り直す" : "要約を作る"}
            </button>
          )}
        </div>
        {sum ? (
          <div className="ov-sum">
            <p className="ov-summary">{sum.overview}</p>
            {(
              [
                ["決まったこと", sum.decisions],
                ["課題", sum.issues],
                ["次にやること", sum.todos],
              ] as const
            ).map(([label, items]) =>
              items.length === 0 ? null : (
                <div key={label}>
                  <h3 className="ov-sub">{label}</h3>
                  <ul className="ov-marks">
                    {items.map((it, i) => {
                      const todo = it as SummaryData["todos"][number];
                      const who = [todo.owner, todo.due].filter(Boolean).join("・");
                      const body = (
                        <>
                          <span className="mono">{it.ms === null ? "—" : clock(start, it.ms)}</span>
                          <span>
                            {it.text}
                            {who ? <span className="muted">（{who}）</span> : null}
                            {it.tentative ? <span className="badge badge-meta ov-tentative">要確認</span> : null}
                          </span>
                        </>
                      );
                      return (
                        <li key={i}>
                          {it.ms === null ? (
                            <div className="ov-item">{body}</div>
                          ) : (
                            <button type="button" onClick={() => onJump(it.ms!)} title="この場面へ移る">
                              {body}
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ),
            )}
            <p className="muted small" style={{ margin: 0 }}>
              {hm(sum.generatedAt)} に作成。時刻を押すと、根拠の場面へ移ります。{sum.truncated ? "字幕が長いため、後ろの一部は読まずに作りました。" : ""}
            </p>
          </div>
        ) : extra.summary ? (
          <p className="ov-summary">{extra.summary}</p>
        ) : (
          <p className="muted small" style={{ margin: 0 }}>
            {visibleCount > 0
              ? "要約はまだありません。「要約を作る」を押すと、字幕・メモ・印を Claude（Anthropic）に送って、決まったこと・課題・次にやることをまとめます。"
              : "字幕がないため、要約は作れません。"}
          </p>
        )}
        {total > 0 && (
          <div className="ov-stats" aria-label="発言の割合">
            <span>発言 {visibleCount}件</span>
            <span className="ov-bar" role="img" aria-label={`自分 ${Math.round((me / total) * 100)}%・相手 ${Math.round((them / total) * 100)}%`}>
              <i style={{ width: `${(me / total) * 100}%` }} />
            </span>
            <span className="muted small">
              自分 {Math.round((me / total) * 100)}%・相手 {Math.round((them / total) * 100)}%
            </span>
          </div>
        )}
      </section>
    </div>
  );
}

function MemoPane({ meetingId, extra, start, highlights, onJump }: { meetingId: string; extra: MeetingExtra; start: Date; highlights: Highlight[]; onJump: (ms: number) => void }) {
  const [notes, setNotes] = useState(extra.notes ?? "");
  const [state, setState] = useState<"saved" | "saving" | "dirty">("saved");
  // 17.11：ほかの端末で書いたメモ。いま自分が打っていなければ取り込む
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(
    () =>
      on("extra_changed", (e) => {
        if (e.meetingId === meetingId && e.key === "notes" && e._remote && stateRef.current === "saved") setNotes(typeof e.value === "string" ? e.value : "");
      }),
    [meetingId],
  );
  const timer = useRef<number | null>(null);
  const onNotes = (v: string) => {
    setNotes(v);
    setState("dirty");
    if (timer.current) clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setState("saving");
      api.setMeetingExtra(meetingId, "notes", v).then(
        () => setState("saved"),
        (e) => (setState("dirty"), toast(`メモを保存できませんでした：${errorMessage(e)}`)),
      );
    }, 800);
  };
  return (
    <div className="memo-pane">
      <PrepBox meetingId={meetingId} initial={extra.prep} defaultOpen={false} />
      <div className="ov-row">
        <span className="muted small">{state === "saved" ? (notes ? "保存済み" : "") : state === "saving" ? "保存しています…" : "入力中"}</span>
      </div>
      <textarea
        className="input live-notes-text"
        value={notes}
        onChange={(e) => onNotes(e.target.value)}
        onDragOver={(e) => !isWeb && e.dataTransfer.types.includes("Files") && e.preventDefault()}
        onDrop={(e) => {
          const img = isWeb ? null : imageFromTransfer(e.dataTransfer);
          if (!img) return;
          e.preventDefault();
          void pasteCapture(meetingId, img);
        }}
        placeholder={isWeb ? "決まったこと、次にやることなど、自分用のメモ" : "決まったこと、次にやることなど、自分用のメモ。自分で撮った画面は ⌘V で貼り付けられます。"}
        aria-label="メモ"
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
