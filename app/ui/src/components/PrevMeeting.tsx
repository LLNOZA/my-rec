import { useCallback, useEffect, useMemo, useState } from "react";
import { api, on } from "../api";
import { hasSummary, todosOf, type Todo } from "../digest";
import { fmtDateTime } from "../format";
import { neighbors, type Neighbor } from "../meetingChain";
import { href } from "../router";
import type { CalendarLink, MeetingExtra, MeetingSummary } from "../types";
import { TodoList } from "./TodoList";
import { useDigest } from "./useDigest";

const WHY: Record<Neighbor["by"], string> = { event: "同じ予定", title: "同じ会議名" };

/** 前回・次回の会議（17.86） */
export function useNeighbors(me: { id: string; title: string; startedAt: string }, link: CalendarLink | null | undefined) {
  const [list, setList] = useState<MeetingSummary[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () => void api.listMeetings().then((l) => alive && setList(l), () => {});
    load();
    // ほかの会議が消えた・名前が変わったとき
    const un = on("meeting_changed", (e) => e.meetingId !== me.id && load());
    return () => {
      alive = false;
      un();
    };
  }, [me.id]);
  return useMemo(() => neighbors(list, me, link), [list, me.id, me.title, me.startedAt, link?.uid, link?.detached]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** 前回から：前回の残った宿題（ここで完了にできる）と、決まったこと */
export function PrevMeeting({ prev }: { prev: Neighbor }) {
  const id = prev.meeting.id;
  const [extra, setExtra] = useState<MeetingExtra | null>(null);
  const load = useCallback(() => {
    api.getMeeting(id).then((d) => setExtra(d.extra ?? {}), () => setExtra(null));
  }, [id]);
  useEffect(load, [load]);
  return (
    <section className="prev-meeting" aria-label="前回の会議">
      <div className="sec-head">
        <h2>前回から</h2>
        <a className="small" href={href({ name: "meeting", id })} title={`${prev.meeting.title}（${WHY[prev.by]}）`}>
          {fmtDateTime(prev.meeting.startedAt)} の会議を開く
        </a>
      </div>
      {extra && <PrevBody key={id} id={id} extra={extra} reload={load} />}
    </section>
  );
}

function PrevBody({ id, extra, reload }: { id: string; extra: MeetingExtra; reload: () => void }) {
  const store = useDigest(id, extra, reload);
  // 開いたときに残っていたものは、完了にしてもこの画面では消さない（押し間違いを戻せるように）
  const [open] = useState(() => new Set(todosOf(store.value).filter((t) => !t.done).map((t) => t.text)));
  const all = todosOf(store.value);
  const shown = (t: Todo) => !t.done || open.has(t.text);
  const rest = all.filter(shown);
  // 見せている分だけを変え、見せていない宿題（前に終わったもの）はそのまま残す
  const change = (f: (l: Todo[]) => Todo[]) =>
    store.todos((l) => {
      const next = f(l.filter(shown));
      next.forEach((t) => open.add(t.text));
      return [...next, ...l.filter((t) => !shown(t))];
    });
  const { minutes, summaryData } = store.value;
  const decisions = minutes ? minutes.data.decisions : hasSummary(summaryData) ? summaryData.decisions : [];
  const plain = !minutes && !hasSummary(summaryData) ? store.value.summary?.trim() : "";
  if (!rest.length && !decisions.length && !plain) return <p className="muted small">{all.length ? "前回の「次にやること」はすべて完了しています。" : "前回の要約・議事メモはまだありません。"}</p>;
  return (
    <>
      {rest.length > 0 ? (
        <TodoList todos={rest} people={(extra.participants ?? []).map((p) => p.name)} change={change} canAdd={false} />
      ) : (
        all.length > 0 && <p className="muted small">前回の「次にやること」はすべて完了しています。</p>
      )}
      {decisions.length > 0 && (
        <details className="prev-decisions">
          <summary>前回決まったこと {decisions.length}件</summary>
          <ul>
            {decisions.map((d, i) => (
              <li key={i}>{d.text}</li>
            ))}
          </ul>
        </details>
      )}
      {plain && (
        <details className="prev-decisions">
          <summary>前回の要約</summary>
          <p className="digest-lead">{plain}</p>
        </details>
      )}
    </>
  );
}
