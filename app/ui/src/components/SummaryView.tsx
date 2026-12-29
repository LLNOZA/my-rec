import { useMemo, useState } from "react";
import { api, errorMessage } from "../api";
import { hasSummary, summaryPlain, summaryWrites } from "../digest";
import { clock, hm } from "../format";
import type { SummaryData, SummaryItem, Utterance } from "../types";
import { askConfirm } from "./askConfirm";
import { SummaryEdit } from "./DigestEdit";
import { toast } from "./Toast";
import type { DigestStore } from "./useDigest";

/** 要約（15章）。画面で直せる（17.85）。次にやることは、この下の別の欄に出す */
export function SummaryView({ meetingId, store, utts, start, onJump }: { meetingId: string; store: DigestStore; utts: Utterance[]; start: Date; onJump: (ms: number) => void }) {
  const { count, me, total } = useMemo(() => {
    let count = 0, me = 0, them = 0;
    for (const u of utts) {
      if (u.hidden) continue;
      count++;
      if (u.speaker === "me") me += u.endMs - u.startMs;
      else if (u.speaker === "browser") them += u.endMs - u.startMs;
    }
    return { count, me, total: me + them };
  }, [utts]);
  const [making, setMaking] = useState(false);
  const [editing, setEditing] = useState(false);
  const sum = hasSummary(store.value.summaryData) ? store.value.summaryData : null;
  const plain = store.value.summary;

  const make = async () => {
    if (sum?.edited && !(await askConfirm("直した概要・決まったこと・課題は、新しい要約に置き換わります。触った「次にやること」は残ります。", { title: "要約を作り直しますか", ok: "作り直す" }))) return;
    setMaking(true);
    try {
      const s = await api.summarizeMeeting(meetingId);
      store.receive({ summaryData: s, summary: summaryPlain(s) });
      toast("要約を作りました");
    } catch (e) {
      toast(`要約を作れませんでした：${errorMessage(e)}`);
    } finally {
      setMaking(false);
    }
  };
  // 直すのは最新の中身に対して（編集中に「次にやること」を触っていても消さない）
  const save = async (p: Pick<SummaryData, "overview" | "decisions" | "issues">) => {
    const cur = store.now().summaryData;
    if (!cur) return false;
    const next = { ...cur, ...p, edited: true };
    return store.save({ ...store.now(), summaryData: next, summary: summaryPlain(next) }, summaryWrites(next));
  };
  const me100 = total > 0 ? Math.round((me / total) * 100) : 0;

  return (
    <>
      <div className="sec-head">
        <h2 id="h-sum">要約</h2>
        {sum && !editing && (
          <button type="button" className="btn btn-sm" onClick={() => setEditing(true)} disabled={making}>
            直す
          </button>
        )}
        {count > 0 && !editing && (
          <button type="button" className={`btn btn-sm${sum || plain ? "" : " btn-primary"}`} onClick={() => void make()} disabled={making}>
            {making ? "作っています…" : sum || plain ? "作り直す" : "要約を作る"}
          </button>
        )}
      </div>
      {editing && sum ? (
        <SummaryEdit initial={sum} save={save} onClose={() => setEditing(false)} />
      ) : sum ? (
        <div className="digest">
          {sum.overview && <p className="digest-lead">{sum.overview}</p>}
          <Items label="決まったこと" items={sum.decisions} start={start} onJump={onJump} />
          <Items label="課題" items={sum.issues} start={start} onJump={onJump} />
          <p className="muted small">
            {hm(sum.generatedAt)} に作成{sum.edited ? "・手直し済み" : ""}。{sum.truncated ? "字幕が長いため、後ろの一部は読まずに作りました。" : ""}
          </p>
        </div>
      ) : plain ? (
        <p className="digest-lead">{plain}</p>
      ) : (
        <p className="muted small">{count > 0 ? "字幕・メモ・印を Claude（Anthropic）に送って、決まったこと・課題・次にやることをまとめます。" : "字幕がないため、要約は作れません。"}</p>
      )}
      {/* 片方の声しかない会議（取り込んだ録音・マイクだけ）では、割合に意味がない */}
      {me > 0 && me < total && !editing && (
        <div className="ov-stats" aria-label="発言の割合">
          <span className="ov-bar" role="img" aria-label={`自分 ${me100}%・相手 ${100 - me100}%`}>
            <i style={{ width: `${me100}%` }} />
          </span>
          <span className="muted small">
            話した割合　自分 {me100}%・相手 {100 - me100}%
          </span>
        </div>
      )}
    </>
  );
}

function Items({ label, items, start, onJump }: { label: string; items: SummaryItem[]; start: Date; onJump: (ms: number) => void }) {
  if (!items.length) return null;
  return (
    <div>
      <h3>{label}</h3>
      <ul>
        {items.map((it, i) => (
          <li key={i}>
            {it.text}
            {it.tentative && <span className="badge badge-meta ov-tentative">要確認</span>}
            {it.ms !== null && (
              <button type="button" className="ask-time" title="根拠の場面の字幕へ" onClick={() => onJump(it.ms!)}>
                {clock(start, it.ms).slice(0, 5)}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
