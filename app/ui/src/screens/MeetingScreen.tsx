import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import type { MeetingDetail } from "../types";
import { href } from "../router";
import { Live } from "./Live";
import { Detail } from "./Detail";

/** 会議が進行中なら「会議中」、終わっていれば「会議の詳細」を出す */
export function MeetingScreen({ id }: { id: string }) {
  const [detail, setDetail] = useState<MeetingDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  // ブラウザ版：このタブで文字起こし中の会議
  const [liveHere, setLiveHere] = useState<string | null>(null);

  const load = useCallback(() => {
    api.webLiveMeeting().then(setLiveHere, () => {});
    api.getMeeting(id).then(
      (d) => {
        setDetail(d);
        setError(null);
      },
      (e) => setError(errorMessage(e)),
    );
  }, [id]);

  useEffect(load, [load]);

  if (error) {
    return (
      <main className="main-scroll">
        <div className="page">
          <a href={href({ name: "home" })} style={{ fontSize: 14, textDecoration: "none" }}>
            ← 会議一覧
          </a>
          <p className="error-text" role="alert">
            会議を開けませんでした：{error}
          </p>
        </div>
      </main>
    );
  }
  if (!detail) {
    return (
      <main className="main-scroll">
        <p className="empty">読み込んでいます…</p>
      </main>
    );
  }
  // ほかの端末で文字起こし中の会議（17.11）：会議中の画面を、録音の操作なしで開く。字幕・メモ・論点はすぐ届く
  const busyElsewhere = liveHere !== id && detail.runs.some((r) => ["starting", "running", "degraded", "reconnecting", "stopping"].includes(r.state));
  if (detail.meeting.status === "active") {
    return <Live initial={detail} onEnded={load} remote={busyElsewhere} />;
  }
  // 会議のあとも、会議中と同じ欄の並び（画面いっぱい・欄ごとにスクロール）
  return (
    <main className="main-fill">
      <Detail key={detail.meeting.id} initial={detail} reload={load} />
    </main>
  );
}
