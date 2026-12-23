// 同じアカウントの同期済み会議に、まだ同期前の確定字幕だけを重ねる。
import type { SqlDb } from "./sql.ts";
import type { DocMeta } from "./sync.ts";
import type { Doc } from "./mcp.ts";
import { liveHeads, liveRows, type LiveHead } from "./liveCache.ts";

const id = { type: "string", description: "一覧で選んだ会議の完全な id。監視中は変更しない" };
const minutes = { type: "number", exclusiveMinimum: 0, description: "最後の字幕からさかのぼる分数" };
const offset = { type: "integer", minimum: 0, description: "続きは前回の next_offset" };
function tool(name: string, title: string, description: string, properties: object, required: string[] = []) {
  return { name, title, description, inputSchema: { type: "object", properties, required },
    annotations: { readOnlyHint: true, openWorldHint: false } };
}
export const LIVE_TOOLS = [
  tool("list_live_meetings", "進行中の会議", "会議名、開始日時、参加者、記録状態、末尾6文字の番号で区別する。字幕の取得には完全な id を使う。",
    { query: { type: "string" }, offset, limit: { type: "integer", minimum: 1, maximum: 100 } }),
  tool("get_live_transcript", "確定した会議字幕", "進行中・終了済みの会議を時刻と話者つきで読む。続きは next_offset。監視を依頼された場合だけ先頭ページの cursor を保持する。",
    { id, minutes, offset }, ["id"]),
  tool("get_new_utterances", "前回以降の発言と訂正", "同じ会議の cursor で差分を取得。発言 id ごとに更新し removed の id を除く。resync_required なら再取得する。会議終了で監視も終了する。",
    { id, cursor: { type: "string" } }, ["id", "cursor"]),
  tool("get_recent_transcript", "直近の会話", "指定会議の最後の確定字幕から直近 N 分だけを取得（既定3分）。",
    { id, minutes, offset }, ["id"]),
];

const activeRun = (state: string) => ["running", "reconnecting", "degraded"].includes(state);
function state(status: string | undefined, ended: string | null | undefined, recording: boolean, h?: LiveHead) {
  const final = ended || status === "ended" || status === "interrupted";
  const value = final ? (status === "interrupted" ? "interrupted" : "ended") : h?.status ?? status ?? "active";
  return { status: value, recording: value === "active" && (h?.runStatus ? activeRun(h.runStatus) : recording) };
}

type Summary = { id: string; title: string; startedAt: string; status: string; recording: boolean };
export function meetingLabel(m: Summary) {
  const date = new Date(m.startedAt);
  const start = Number.isNaN(+date) ? "開始時刻未同期" : date.toLocaleString("ja-JP", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }) + " JST";
  const label = m.recording ? "録音中" : m.status === "active" ? "開いている" : m.status === "interrupted" ? "中断" : "終了";
  return `[${label}] ${start} ｜ ${m.title || "無題の会議"} ｜ #${m.id.slice(-6)}`;
}

export function combineMeetings(db: SqlDb, uid: string, now: number, metas: (DocMeta & { id: string })[]) {
  const heads = new Map(liveHeads(db, uid, now).map(h => [h.id, h]));
  const merged = metas.map(m => {
    const h = heads.get(m.id);
    heads.delete(m.id);
    const title = h?.title || m.title;
    const current = h && transcript(db, uid, m.id, now, h);
    const utterances = current ? current.utterances.filter(u => !u.hiddenReason && u.text?.trim()).length : m.utterances;
    return { ...m, title, utterances, find: h?.title ? [title, m.find].join("\n") : m.find,
      ...state(m.status, m.endedAt, !!m.recording, h), lastLiveAt: h?.updatedAt ?? null };
  });
  for (const h of heads.values()) {
    const title = h.title || "会議名を同期中";
    merged.push({ id: h.id, title, startedAt: h.startedAt ?? "", endedAt: null, people: [], find: title,
      utterances: liveRows(db, uid, h.id, now).filter(u => !u.hiddenReason).length,
      hasNotes: false, hasSummary: false, ...state(undefined, null, false, h), lastLiveAt: h.updatedAt });
  }
  const time = (m: typeof merged[number]) => Date.parse(m.startedAt || m.lastLiveAt || "") || 0;
  return merged.sort((a,b) => time(b) - time(a) || a.id.localeCompare(b.id));
}

type Caption = NonNullable<Doc["utterances"]>[number] & { seq: number };
type Joined = { utterances: Caption[]; recording: boolean; docSeq: number; liveSeq: number; lastLiveAt: string | null } & Doc;
export function transcript(db: SqlDb, uid: string, mid: string, now: number, head?: LiveHead): Joined | null {
  const saved = db.prepare("SELECT seq, data, updated_at FROM sync_docs WHERE id = ? AND user_id = ? AND deleted = 0")
    .get(mid, uid) as { seq: number; data: string; updated_at: string } | undefined;
  const h = head ?? liveHeads(db, uid, now).find(x => x.id === mid);
  if (!saved?.data && !h) return null;
  const doc: Doc = saved?.data ? JSON.parse(saved.data) :
    { meeting: { id: mid, title: h?.title || "会議名を同期中", startedAt: h?.startedAt ?? "" } };
  if (!doc?.meeting || doc.meeting.id !== mid) return null;
  const rows = new Map<string, Caption>();
  for (const u of doc.utterances ?? []) rows.set(u.id, { ...u, seq: 0 });
  const run = Array.isArray(doc.runs) ? doc.runs.at(-1) : null;
  const recording = run?.stoppedMs == null && activeRun(run?.status) || (doc.bot as { status?: string } | null)?.status === "recording";
  const info = state(doc.meeting.status, doc.meeting.endedAt, recording, h);
  const normalized = (speaker: string) => speaker === "me" ? "mic" : speaker;
  for (const u of liveRows(db, uid, mid, now)) {
    const old = rows.get(u.id);
    // 同期後の古い配信で、消した字幕や名前変更前の字幕を復活させない。
    if (old && ((old.revision ?? 0) > u.revision || old.hiddenReason && !u.hiddenReason ||
      ((old.revision ?? 0) === u.revision && old.text === u.text && old.startMs === u.startMs &&
        old.endMs === u.endMs && normalized(old.speaker) === normalized(u.speaker) && (!u.speakerName || u.speakerName === old.speakerName) &&
        !!old.hiddenReason === !!u.hiddenReason) ||
      ((old.revision ?? 0) === u.revision && !u.hiddenReason && saved && saved.updated_at > u.receivedAt))) {
      continue;
    } else {
      rows.set(u.id, { ...u, speakerName: u.speakerName || old?.speakerName });
    }
  }
  const masks = db.prepare("SELECT item_id FROM live_hidden WHERE user_id = ? AND meeting_id = ?").all(uid, mid) as { item_id: string }[];
  for (const mask of masks) {
    const row = rows.get(mask.item_id);
    if (row && !row.seq) rows.delete(mask.item_id);
  }
  return { ...doc, meeting: { ...doc.meeting, title: h?.title || doc.meeting.title, status: info.status },
    recording: info.recording, docSeq: saved?.seq ?? 0, liveSeq: h?.seq ?? 0, lastLiveAt: h?.updatedAt ?? null,
    utterances: [...rows.values()].sort((a,b) => a.startMs - b.startMs || a.id.localeCompare(b.id)) };
}

const error = (text: string) => ({ isError: true, content: [{ type: "text", text }] });
function format(ms: number) {
  const s = Math.floor(ms / 1000);
  return [Math.floor(s / 3600),Math.floor(s / 60) % 60,s % 60].map(n => String(n).padStart(2,"0")).join(":");
}

export function readLive(db: SqlDb, uid: string, now: number, name: string, args: Record<string, unknown>) {
  const mid = typeof args.id === "string" ? args.id : "";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(mid)) return error("一覧の会議 id を指定してください。");
  const delta = name === "get_new_utterances";
  const span = args.minutes ?? (name === "get_recent_transcript" ? 3 : undefined);
  const start = args.offset ?? 0;
  if (span !== undefined && (typeof span !== "number" || !Number.isFinite(span) || span <= 0)) return error("minutes は正の分数です。");
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0) return error("offset は0以上の整数です。");
  let since = 0, docSeq = 0, at = 0;
  if (delta) {
    const cursor = typeof args.cursor === "string" && args.cursor.length <= 160 && /^([a-zA-Z0-9_-]+):(\d+):(\d+):(\d+)$/.exec(args.cursor);
    if (!cursor || cursor[1] !== mid) return error("この会議で取得した cursor を指定してください。");
    [since, docSeq, at] = cursor.slice(2).map(Number);
    if (![since, docSeq, at].every(Number.isSafeInteger)) return error("cursor が不正です。");
  }
  const d = transcript(db, uid, mid, now);
  if (!d) return error("会議が見つかりません。一覧で id を確認してください。");
  const m = d.meeting;
  const info = { id: mid, title: m.title, code: mid.slice(-6), startedAt: m.startedAt, status: m.status!,
    recording: d.recording, lastLiveAt: d.lastLiveAt };
  let selected: Caption[];
  if (delta) {
    selected = d.utterances.filter(u => u.seq > since).sort((a,b) => a.seq - b.seq);
  } else {
    selected = d.utterances.filter(u => !u.hiddenReason && u.text?.trim());
    if (span !== undefined) {
      const cutoff = selected.reduce((max,u) => Math.max(max,u.endMs),0) - span * 60000;
      selected = selected.filter(u => u.endMs >= cutoff);
    }
  }
  const removed: string[] = [];
  const utterances = [];
  const lines: string[] = [];
  let size = 0, index = delta ? 0 : start;
  for (; index < selected.length; index++) {
    const u = selected[index];
    if (u.hiddenReason || !u.text?.trim()) { removed.push(u.id); continue; }
    const speaker = u.speakerName || (["me","mic"].includes(u.speaker) ? "自分" : "相手");
    const line = `[${format(u.startMs)}] ${speaker}  ${u.text.trim()}`;
    if (size && size + line.length > 10000) break;
    size += line.length;
    lines.push(line);
    utterances.push({ id: u.id, speaker, speakerName: u.speakerName ?? null, startMs: u.startMs,
      endMs: u.endMs, text: u.text.trim(), revision: u.revision ?? 0 });
  }
  const more = index < selected.length;
  const last = delta && more ? selected[index - 1].seq : d.liveSeq;
  const cursor = [mid, last, d.docSeq, now].join(":");
  const resync = delta && (now - at >= 15 * 60000 || docSeq !== d.docSeq || since > d.liveSeq);
  const details = [meetingLabel(info), ...lines];
  if (removed.length) details.push("非表示 " + removed.join(", "));
  if (resync) details.push("保存内容が更新されたか差分の保持期間を超えました。get_live_transcript で再取得してください。");
  if (more) details.push(delta ? "続きはこの cursor で取得" : "next_offset=" + index);
  details.push("cursor=" + cursor);
  return { content: [{ type: "text", text: details.join("\n") }], structuredContent: {
    ...info, utterances, removed, cursor, resync_required: resync, has_more: more,
    next_offset: !delta && more ? index : null, total: selected.length, lines,
  } };
}
