// 会議を終えるときの文書の直し方（ブラウザ版）。core.rs の end_meeting・sync.rs の apply_pulled と同じ規則

interface Run { id: string; status: string; stoppedMs: number | null; tracks: { status: string }[] }
interface Doc<R extends Run> {
  meeting: { startedAt: string; endedAt: string | null; status: string };
  runs: R[];
  utterances: { endMs: number }[];
}

/**
 * 会議を終わりにする。この端末が録音していない（here=false）のに回が開いたままなら、録音していた端末が止まった会議とみなし、
 * 回を停止済みにして、最後の字幕の終わりを会議の終わりにする。それ以外は今（now）
 */
export function closeMeeting<R extends Run>(d: Doc<R>, here: boolean, now: string): void {
  const open = here ? [] : d.runs.filter((r) => !["stopped", "failed"].includes(r.status));
  d.meeting.status = "ended";
  d.meeting.endedAt = now;
  if (!open.length) return;
  const last = d.utterances.reduce((n, u) => Math.max(n, u.endMs), 0);
  for (const r of open) {
    r.status = "stopped";
    r.stoppedMs = last;
    for (const t of r.tracks) t.status = "stopped";
  }
  const t0 = Date.parse(d.meeting.startedAt);
  if (!Number.isNaN(t0)) d.meeting.endedAt = new Date(t0 + last).toISOString();
}

/**
 * この端末で録音中の会議を、ほかの端末が終わりにした文書が届いたとき：記録中に戻す（録音中の回も手元のものにする）。
 * 手元がもう終わっていれば（自分で終えた直後など）何もしない。戻したら true
 */
export function keepRecording<R extends Run>(d: Doc<R>, localStatus: string | undefined, run: R): boolean {
  if (localStatus !== "active" || d.meeting.status === "active") return false;
  d.meeting.status = "active";
  d.meeting.endedAt = null;
  const i = d.runs.findIndex((r) => r.id === run.id);
  if (i < 0) d.runs.push(structuredClone(run));
  else d.runs[i] = structuredClone(run);
  return true;
}
