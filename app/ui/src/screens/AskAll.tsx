// すべての会議について Claude に質問する（17.12）。クラウドに同期した会議から、関係する会議を選んで読み、根拠の会議・時刻を添えて答える。
// やりとりはこの端末に残す（続けて聞くと、前のやりとりを踏まえて答える）。
import { Fragment, useEffect, useRef, useState } from "react";
import { api, errorMessage, isWeb } from "../api";
import type { AskAllSource } from "../types";
import { fmtShort } from "../format";
import { openMeetingAt } from "../router";
import { toast } from "../components/Toast";

interface Item {
  id: string;
  q: string;
  a: string;
  at: string;
  sources: AskAllSource[];
  meetings: number;
}

const KEY = "myrec.askAll";
const KEEP = 40;
const SUGGEST = ["先週の会議で決まったことは？", "まだ終わっていない ToDo と担当は？", "最近いちばん多く話した相手と話題は？", "見積もりや金額の話が出た会議は？"];

function load(): Item[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function save(items: Item[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(items.slice(-KEEP)));
  } catch {
    /* 覚えられなくても続ける */
  }
}

export function AskAllScreen() {
  const [items, setItems] = useState<Item[]>(load);
  // 「新しい話題」から後のやりとりだけを、続きの質問の文脈として送る
  const [from, setFrom] = useState(() => {
    try {
      return Number(localStorage.getItem(`${KEY}.from`) ?? "0") || 0;
    } catch {
      return 0;
    }
  });
  const [q, setQ] = useState("");
  const [asking, setAsking] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);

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
      const history = items.slice(Math.max(from, items.length - 6)).map((x) => ({ q: x.q, a: x.a }));
      const r = await api.askAll(question, history);
      const item: Item = { id: `aa-${Date.now().toString(36)}`, q: question, a: r.answer.trim(), at: new Date().toISOString(), sources: r.sources ?? [], meetings: r.meetings ?? 0 };
      setItems((l) => {
        const next = [...l, item];
        save(next);
        return next;
      });
    } catch (e) {
      setQ(question);
      toast(`Claude に質問できませんでした：${errorMessage(e)}`);
    } finally {
      setAsking(null);
    }
  };
  const newTopic = () => {
    setFrom(items.length);
    try {
      localStorage.setItem(`${KEY}.from`, String(items.length));
    } catch {
      /* なくてもよい */
    }
    toast("新しい話題として聞きます（前のやりとりは踏まえません）");
  };
  const clear = () => {
    setItems([]);
    setFrom(0);
    save([]);
    try {
      localStorage.removeItem(`${KEY}.from`);
    } catch {
      /* なくてもよい */
    }
  };

  return (
    <div className="askall">
      <header className="askall-head">
        <div>
          <h1 className="h1">AI に聞く</h1>
          <p className="muted small" style={{ margin: "4px 0 0" }}>
            すべての会議の字幕・議事メモ・要約・メモから、Claude が関係する会議を探して答えます。{isWeb ? "" : "クラウドに同期した会議が対象です。"}
          </p>
        </div>
        {items.length > 0 && (
          <div className="askall-tools">
            {from < items.length && (
              <button type="button" className="btn btn-sm" onClick={newTopic} title="前のやりとりを踏まえずに聞く">
                新しい話題
              </button>
            )}
            <button type="button" className="btn btn-sm" onClick={clear}>
              やりとりを消す
            </button>
          </div>
        )}
      </header>
      <div className="askall-list" ref={listRef} aria-live="polite">
        {items.length === 0 && !asking && (
          <div className="askall-empty">
            <p className="muted" style={{ margin: 0 }}>
              たとえば「ABC商事と前回決まったことは？」「先月の会議で出た宿題を担当ごとに」のように聞けます。答えの <span className="askall-ref-sample">#1 13:28</span> を押すと、その会議のその場面が開きます。
            </p>
            <div className="ask-suggest" role="group" aria-label="質問の例">
              {SUGGEST.map((s) => (
                <button key={s} type="button" className="btn btn-sm" onClick={() => void ask(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}
        {items.map((it, i) => (
          <Fragment key={it.id}>
            {i === from && from > 0 && <div className="askall-divider">新しい話題</div>}
            <div className="ask-item askall-item">
              <p className="ask-q">{it.q}</p>
              <div className="ask-a">
                <Answer text={it.a} sources={it.sources} />
              </div>
              {it.sources.length > 0 && <Sources sources={it.sources} text={it.a} total={it.meetings} />}
            </div>
          </Fragment>
        ))}
        {asking && (
          <div className="ask-item askall-item">
            <p className="ask-q">{asking}</p>
            <p className="ask-a muted" role="status">
              会議を探して読んでいます…（数十秒かかることがあります）
            </p>
          </div>
        )}
      </div>
      <form
        className="ask-form askall-form"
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
            if (e.key === "Enter" && !e.shiftKey && !composing.current && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void ask(q);
            }
          }}
          placeholder="すべての会議について質問（Enter で送る・Shift+Enter で改行）"
          aria-label="すべての会議についての質問"
        />
        <button type="submit" className="btn btn-md btn-primary" disabled={!q.trim() || !!asking}>
          {asking ? "考えています…" : "聞く"}
        </button>
      </form>
    </div>
  );
}

/** [#2 13:28] → その会議のその時刻へ。時刻は利用者の時計の時:分 */
function msOf(src: AskAllSource, hm: string | undefined): number | null {
  if (!hm) return null;
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(hm);
  if (!m) return null;
  const start = new Date(src.startedAt);
  const t = new Date(start);
  t.setHours(Number(m[1]), Number(m[2]), Number(m[3] ?? 0), 0);
  let ms = t.getTime() - start.getTime();
  if (ms < -12 * 3600_000) ms += 24 * 3600_000;
  return Math.max(0, ms);
}

const REF = /(\[#\d+(?:[ 　]+\d{1,2}:\d{2}(?::\d{2})?)?\])/g;

function Answer({ text, sources }: { text: string; sources: AskAllSource[] }) {
  const ids = sources.map((s) => s.meetingId);
  return (
    <>
      {text.split(REF).map((p, i) => {
        const m = /^\[#(\d+)(?:[ 　]+(\d{1,2}:\d{2}(?::\d{2})?))?\]$/.exec(p);
        const src = m ? sources.find((s) => s.n === Number(m[1])) : undefined;
        if (!m || !src) return <Fragment key={i}>{p}</Fragment>;
        return (
          <button key={i} type="button" className="askall-ref" onClick={() => openMeetingAt(src.meetingId, msOf(src, m[2]), ids)} title={`${src.title}（${fmtShort(src.startedAt)}）${m[2] ? ` の ${m[2]} を開く` : " を開く"}`}>
            #{m[1]}
            {m[2] ? ` ${m[2]}` : ""}
          </button>
        );
      })}
    </>
  );
}

function Sources({ sources, text, total }: { sources: AskAllSource[]; text: string; total: number }) {
  const cited = new Set([...text.matchAll(/\[#(\d+)/g)].map((m) => Number(m[1])));
  const ids = sources.map((s) => s.meetingId);
  return (
    <div className="askall-sources">
      <span className="muted small">
        {total ? `${total}件の会議から` : ""}読んだ会議：
      </span>
      {sources.map((s) => (
        <button key={s.n} type="button" className={`askall-src${cited.has(s.n) ? " cited" : ""}`} onClick={() => openMeetingAt(s.meetingId, null, ids)} title="この会議を開く">
          <span className="mono">#{s.n}</span> {s.title}
          <span className="muted"> ・ {fmtShort(s.startedAt)}</span>
        </button>
      ))}
    </div>
  );
}
