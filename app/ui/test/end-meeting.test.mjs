import assert from "node:assert/strict";
import { test } from "node:test";
import { closeMeeting, keepRecording } from "../src/endMeeting.ts";

const NOW = "2026-12-31T09:00:00.000Z";
const run = (id, status, stoppedMs = null) => ({ id, status, stoppedMs, tracks: [{ status: status === "stopped" ? "stopped" : "running" }] });
const doc = (runs, ends = []) => ({
  meeting: { startedAt: "2026-12-31T01:00:00.000Z", endedAt: null, status: "active" },
  runs,
  utterances: ends.map((endMs) => ({ endMs })),
});

test("放置された会議は、最後の字幕の終わりで終える", () => {
  const d = doc([run("r1", "stopped", 5000), run("r2", "degraded")], [4000, 90_000, 61_000]);
  closeMeeting(d, false, NOW);
  assert.equal(d.meeting.status, "ended");
  assert.equal(d.meeting.endedAt, "2026-12-31T01:01:30.000Z");
  assert.equal(d.runs[0].stoppedMs, 5000);
  assert.deepEqual(d.runs[1], { id: "r2", status: "stopped", stoppedMs: 90_000, tracks: [{ status: "stopped" }] });
});

test("字幕が無ければ、開始時刻で終える", () => {
  const d = doc([run("r1", "running")]);
  closeMeeting(d, false, NOW);
  assert.equal(d.meeting.endedAt, "2026-12-31T01:00:00.000Z");
});

test("自分が録音していた会議と、開いた回が無い会議は、今で終える", () => {
  const here = doc([run("r1", "running")], [1000]);
  closeMeeting(here, true, NOW);
  assert.equal(here.meeting.endedAt, NOW);
  const closed = doc([run("r1", "stopped", 1000), run("r2", "failed")], [1000]);
  closeMeeting(closed, false, NOW);
  assert.equal(closed.meeting.endedAt, NOW);
});

test("録音中の会議が終わりにされて届いたら、記録中と録音中の回に戻す", () => {
  const live = run("r1", "running");
  const d = doc([run("r1", "stopped", 1000)], [1000]);
  Object.assign(d.meeting, { status: "ended", endedAt: NOW });
  assert.equal(keepRecording(d, "active", live), true);
  assert.equal(d.meeting.status, "active");
  assert.equal(d.meeting.endedAt, null);
  assert.deepEqual(d.runs, [live]);
});

test("手元がもう終わっていれば戻さない", () => {
  const d = doc([run("r1", "stopped", 1000)]);
  Object.assign(d.meeting, { status: "ended", endedAt: NOW });
  assert.equal(keepRecording(d, "ended", run("r1", "running")), false);
  assert.equal(d.meeting.status, "ended");
  assert.equal(d.runs[0].status, "stopped");
});
