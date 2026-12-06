// 17.50 カンペモード・ブレストモード：会議中に、事前の資料と直近の字幕から、AI が短いコメントを出し続ける欄。
// いつ頼むかはこの欄が決める：新しい字幕が来て、話が 4 秒とぎれたら頼む（前回から 30 秒はあける。横目で読める量にするため）。読んでいる間に来た字幕は、終わってから続けて頼む。
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, on } from "../api";
import { clock } from "../format";
import type { AssistComment, AssistDoc, AssistKind, AssistMode } from "../types";
import { toast } from "./Toast";

export const ASSIST_MODE: Record<AssistMode, { label: string; title: string; hint: string }> = {
  cue: { label: "カンペ", title: "カンペモード", hint: "お客さまとの打ち合わせ・サポート向け。答え方・確認すること・注意を、あなたにだけ出します。" },
  brainstorm: { label: "ブレスト", title: "ブレストモード", hint: "社内の話し合い向け。アイデア・まだ出ていない視点・深める問い・整理を出します。" },
};

const KIND: Record<AssistKind, string> = {
  answer: "答え方",
  check: "確認",
  caution: "注意",
  propose: "提案",
  idea: "アイデア",
  angle: "視点",
  question: "問い",
  organize: "整理",
};

/** 話がとぎれてから頼むまで */
const PAUSE_MS = 4000;
/** 前回頼んでから、次に頼めるまで */
const GAP_MS = 30_000;

export function AssistPanel({ meetingId, mode, setMode, initial, count, lastId, active, remote, start }: {
  meetingId: string;
  mode: AssistMode;
  setMode: (m: AssistMode | null) => void;
  initial: AssistDoc | null;
  /** 見えている字幕の数・最後の字幕（変わったら頼む） */
  count: number;
  lastId: string | null;
  /** 文字起こし中か（止まっている間は頼まない） */
  active: boolean;
  /** ほかの端末で記録中（頼むのはその端末） */
  remote: boolean;
  start: Date | string;
}) {
  const [comments, setComments] = useState<AssistComment[]>(initial?.comments ?? []);
  const [phase, setPhase] = useState<"idle" | "thinking" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const busy = useRef(false);
  const lastRun = useRef(0);
  const sentId = useRef<string | null>(lastId);
  const timer = useRef<number | null>(null);
  const latest = useRef(lastId);
  latest.current = lastId;
  const modeRef = useRef(mode);
  modeRef.current = mode;

  useEffect(() => {
    const uns = [
      on("assist_changed", (e) => {
        if (e.meetingId !== meetingId) return;
        setComments((prev) => {
          const was = new Set(prev.map((c) => c.id));
          const added = e.assist.comments.filter((c) => !was.has(c.id)).map((c) => c.id);
          if (added.length) {
            setFresh(new Set(added));
            window.setTimeout(() => setFresh(new Set()), 8000);
          }
          return e.assist.comments;
        });
      }),
      on("assist_state", (e) => {
        if (e.meetingId !== meetingId) return;
        setPhase(e.state);
        setError(e.state === "error" ? (e.message ?? "コメントを出せませんでした") : null);
      }),
    ];
    return () => uns.forEach((u) => u());
  }, [meetingId]);

  const ask = async (manual: boolean) => {
    if (busy.current) return;
    busy.current = true;
    lastRun.current = Date.now();
    sentId.current = latest.current;
    try {
      const r = await api.runAssist(meetingId, modeRef.current);
      if (manual && r.length === 0) toast("いま出すコメントはありませんでした");
    } catch (e) {
      if (manual) toast(`コメントを出せませんでした：${errorMessage(e)}`);
    } finally {
      busy.current = false;
      // 読んでいる間に新しい字幕が来ていたら、続けて頼む
      if (latest.current !== sentId.current) schedule();
    }
  };

  const schedule = () => {
    if (timer.current) clearTimeout(timer.current);
    const wait = Math.max(PAUSE_MS, lastRun.current + GAP_MS - Date.now());
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void ask(false);
    }, wait);
  };

  // 新しい字幕が来たら、話の切れ目を待って頼む
  useEffect(() => {
    if (!active || remote || !lastId || lastId === sentId.current) return;
    schedule();
    return () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastId, active, remote, mode]);

  // モードにしたとき・変えたとき、すぐ一度頼む（同じ字幕でも、別のモードの目で見る）
  useEffect(() => {
    if (remote || count === 0) return;
    if (busy.current) sentId.current = null; // 読み終えたら続けて頼む
    else void ask(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);
  const switchTo = (m: AssistMode | null) => setMode(m);

  // 横目で読めるように：いちばん新しい 1 件を大きく、その前の 2 件を小さく、残りはたたむ
  const shown = comments.slice(-60).reverse();
  const [now, recent, older] = [shown[0], shown.slice(1, 3), shown.slice(3)];
  const info = ASSIST_MODE[mode];
  return (
    <div className="assist">
      <div className="assist-head">
        <div className="seg" role="radiogroup" aria-label="AI のモード">
          {(Object.keys(ASSIST_MODE) as AssistMode[]).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={mode === m} className={`seg-btn${mode === m ? " on" : ""}`} onClick={() => mode !== m && switchTo(m)}>
              {ASSIST_MODE[m].label}
            </button>
          ))}
        </div>
        <span style={{ flex: 1 }} />
        <span className="muted small" role="status">
          {phase === "thinking" ? "考えています…" : remote ? "記録中の端末が出します" : !active ? "文字起こしの停止中" : ""}
        </span>
        <button type="button" className="btn btn-sm" onClick={() => void ask(true)} disabled={phase === "thinking" || count === 0} title="今の字幕で、すぐコメントを出す">
          今すぐ
        </button>
        <button type="button" className="btn btn-sm" onClick={() => switchTo(null)} title="このモードをやめる（出たコメントは残ります）">
          やめる
        </button>
      </div>
      {phase === "error" && error && (
        <div className="issues-error" role="alert">
          <b>コメントを出せませんでした</b>
          <span>{error}。次の字幕でもう一度試します。</span>
        </div>
      )}
      <div className="assist-list" aria-live="polite">
        {shown.length === 0 && (
          <div className="issues-empty">
            <b>{phase === "thinking" ? "字幕を読んでいます…" : `${info.title}です`}</b>
            <span>{info.hint}</span>
            <span>事前の資料（前提と議題・資料）を入れておくと、その中身をもとに出します。大事なことがあるときだけ、ここに出します（多くても 30 秒に 1 件）。</span>
          </div>
        )}
        {now && <Comment c={now} start={start} big fresh={fresh.has(now.id)} />}
        {recent.map((c) => <Comment key={c.id} c={c} start={start} fresh={fresh.has(c.id)} />)}
        {older.length > 0 && (
          <details className="assist-older">
            <summary className="muted small">これまでの {older.length} 件</summary>
            {older.map((c) => <Comment key={c.id} c={c} start={start} />)}
          </details>
        )}
      </div>
    </div>
  );
}

function Comment({ c, start, big, fresh }: { c: AssistComment; start: Date | string; big?: boolean; fresh?: boolean }) {
  return (
    <article className={`assist-item${big ? " assist-now" : " assist-past"}${fresh ? " assist-fresh" : ""}`}>
      <div className="assist-item-head">
        <span className={`assist-kind k-${c.kind}`}>{KIND[c.kind] ?? c.kind}</span>
        <span style={{ flex: 1 }} />
        <span className="issue-at mono">{clock(start, c.ms).slice(0, 5)}</span>
      </div>
      <p className="assist-text">{c.text}</p>
      {big && c.detail && <p className="assist-detail muted small">{c.detail}</p>}
    </article>
  );
}

