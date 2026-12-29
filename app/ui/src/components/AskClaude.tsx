import { Fragment, useEffect, useRef, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { QaItem } from "../types";
import { toast } from "./Toast";

const SUGGEST_LIVE = ["ここまでの要点は？", "決まったことは？", "相手の要望は？", "聞き逃した直近の話は？"];
const SUGGEST_DONE = ["要点を3行で", "決まったことは？", "次にやることと担当は？", "相手の要望や懸念は？"];

/**
 * 会議について Claude に質問する（17.6）。会議中の右の欄と、会議の詳細のタブで使う。
 * 質問と答えは会議の qa に残り、同期でほかの端末にも届く。
 * onJump があれば、答えの中の [13:28] を押すとその時刻の字幕へ移る。
 */
export function AskClaude({ meetingId, initial, live, start, onJump, onMemo }: { meetingId: string; initial: QaItem[]; live: boolean; start: Date; onJump?: (ms: number) => void; onMemo?: (text: string) => void }) {
  const [items, setItems] = useState<QaItem[]>(initial);
  const [q, setQ] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);

  useEffect(() => setItems(initial), [meetingId]); // eslint-disable-line react-hooks/exhaustive-deps
  // ほかの端末で聞いた質問も出す
  useEffect(
    () =>
      on("meeting_changed", (e) => {
        if (e.meetingId !== meetingId) return;
        api.getMeeting(meetingId).then((d) => d.extra?.qa && setItems(d.extra.qa), () => {});
      }),
    [meetingId],
  );
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length, asking]);

  const ask = async (text: string) => {
    const question = text.trim();
    if (!question || asking) return;
    setAsking(question);
    setQ("");
    try {
      const item = await api.askMeeting(meetingId, question);
      setItems((l) => (l.some((x) => x.id === item.id) ? l : [...l, item]));
    } catch (e) {
      setQ(question);
      toast(`Claude に質問できませんでした：${errorMessage(e)}`);
    } finally {
      setAsking(null);
    }
  };

  return (
    <div className={`ask${live ? " ask-live" : ""}`}>
      <div className="ask-list" ref={listRef} aria-live="polite">
        {items.length === 0 && !asking && (
          <div className="ask-empty">
            <p className="muted small" style={{ margin: 0 }}>
              {live ? "ここまでの字幕とメモをもとに、Claude が答えます。会議中に聞き逃したことの確認にも使えます。" : "字幕・メモ・要約をもとに、Claude が答えます。"}
            </p>
            <div className="ask-suggest" role="group" aria-label="質問の例">
              {(live ? SUGGEST_LIVE : SUGGEST_DONE).map((s) => (
                <button key={s} type="button" className="btn btn-sm" onClick={() => void ask(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {items.map((it) => (
          <div className="ask-item" key={it.id}>
            <p className="ask-q">{it.q}</p>
            <div className="ask-a">
              <Answer text={it.a} start={start} onJump={onJump} />
            </div>
            {onMemo && (
              <button type="button" className="ask-memo" onClick={() => onMemo(it.a)} title="この答えを、会議のメモの末尾に足します">
                ＋ メモに入れる
              </button>
            )}
          </div>
        ))}
        {asking && (
          <div className="ask-item">
            <p className="ask-q">{asking}</p>
            <p className="ask-a muted" role="status">
              考えています…
            </p>
          </div>
        )}
      </div>
      <form
        className="ask-form"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(q);
        }}
      >
        <textarea
          className="input ask-input"
          value={q}
          rows={2}
          maxLength={2000}
          onChange={(e) => setQ(e.target.value)}
          onCompositionStart={() => (composing.current = true)}
          onCompositionEnd={() => (composing.current = false)}
          onKeyDown={(e) => {
            // Enter で送る（Shift+Enter で改行。変換中の Enter は送らない）
            if (e.key === "Enter" && !e.shiftKey && !composing.current && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void ask(q);
            }
          }}
          placeholder="Claude に質問（Enter で送る）"
          aria-label="Claude への質問"
        />
        <button type="submit" className="btn btn-sm btn-primary" disabled={!q.trim() || !!asking}>
          {asking ? "考えています…" : "聞く"}
        </button>
      </form>
    </div>
  );
}

/** 答えの文。[13:28] や [13:28:05] は、onJump があればその時刻へ移るボタンにする */
function Answer({ text, start, onJump }: { text: string; start: Date; onJump?: (ms: number) => void }) {
  const parts = text.split(/(\[\d{1,2}:\d{2}(?::\d{2})?\])/g);
  return (
    <>
      {parts.map((p, i) => {
        const m = /^\[(\d{1,2}):(\d{2})(?::(\d{2}))?\]$/.exec(p);
        if (!m || !onJump) return <Fragment key={i}>{p}</Fragment>;
        const t = new Date(start);
        t.setHours(Number(m[1]), Number(m[2]), Number(m[3] ?? 0), 0);
        let ms = t.getTime() - start.getTime();
        if (ms < -12 * 3600_000) ms += 24 * 3600_000;
        return (
          <button key={i} type="button" className="ask-time" onClick={() => onJump(Math.max(0, ms))} title="この時刻の字幕へ">
            {p}
          </button>
        );
      })}
    </>
  );
}
