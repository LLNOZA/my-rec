import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { MeetingDetail, TranscriptionRun } from "../types";
import { href } from "../router";
import { Live } from "./Live";
import { Detail } from "./Detail";

/** 会議が進行中なら「会議中」、終わっていれば「会議の詳細」を出す */
export function MeetingScreen({ id, onLiveChange }: {
  id: string;
  onLiveChange?: (id: string, live: boolean) => void;
}) {
  const [detail, setDetail] = useState<MeetingDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  // ブラウザ版：このタブで文字起こし中の会議
  const [liveHere, setLiveHere] = useState<string | null>(null);

  const [reload, setReload] = useState(0);
  const load = useCallback(() => setReload((n) => n + 1), []);

  useEffect(() => {
    let alive = true;
    let sequence = 0;
    let loaded = false;
    let timer: ReturnType<typeof setTimeout>;
    // 読み直し（参加者の保存・要約など）では、いまの画面を出したまま中身だけ入れ替える。
    // 空にすると画面ごと作り直しになり、再生・スクロール・書きかけが失われる
    setDetail((d) => (d?.meeting.id === id ? d : null));
    setError(null);
    let notifiedRun: TranscriptionRun | null = null;
    let remaining = 0;
    let deadline = 0;
    const refresh = async () => {
      clearTimeout(timer);
      const request = ++sequence;
      try {
        const [local, d] = await Promise.all([api.webLiveMeeting(), api.getMeeting(id)]);
        if (!alive || request !== sequence) return;
        loaded = true;
        setLiveHere(local);
        const protectedRun = notifiedRun;
        notifiedRun = null;
        if (protectedRun && d.runs[d.runs.length - 1]?.id === protectedRun.id) {
          d.runs = [...d.runs.slice(0, -1), protectedRun];
        }
        setDetail(d);
        setError(null);
        // Poll only during startup or once after a notification override.
        if (d.meeting.status !== "active" || (!protectedRun && d.runs[d.runs.length - 1]?.state !== "starting")) remaining = 0;
      } catch (e) {
        if (alive && request === sequence && !loaded) setError(errorMessage(e));
      }
    };
    const schedule = async () => {
      if (!alive || Date.now() > deadline) return;
      const request = sequence + 1;
      await refresh();
      if (request !== sequence) return;
      if (alive && remaining > 0 && Date.now() < deadline) {
        remaining--;
        timer = setTimeout(schedule, 2000);
      }
    };
    const reconcile = () => {
      clearTimeout(timer);
      remaining = 4;
      deadline = Date.now() + 8000;
      void schedule();
    };
    const uns = [
      on("run_state", (e) => {
        if (e.meetingId !== id) return;
        notifiedRun = e.run;
        reconcile();
      }),
      on("meeting_changed", (e) => { if (e.meetingId === id) reconcile(); }),
      // 予定の議題・前提が、画面を開いたあとで会議に入った
      on("extra_changed", (e) => { if (e.meetingId === id && e.key === "prep" && e.fromEvent) reconcile(); }),
    ];
    reconcile();
    return () => { alive = false; clearTimeout(timer); uns.forEach((un) => un()); };
  }, [id, reload]);

  // 履歴の状態は同期が遅れることがあるため、取得した会議本体で表示を確定する。
  const status = detail?.meeting.status;
  useLayoutEffect(() => {
    if (status) onLiveChange?.(id, status === "active");
  }, [id, status, onLiveChange]);

  // ほかの端末で記録中の会議：通信が切れた・途中から開いたなどで届かなかった字幕を、開いているあいだ取り直す
  const watching = status === "active" && liveHere !== id;
  useEffect(() => {
    if (!watching) return;
    const refresh = () => {
      if (document.visibilityState === "visible") void api.refreshLive(id).catch(() => {});
    };
    refresh();
    const t = window.setInterval(refresh, 15_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [id, watching]);

  // 読み直しに失敗しても、出ている画面は消さない
  if (error && !detail) {
    return (
      <div className="main-scroll">
        <div className="page">
          <a href={href({ name: "home" })} style={{ fontSize: 14, textDecoration: "none" }}>
            ← 会議一覧
          </a>
          <p className="error-text" role="alert">
            会議を開けませんでした：{error}
          </p>
        </div>
      </div>
    );
  }
  if (!detail) {
    return (
      <div className="main-scroll">
        <p className="empty">読み込んでいます…</p>
      </div>
    );
  }
  // ほかの端末で文字起こし中の会議（17.11）：会議中の画面を、録音の操作なしで開く。字幕・メモ・論点はすぐ届く
  const latestRun = detail.runs[detail.runs.length - 1];
  const busyElsewhere = liveHere !== id && !!latestRun && ["starting", "running", "degraded", "reconnecting", "stopping"].includes(latestRun.state);
  if (detail.meeting.status === "active") {
    return <Live key={id} initial={detail} onEnded={load} remote={busyElsewhere} />;
  }
  // 会議のあとも、会議中と同じ欄の並び（画面いっぱい・欄ごとにスクロール）
  return (
    <div className="main-fill">
      <Detail key={detail.meeting.id} initial={detail} reload={load} />
    </div>
  );
}
