import { useEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { Issue, IssueStatus, IssuesState } from "../types";
import { toast } from "./Toast";

export const ISSUE_STATUS: Record<IssueStatus, { label: string; cls: string }> = {
  decided: { label: "決定", cls: "is-decided" },
  discussing: { label: "議論中", cls: "is-discussing" },
  pending: { label: "保留", cls: "is-pending" },
};

function ago(iso: string | undefined, now: number): string {
  if (!iso) return "";
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (s < 60) return "たった今更新";
  if (s < 3600) return `${Math.floor(s / 60)}分前に更新`;
  return `${Math.floor(s / 3600)}時間前に更新`;
}

/** 論点整理（17.7）：会議中に AI が並べる論点。2 分ごと・発言 20 件ごとにコアが更新する */
export function IssuesPanel({ meetingId, initial, count }: { meetingId: string; initial: IssuesState | null; count: number }) {
  const [state, setState] = useState<IssuesState | null>(initial);
  const [phase, setPhase] = useState<"idle" | "updating" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [fresh, setFresh] = useState<Set<string>>(new Set());

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 20_000);
    const uns = [
      on("issues_changed", (e) => {
        if (e.meetingId !== meetingId) return;
        setState((prev) => {
          // 新しく出た論点・状態が変わった論点を、少しのあいだ目立たせる
          const was = new Map((prev?.issues ?? []).map((i) => [i.id, i]));
          setFresh(new Set(e.issues.issues.filter((i) => !was.has(i.id) || was.get(i.id)!.status !== i.status || was.get(i.id)!.summary !== i.summary).map((i) => i.id)));
          window.setTimeout(() => setFresh(new Set()), 6000);
          return e.issues;
        });
        setPhase("idle");
        setError(null);
        setNow(Date.now());
      }),
      on("issues_state", (e) => {
        if (e.meetingId !== meetingId || e.state === "minutes") return;
        setPhase(e.state === "updating" ? "updating" : "error");
        if (e.state === "error") setError(e.message ?? "論点を更新できませんでした");
      }),
    ];
    return () => {
      clearInterval(t);
      uns.forEach((u) => u());
    };
  }, [meetingId]);

  const refresh = async () => {
    setPhase("updating");
    try {
      const r = await api.refreshIssues(meetingId);
      if (r) setState(r);
      setPhase("idle");
    } catch (e) {
      setPhase("error");
      setError(errorMessage(e));
      toast(`論点を更新できませんでした：${errorMessage(e)}`);
    }
  };

  const issues = state?.issues ?? [];
  const current = issues.find((i) => i.id === state?.current) ?? null;
  const rest = issues.filter((i) => i !== current);
  const newSince = Math.max(0, count - (state?.count ?? 0));
  const tally = (s: IssueStatus) => issues.filter((i) => i.status === s).length;
  const todos = issues.reduce((n, i) => n + i.todos.length, 0);

  return (
    <div className="issues">
      <div className="issues-head">
        <span className="issues-ai">AI が自動で整理</span>
        <span style={{ flex: 1 }} />
        <span className="muted small" role="status">
          {phase === "updating" ? `更新しています…${newSince ? `（新しい字幕 ${newSince}件）` : ""}` : ago(state?.updatedAt, now)}
        </span>
        <button type="button" className="btn btn-sm" onClick={() => void refresh()} disabled={phase === "updating"} title="今すぐ論点を更新する">
          更新
        </button>
      </div>
      {phase === "error" && error && (
        <div className="issues-error" role="alert">
          <b>論点を更新できませんでした</b>
          <span>{error}。1分後にもう一度試します。前回までの整理はそのまま出しています。</span>
        </div>
      )}
      <div className="issues-list">
        {!state && phase !== "error" && (
          <div className="issues-empty">
            {phase === "updating" ? (
              <>
                <b>論点を整理しています…</b>
                <span>ここまでの字幕（{count}件）を読んでいます。十数秒かかります。</span>
                <i className="skel" />
                <i className="skel" style={{ width: "60%" }} />
                <i className="skel" style={{ width: "72%" }} />
              </>
            ) : (
              <>
                <b>話が進むと、ここに論点が並びます</b>
                <span>字幕が溜まると（約2分ごと、または発言20件ごと）AI が論点を整理します。</span>
              </>
            )}
          </div>
        )}
        {state && issues.length === 0 && <p className="muted small" style={{ margin: 0 }}>まだ論点になる話は出ていません。</p>}
        {current && <IssueCard issue={current} current fresh={fresh.has(current.id)} />}
        {rest.map((i) => (
          <IssueCard key={i.id} issue={i} fresh={fresh.has(i.id)} />
        ))}
      </div>
      {issues.length > 0 && (
        <div className="issues-tally muted small">
          論点 {issues.length} ・ 決定 {tally("decided")} ・ 宿題 {todos} ・ 保留 {tally("pending")}
        </div>
      )}
    </div>
  );
}

function IssueCard({ issue, current, fresh }: { issue: Issue; current?: boolean; fresh?: boolean }) {
  const st = ISSUE_STATUS[issue.status];
  return (
    <article className={`issue${current ? " issue-current" : ""}${fresh ? " issue-fresh" : ""}`} aria-label={issue.title}>
      {current && <span className="issue-now">いま話している論点</span>}
      <div className="issue-head">
        <span className={`issue-st ${st.cls}`}>{st.label}</span>
        <h3>{issue.title}</h3>
        <span style={{ flex: 1 }} />
        {issue.at && <span className="issue-at mono">{issue.at}</span>}
      </div>
      {issue.summary && <p>{issue.summary}</p>}
      {issue.todos.length > 0 && (
        <p>
          <b>宿題</b>：{issue.todos.map((t) => `${t.text}${t.owner ? `（${t.owner}）` : ""}`).join("／")}
        </p>
      )}
      {issue.open && <p className="muted">未定：{issue.open}</p>}
    </article>
  );
}
