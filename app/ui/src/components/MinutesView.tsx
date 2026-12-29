import { useEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import { editMinutes } from "../digest";
import type { MinutesData } from "../types";
import { askConfirm } from "./askConfirm";
import { MinutesEdit } from "./DigestEdit";
import { ISSUE_STATUS } from "./Issues";
import { toast } from "./Toast";
import type { DigestStore } from "./useDigest";

/** 議事メモ（17.7）：論点整理モードの会議を終えると作られる。画面で直せる（17.85）。宿題は、この下の「次にやること」に出す */
export function MinutesView({ meetingId, store, start, onJump, expecting }: { meetingId: string; store: DigestStore; start: Date; onJump: (ms: number) => void; expecting?: boolean }) {
  const m = store.value.minutes;
  const [editing, setEditing] = useState(false);
  // 会議を終えた直後（論点整理モード）は、コアが作っている最中
  const [making, setMaking] = useState(!!expecting && !m);
  useEffect(
    () =>
      on("issues_state", (e) => {
        if (e.meetingId !== meetingId) return;
        if (e.state === "minutes") setMaking(true);
        if (e.state === "error") setMaking(false);
      }),
    [meetingId],
  );
  useEffect(() => {
    if (m) setMaking(false);
  }, [m?.generatedAt]); // eslint-disable-line react-hooks/exhaustive-deps

  const make = async () => {
    if (m?.edited && !(await askConfirm("直した目的・決定事項・議論・保留は、新しい議事メモに置き換わります。触った「次にやること」は残ります。", { title: "議事メモを作り直しますか", ok: "作り直す" }))) return;
    setMaking(true);
    try {
      store.receive({ minutes: await api.makeMinutes(meetingId) });
    } catch (e) {
      toast(`議事メモを作れませんでした：${errorMessage(e)}`);
    } finally {
      setMaking(false);
    }
  };
  const save = async (p: Omit<MinutesData, "todos">) => {
    const cur = store.now().minutes;
    if (!cur) return false;
    const next = editMinutes(cur, { ...cur.data, ...p });
    return store.save({ ...store.now(), minutes: next }, [["minutes", next]]);
  };
  const jump = (at: string) => {
    const mm = /^(\d{1,2}):(\d{2})$/.exec(at);
    if (!mm) return;
    const t = new Date(start);
    t.setHours(Number(mm[1]), Number(mm[2]), 0, 0);
    let ms = t.getTime() - start.getTime();
    if (ms < -12 * 3600_000) ms += 24 * 3600_000;
    onJump(Math.max(0, ms));
  };
  const At = ({ at }: { at: string }) =>
    at ? (
      <button type="button" className="ask-time" onClick={() => jump(at)} title="この時刻の字幕へ">
        [{at}]
      </button>
    ) : null;

  const head = (actions?: React.ReactNode) => (
    <div className="sec-head">
      <h2 id="h-sum">議事メモ</h2>
      {actions}
    </div>
  );
  if (!m) {
    return (
      <>
        {head(
          !making && (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => void make()}>
              議事メモを作る
            </button>
          ),
        )}
        {making ? (
          <div className="issues-empty">
            <b>議事メモを作っています…</b>
            <span>字幕全体で論点を整え直し、決定事項と宿題をまとめています。1分ほどかかります。</span>
            <i className="skel" />
            <i className="skel" style={{ width: "60%" }} />
          </div>
        ) : (
          <p className="muted small">字幕・メモ・論点整理から、目的・決定事項・宿題・論点ごとの議論をまとめます。</p>
        )}
      </>
    );
  }
  const d = m.data;
  if (editing) {
    return (
      <>
        {head()}
        <MinutesEdit initial={d} save={save} onClose={() => setEditing(false)} />
      </>
    );
  }
  return (
    <>
      {head(
        <>
          <button type="button" className="btn btn-sm" onClick={() => setEditing(true)} disabled={making}>
            直す
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void make()} disabled={making}>
            {making ? "作り直しています…" : "作り直す"}
          </button>
        </>,
      )}
      <div className="digest">
        {d.purpose && (
          <div>
            <h3>目的</h3>
            <p>{d.purpose}</p>
          </div>
        )}
        {d.decisions.length > 0 && (
          <div>
            <h3>決定事項</h3>
            <ol>
              {d.decisions.map((x, i) => (
                <li key={i}>
                  {x.text} <At at={x.at} />
                </li>
              ))}
            </ol>
          </div>
        )}
        {d.topics.length > 0 && (
          <div>
            <h3>論点ごとの議論</h3>
            {d.topics.map((t, i) => (
              <div key={i} className="minutes-topic">
                <h4>
                  {i + 1}. {t.title} <span className={`issue-st ${ISSUE_STATUS[t.status].cls}`}>{t.status === "discussing" ? "結論なし" : ISSUE_STATUS[t.status].label}</span>
                </h4>
                <p>{t.body}</p>
              </div>
            ))}
          </div>
        )}
        {(d.pending.length > 0 || d.next) && (
          <div>
            <h3>保留・次回</h3>
            <ul>
              {d.pending.map((p, i) => (
                <li key={i}>{p}</li>
              ))}
              {d.next && <li>次回：{d.next}</li>}
            </ul>
          </div>
        )}
        <p className="muted small">
          {new Date(m.generatedAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} に論点整理から作成{m.edited ? "・手直し済み" : ""}
        </p>
      </div>
    </>
  );
}
