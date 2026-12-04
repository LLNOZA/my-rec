import { useEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { MinutesDoc } from "../types";
import { ISSUE_STATUS } from "./Issues";
import { toast } from "./Toast";

/** 議事メモ（17.7）：論点整理モードの会議を終えると作られる。字幕の時刻を押すとそこへ移る */
export function MinutesView({ meetingId, initial, start, onJump, expecting }: { meetingId: string; initial: MinutesDoc | null; start: Date; onJump: (ms: number) => void; expecting?: boolean }) {
  const [m, setM] = useState<MinutesDoc | null>(initial);
  // 会議を終えた直後（論点整理モード）は、コアが作っている最中
  const [making, setMaking] = useState(!!expecting && !initial);
  useEffect(() => setM(initial), [initial?.generatedAt]); // eslint-disable-line react-hooks/exhaustive-deps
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
    if (initial) setMaking(false);
  }, [initial]);

  const make = async () => {
    setMaking(true);
    try {
      setM(await api.makeMinutes(meetingId));
    } catch (e) {
      toast(`議事メモを作れませんでした：${errorMessage(e)}`);
    } finally {
      setMaking(false);
    }
  };
  const copy = async () => {
    if (!m) return;
    try {
      await navigator.clipboard.writeText(m.text);
      toast("議事メモをコピーしました");
    } catch {
      toast("コピーできませんでした");
    }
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

  if (!m) {
    return (
      <section className="card minutes-card" aria-label="議事メモ">
        {making ? (
          <div className="issues-empty">
            <b>議事メモを作っています…</b>
            <span>字幕全体で論点を整え直し、決定事項と宿題をまとめています。1分ほどかかります。</span>
            <i className="skel" />
            <i className="skel" style={{ width: "60%" }} />
          </div>
        ) : (
          <div className="issues-empty">
            <b>議事メモはまだありません</b>
            <span>字幕・メモ・論点整理から、目的・決定事項・宿題・論点ごとの議論をまとめます。</span>
            <div>
              <button type="button" className="btn btn-md btn-primary" onClick={() => void make()}>
                議事メモを作る
              </button>
            </div>
          </div>
        )}
      </section>
    );
  }
  const d = m.data;
  return (
    <section className="card minutes-card" aria-label="議事メモ">
      <div className="minutes-bar">
        <span className="issues-ai">論点整理から作成</span>
        <span className="muted small">{new Date(m.generatedAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })} に作成</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-sm" onClick={() => void copy()}>
          コピー
        </button>
        <button type="button" className="btn btn-sm" onClick={() => void make()} disabled={making}>
          {making ? "作り直しています…" : "作り直す"}
        </button>
      </div>
      {d.purpose && (
        <section className="minutes-sec">
          <h3>目的</h3>
          <p>{d.purpose}</p>
        </section>
      )}
      {d.decisions.length > 0 && (
        <section className="minutes-sec">
          <h3>決定事項</h3>
          <ol>
            {d.decisions.map((x, i) => (
              <li key={i}>
                {x.text} <At at={x.at} />
              </li>
            ))}
          </ol>
        </section>
      )}
      {d.todos.length > 0 && (
        <section className="minutes-sec">
          <h3>宿題</h3>
          <div className="minutes-table">
            <table>
              <thead>
                <tr>
                  <th>内容</th>
                  <th>担当</th>
                  <th>期限</th>
                </tr>
              </thead>
              <tbody>
                {d.todos.map((t, i) => (
                  <tr key={i}>
                    <td>{t.text}</td>
                    <td>{t.owner || "—"}</td>
                    <td>{t.due || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {d.topics.length > 0 && (
        <section className="minutes-sec">
          <h3>論点ごとの議論</h3>
          {d.topics.map((t, i) => (
            <div key={i} className="minutes-topic">
              <h4>
                {i + 1}. {t.title} <span className={`issue-st ${ISSUE_STATUS[t.status].cls}`}>{t.status === "discussing" ? "結論なし" : ISSUE_STATUS[t.status].label}</span>
              </h4>
              <p>{t.body}</p>
            </div>
          ))}
        </section>
      )}
      {(d.pending.length > 0 || d.next) && (
        <section className="minutes-sec">
          <h3>保留・次回</h3>
          <ul>
            {d.pending.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
            {d.next && <li>次回：{d.next}</li>}
          </ul>
        </section>
      )}
    </section>
  );
}
