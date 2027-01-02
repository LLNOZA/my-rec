// ブラウザ版の Backend（CONTRACTS.md 8章）。Mac アプリのコアの代わりに、ボット用サーバーの同期 API と直接話す。
// - 会議の文書（MeetingDoc v1）を取り込んで手元（IndexedDB）に控え、画面の命令をその上で行う。
// - 直したら baseSeq つきで送る。衝突したら取り直して、同じ直しをもう一度当てて送る。
// - ブラウザから呼んだボットは、このページが開いている間 5 秒ごとに状態を確かめ、終わったら録音をサーバーの置き場（R2）に移す。
import { currentWebToken, setWebToken } from "./webAuth";
import type { Backend, Unlisten } from "./api";
import { WebCapture, type Recording, type TrackKind, type TrackState } from "./capture/capture";
import { transcribeFile } from "./capture/importAudio";
import { getRecMode } from "./recmode";
import { isEcho, MARGIN_MS } from "./capture/echo";
import type {
  BotSession,
  BotState,
  CalendarEvent,
  CalendarLink,
  EventPrepData,
  EventMap,
  EventName,
  ExportFormat,
  Meeting,
  MediaRef,
  MeetingPrep,
  MeetingDetail,
  MeetingExtra,
  MeetingSummary,
  Notice,
  Permissions,
  Settings,
  SpeechmaticsKeyInfo,
  SpeechmaticsStatus,
  SyncStatus,
  TranscriptionRun,
  Usage,
  Utterance, SummaryData, QaItem, IssuesState, MinutesDoc, CaptureItem, AssistComment, AssistDoc, AssistMode } from "./types";
import { clock, fmtDateTime, speakerLabel, srtTime, summarySnippet, vttTime } from "./format";
import { hasSummary } from "./digest";
import { closeMeeting, keepRecording } from "./endMeeting";
import { SILENCE_TEXT, SilenceWatch, type SilenceAlert } from "./silence";
import { norm, terms } from "./searchText";
import { stripPrepImages } from "./notesMarkdown";
import { mergePrep, prepKeys, settlePreps } from "./eventPrepSave";

/** api.startFromEvent が渡す予定 */
type StartEvent = Pick<CalendarEvent, "id" | "title" | "start" | "end" | "url" | "uid" | "calendarId" | "attendees">;

/** 17.17 ブラウザ版で隠したカレンダー（この端末だけ） */
function webHiddenCalendars(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem("myrec.hiddenCalendars") ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** ブラウザ版で変えたカレンダーの色（この端末だけ） */
function webCalendarColors(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem("myrec.calendarColors") ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** 17.15：AI に渡すメモ（前提・議題と自分用のメモ）。コアの ai_notes と同じ形 */
/** 17.37 会議の資料のうち「AI に渡す」もの（サーバーが置き場から読んで AI に添える） */
function aiPrepFiles(doc: Record<string, unknown>): { id: string; name: string }[] {
  const files = ((doc.prep ?? {}) as { files?: unknown }).files;
  if (!Array.isArray(files)) return [];
  return files.filter((f) => f && typeof f.id === "string" && f.ai !== false).map((f) => ({ id: f.id as string, name: typeof f.name === "string" ? f.name : "資料" }));
}

function aiNotes(doc: Record<string, unknown>): string | null {
  const prep = (doc.prep ?? {}) as { agenda?: unknown; premises?: unknown };
  const t = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const agenda = stripPrepImages(t(prep.agenda)).trim();
  const premises = stripPrepImages(t(prep.premises)).trim();
  const notes = t(doc.notes);
  const parts: string[] = [];
  if (agenda)
    parts.push(
      `【この会議の議題（会議の前に利用者が決めたもの。論点の出発点にする。まだ話していなければ「未着手」として扱う）】\n${agenda
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        // 箇条書きの記号だけを外す。太字の ** や金額のマイナスは残す。
        .map((l) => `- ${l.replace(/^(?:・|[-*] )\s*/, "")}`)
        .join("\n")}`,
    );
  if (premises) parts.push(`【前提条件（利用者が myrec に伝えた背景・決まっていること・制約。字幕には出てこないことがある。整理と判断の前提にする）】\n${premises}`);
  if (notes) parts.push(parts.length ? `【利用者のメモ】\n${notes}` : notes);
  return parts.length ? parts.join("\n\n") : null;
}

// ---------------------------------------------------------------- 文書の形（core/src/sync.rs と同じ）

interface DocMeeting { id: string; title: string; meetingUrl: string | null; startedAt: string; endedAt: string | null; status: string }
interface DocTrack { id: string; kind: string; device: string | null; status: string; file: string | null }
interface DocRun { id: string; engine: string; startedMs: number; stoppedMs: number | null; status: string; tracks: DocTrack[] }
interface DocUtterance { speakerName?: string | null; id: string; speaker: string; startMs: number; endMs: number; text: string; engine: string; finalizedAt: string; revision: number; hiddenReason: string | null }
interface DocRevision { utteranceId: string; revision: number; text: string; editedAt: string }
interface DocBot { botId: string | null; status: string; events: string | null; recordingStartedUtc: string | null; recordingOffsetMs: number | null; error: string | null; file: string | null }
export interface MeetingDoc { [extra: string]: unknown; v: number; meeting: DocMeeting; runs: DocRun[]; utterances: DocUtterance[]; revisions: DocRevision[]; gaps: { startMs: number; endMs: number }[]; bot: DocBot | null }

interface Cached { id: string; seq: number; doc: MeetingDoc }

const BOT_NAME_KEY = "myrec.webBotName";
/** 17.5：会議を終えたら AI で会議名を付ける（既定はオン。この端末に覚える） */
const AUTO_TITLE_KEY = "myrec.webAutoTitle";
const autoTitleOn = () => {
  try {
    return localStorage.getItem(AUTO_TITLE_KEY) !== "0";
  } catch {
    return true;
  }
};
/** これより短い字幕では会議名を付けない（サーバーの TITLE_MIN_CHARS と同じ） */
const TITLE_MIN_CHARS = 120;
const TERMINAL: BotState[] = ["done", "failed", "none"];

// トークンの置き場は webAuth.ts（Mac アプリに、ブラウザ版だけのこのファイルを入れないため）
export { getWebToken, setWebToken, currentWebToken } from "./webAuth";
const token = () => currentWebToken();

// ---------------------------------------------------------------- IndexedDB（使えなければメモリだけ）

const DB_NAME = "myrec-web";
function idb(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore("docs", { keyPath: "id" });
        r.result.createObjectStore("kv");
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}
function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

// ---------------------------------------------------------------- 小道具

/** ULID（Mac アプリと同じ形の ID） */
function ulid(): string {
  const A = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let t = Date.now();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = A[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  let r = "";
  for (let i = 0; i < 16; i++) r += A[rnd[i] % 32];
  return time + r;
}

const nowIso = () => new Date().toISOString();
const p2 = (n: number) => String(n).padStart(2, "0");

class HttpErr extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function http<T>(method: string, path: string, body?: unknown): Promise<T> {
  const t = token();
  if (!t) throw new HttpErr(401, "unauthorized", "ログインしてください（端末トークン）");
  let r: Response;
  try {
    r = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${t}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new HttpErr(0, "offline", "サーバーにつながりません。ネットワークを確かめてください");
  }
  const ct = r.headers.get("content-type") ?? "";
  const data = ct.includes("json") ? await r.json() : null;
  if (!r.ok) {
    if (r.status === 401) throw new HttpErr(401, "unauthorized", "端末トークンが正しくないか、使えなくなっています");
    throw new HttpErr(r.status, data?.error ?? "error", data?.message ?? `サーバー ${r.status}`);
  }
  return data as T;
}

// ---------------------------------------------------------------- 書き出し（core/src/export.rs と同じ形）

export function exportDoc(d: MeetingDoc, format: ExportFormat): string {
  const m = d.meeting;
  const start = new Date(m.startedAt);
  const visible = d.utterances.filter((u) => !u.hiddenReason).sort((a, b) => a.startMs - b.startMs);
  const spk = (s: string) => speakerLabel(s === "me" ? "me" : "browser");
  const sp = (u: DocUtterance | string) => (typeof u === "string" ? spk(u) : u.speakerName || spk(u.speaker));
  type L = { t: number; u?: DocUtterance; g?: { startMs: number; endMs: number } };
  const timeline: L[] = [...visible.map((u) => ({ t: u.startMs, u })), ...d.gaps.map((g) => ({ t: g.startMs, g }))].sort((a, b) => a.t - b.t);
  if (format === "md") {
    let s = `# ${m.title}\n\n`;
    s += `- 日時：${fmtDateTime(m.startedAt)}\n`;
    if (m.meetingUrl) s += `- 会議 URL：${m.meetingUrl}\n`;
    const kinds = [d.utterances.length ? "字幕" : null, d.bot?.file ? "録音" : null].filter(Boolean);
    if (kinds.length) s += `- 記録：${kinds.join("・")}\n`;
    s += "\n## 発言\n\n";
    for (const l of timeline) {
      if (l.u) s += `**[${clock(start, l.u.startMs)}] ${sp(l.u)}**：${l.u.text}\n\n`;
      else if (l.g) s += `*（中断 ${clock(start, l.g.startMs)}–${clock(start, l.g.endMs)}）*\n\n`;
    }
    return s;
  }
  if (format === "srt" || format === "vtt") {
    const off = d.bot?.recordingOffsetMs ?? 0;
    let s = format === "vtt" ? "WEBVTT\n\n" : "";
    let n = 0;
    for (const u of visible) {
      const a = u.startMs - off, b = u.endMs - off;
      if (b <= 0) continue;
      n++;
      if (format === "srt") s += `${n}\n${srtTime(Math.max(0, a))} --> ${srtTime(b)}\n${sp(u)}：${u.text}\n\n`;
      else s += `${vttTime(Math.max(0, a))} --> ${vttTime(b)}\n${sp(u)}：${u.text}\n\n`;
    }
    return s;
  }
  return timeline
    .map((l) => (l.u ? `[${clock(start, l.u.startMs)}] ${sp(l.u)}：${l.u.text}\n` : `（中断 ${clock(start, l.g!.startMs)}–${clock(start, l.g!.endMs)}）\n`))
    .join("");
}

// ---------------------------------------------------------------- 文書 → 画面の型

const KNOWN = new Set(["v", "meeting", "runs", "utterances", "revisions", "gaps", "bot"]);
/** 文書の追加情報（主催者・参加者・要約・動画・CRM の ID など） */
function docExtra(d: MeetingDoc): MeetingExtra | undefined {
  const e: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) if (!KNOWN.has(k)) e[k] = v;
  return Object.keys(e).length ? (e as MeetingExtra) : undefined;
}

function summary(c: Cached): MeetingSummary {
  const m = c.doc.meeting;
  const dur = m.endedAt ? Math.round((Date.parse(m.endedAt) - Date.parse(m.startedAt)) / 60000) : null;
  return {
    id: m.id,
    title: m.title,
    startedAt: m.startedAt,
    durationMin: dur,
    hasTranscript: c.doc.utterances.length > 0,
    hasRecording: !!c.doc.bot?.file || !!(c.doc.audio as MediaRef | undefined),
    hasVideo: !!(c.doc.video as MediaRef | undefined),
    captureCount: Array.isArray(c.doc.captures) ? c.doc.captures.length : 0,
    hasSummary: !!c.doc.summary || hasSummary(c.doc.summaryData as SummaryData | undefined) || !!(c.doc.minutes as { text?: string } | undefined)?.text,
    summaryText: summarySnippet(c.doc as never),
    calendarEvent: ((c.doc as Record<string, unknown>).calendarEvent as never) ?? null,
    people:
      ((c.doc.participants as { name: string }[] | undefined) ?? []).map((p) => p.name).join("、") ||
      [...new Set(c.doc.utterances.map((u) => u.speakerName).filter((n): n is string => !!n))].slice(0, 8).join("、") ||
      null,
    emails: ((c.doc.participants as { email?: string | null }[] | undefined) ?? []).map((p) => p.email).filter(Boolean).join("、") || null,
    meetingUrl: m.meetingUrl,
    status: (m.status as Meeting["status"]) ?? "ended",
  };
}

function toUtterance(meetingId: string, u: DocUtterance): Utterance {
  return {
    id: u.id,
    meetingId,
    speaker: u.speaker === "me" ? "me" : "browser",
    startMs: u.startMs,
    endMs: u.endMs,
    text: u.text,
    engine: u.engine,
    finalizedAt: u.finalizedAt,
    revision: u.revision,
    hidden: !!u.hiddenReason,
  };
}

function toBot(b: DocBot | null, audioPath: string | null): BotSession {
  if (!b) return { state: "none", botId: null, recordingStartedAt: null, recordingOffsetMs: null, audioPath: null, error: null };
  return {
    state: (b.status as BotState) ?? "none",
    botId: b.botId,
    recordingStartedAt: b.recordingStartedUtc,
    recordingOffsetMs: b.recordingOffsetMs,
    audioPath,
    error: b.error,
  };
}

function toRun(r: DocRun): TranscriptionRun {
  return {
    id: r.id,
    engine: r.engine === "openai" ? "openai" : "mac",
    state: (r.status as TranscriptionRun["state"]) ?? "stopped",
    startedMs: r.startedMs,
    stoppedMs: r.stoppedMs,
    tracks: r.tracks.map((t) => ({ kind: t.kind === "browser" ? "browser" : "mic", state: (t.status as "running" | "failed" | "stopped") ?? "stopped", device: t.device })),
  };
}

interface ServerBot {
  id: string;
  meetingId: string;
  status: string;
  recordingStartedAt: string | null;
  audioReady: boolean;
  error: string | null;
}

// ---------------------------------------------------------------- 本体

export function createWebBackend(): Backend {
  const docs = new Map<string, Cached>();
  let since = 0;
  let loaded: Promise<void> | null = null;
  let dbp: Promise<IDBDatabase | null> | null = null;
  const listeners = new Map<string, Set<(p: unknown) => void>>();
  let status: SyncStatus = { state: "idle", lastSyncedAt: null, message: null, pending: 0, filesAvailable: null };
  const audioUrls = new Map<string, { url: string; exp: number }>();

  // ---- 17.11 会議中の同期：画面に出す出来事のうち会議の中身に関わるものを、同じアカウントのほかの端末へすぐ流す ----
  // 開いているページごとの ID（同じブラウザの別タブも、別の端末として扱う）
  const deviceId = `web-${ulid()}`;
  /** ほかの端末から届いた変化を取り込んでいる最中（流し返さない） */
  let applyingRemote = false;
  // 17.45 「話している」の入り切りは 1 秒に何度も変わる。0.5 秒ごとに、話者ごとの最後の状態だけを送る
  const speakingPending = new Map<string, { meetingId: string; data: unknown }>();
  let speakingTimer: number | null = null;
  const livePublish = (meetingId: string, kind: string, data: unknown) => {
    const t = token();
    if (!t || applyingRemote) return;
    if (kind === "speaking") {
      speakingPending.set(`${meetingId}|${(data as { speaker?: string })?.speaker ?? ""}`, { meetingId, data });
      speakingTimer ??= window.setTimeout(() => {
        speakingTimer = null;
        const all = [...speakingPending.values()];
        speakingPending.clear();
        for (const x of all) sendLive(x.meetingId, "speaking", x.data);
      }, 500);
      return;
    }
    sendLive(meetingId, kind, data);
  };
  /** 送っている途中の字幕の、いちばん新しい中身（id ごと） */
  const newest = new Map<string, unknown>();
  const sendLive = (meetingId: string, kind: string, data: unknown) => {
    const t = token();
    if (!t) return;
    const post = () =>
      fetch(`/v1/live/${encodeURIComponent(meetingId)}`, { method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: JSON.stringify({ kind, data, device: deviceId }) }).then((r) => r.ok || r.status < 500, () => false);
    if (kind !== "utterance") return void post();
    // 字幕は id ごとに置き換わるので、遅れて届いてもよい。ほかの欄は新しい中身を戻してしまうので送り直さない
    const id = String((data as { id?: string })?.id ?? "");
    newest.set(id, data);
    void (async () => {
      for (const wait of [0, 2000, 5000, 15000]) {
        if (wait) await new Promise((r) => setTimeout(r, wait));
        // 待っているあいだに、直した・隠した同じ字幕を送った：古い中身を送り直さない
        if (newest.get(id) !== data || (await post())) break;
      }
      if (newest.get(id) === data) newest.delete(id);
    })();
  };
  const LIVE_EVENTS: Record<string, (p: any) => [string, unknown] | null> = {
    utterance: (p) => ["utterance", p],
    issues_changed: (p) => ["extra", { key: "issues", value: p.issues }],
    captures_changed: (p) => ["extra", { key: "captures", value: p.captures }],
    run_state: (p) => ["run", p.run],
    speaking: (p) => ["speaking", { speaker: p.speaker, active: p.active }],
    gap: (p) => ["gap", p.gap],
  };
  const emit = <K extends EventName>(event: K, payload: EventMap[K]) => {
    listeners.get(event)?.forEach((h) => h(payload));
    const f = LIVE_EVENTS[event as string];
    const p = payload as { meetingId?: string; _remote?: boolean };
    if (f && p?.meetingId && !p._remote && !applyingRemote) {
      const r = f(p);
      if (r) livePublish(p.meetingId, r[0], r[1]);
    }
  };
  /** 保存の前後で変わった追加情報・会議名・状態を流す（mutate から呼ぶ） */
  const LIVE_EXTRA = ["notes", "highlights", "participants", "issueMode", "assistMode", "assist", "minutes", "qa", "titleSource", "summary", "summaryData"];
  const publishDiff = (id: string, before: MeetingDoc | null, after: MeetingDoc) => {
    if (applyingRemote) return;
    for (const k of LIVE_EXTRA) {
      if (JSON.stringify(before?.[k] ?? null) !== JSON.stringify(after[k] ?? null)) livePublish(id, "extra", { key: k, value: after[k] ?? null });
    }
    if (before && before.meeting.title !== after.meeting.title) livePublish(id, "title", { title: after.meeting.title });
    if (before && before.meeting.status !== after.meeting.status && after.meeting.status === "ended") livePublish(id, "status", { status: "ended", endedAt: after.meeting.endedAt });
  };
  const setStatus = (s: Partial<SyncStatus>) => {
    status = { ...status, ...s };
    emit("sync_state", { ...status });
  };

  const db = () => (dbp ??= idb());
  async function saveLocal(c: Cached | { id: string; deleted: true }) {
    const d = await db();
    if (!d) return;
    const tx = d.transaction(["docs", "kv"], "readwrite");
    if ("deleted" in c) tx.objectStore("docs").delete(c.id);
    else tx.objectStore("docs").put(c);
    tx.objectStore("kv").put(since, "since");
  }

  async function loadLocal() {
    const d = await db();
    if (!d) return;
    const all = await req(d.transaction("docs").objectStore("docs").getAll() as IDBRequest<Cached[]>);
    for (const c of all) docs.set(c.id, c);
    since = Number(await req(d.transaction("kv").objectStore("kv").get("since"))) || 0;
  }

  /** サーバーから新しい文書を取り込む */
  async function pull(): Promise<string[]> {
    const changed: string[] = [];
    for (;;) {
      const r = await http<{ docs: { id: string; seq: number; deleted: boolean; data: MeetingDoc | null }[]; last: number; more: boolean }>(
        "GET",
        `/v1/sync/pull?since=${since}&limit=100`,
      );
      for (const d of r.docs) {
        const cur = docs.get(d.id);
        if (cur && cur.seq >= d.seq) continue;
        since = Math.max(since, d.seq);
        if (d.deleted || !d.data) {
          if (docs.delete(d.id)) changed.push(d.id);
          await saveLocal({ id: d.id, deleted: true });
        } else {
          // 録音中の会議は、ほかの端末で終わりにされても記録中のまま。次の flush で手元の内容をクラウドに戻す
          if (live?.meetingId === d.id && keepRecording(d.data, cur?.doc.meeting.status, live.run)) live.runDirty = true;
          const c = { id: d.id, seq: d.seq, doc: d.data };
          docs.set(d.id, c);
          changed.push(d.id);
          await saveLocal(c);
        }
      }
      since = Math.max(since, r.last);
      await saveLocal({ id: "__none__", deleted: true });
      if (!r.more || r.docs.length === 0) break;
    }
    return changed;
  }

  async function sync(quiet = false) {
    if (!token()) return;
    if (!quiet) setStatus({ state: "syncing" });
    try {
      const changed = await pull();
      for (const id of changed) emit("meeting_changed", { meetingId: id });
      setStatus({ state: "idle", lastSyncedAt: nowIso(), message: null });
    } catch (e) {
      setStatus({ state: "error", message: `同期できませんでした：${(e as Error).message}` });
      if (e instanceof HttpErr && e.status === 401) throw e;
    }
  }

  function ensureLoaded() {
    return (loaded ??= (async () => {
      await loadLocal();
      await sync();
    })());
  }

  /**
   * 文書を直して送る。衝突したら取り直して、同じ直しを新しい版に当て直す（3回まで）。
   * edit が null を返したら、何もしない。
   */
  async function mutate(id: string, edit: (d: MeetingDoc) => MeetingDoc | null, opts: { create?: MeetingDoc; deleted?: boolean } = {}): Promise<MeetingDoc | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const cur = docs.get(id);
      const base = cur?.seq ?? 0;
      let next: MeetingDoc | null = null;
      if (!opts.deleted) {
        const src = cur ? structuredClone(cur.doc) : opts.create ? structuredClone(opts.create) : null;
        if (!src) throw new Error("会議が見つかりません");
        next = edit(src);
        if (!next) return cur?.doc ?? null;
      }
      const r = await http<{ results: { id: string; ok: boolean; seq: number }[] }>("POST", "/v1/sync/push", {
        docs: [opts.deleted ? { id, baseSeq: base, deleted: true } : { id, baseSeq: base, deleted: false, data: next }],
      });
      const res = r.results[0];
      if (res?.ok) {
        if (opts.deleted) {
          docs.delete(id);
          await saveLocal({ id, deleted: true });
        } else {
          const c = { id, seq: res.seq, doc: next! };
          docs.set(id, c);
          await saveLocal(c);
          publishDiff(id, cur?.doc ?? null, next!);
        }
        emit("meeting_changed", { meetingId: id });
        return next;
      }
      await pull(); // 衝突：取り直して当て直す
    }
    throw new Error("ほかの端末と同時に直したため、保存できませんでした。もう一度試してください");
  }

  const getDoc = (id: string) => {
    const c = docs.get(id);
    if (!c) throw new Error("会議が見つかりません（ほかの端末で消された可能性があります）");
    return c.doc;
  };

  /** 音声の URL（署名つき、2 時間）。録音がまだ Recall にあるときは、その場で取り出す */
  /** クラウドに置いた音声を、期限つき URL にする（なければ null） */
  async function signedAudio(meetingId: string, file: string | null | undefined): Promise<string | null> {
    if (!file) return null;
    const key = `meetings/${meetingId}/${file}`;
    const hit = audioUrls.get(key);
    if (hit && hit.exp > Date.now() + 60_000) return hit.url;
    try {
      const s = await http<{ url: string; expiresAt: string }>("POST", "/v1/files-sign", { key });
      audioUrls.set(key, { url: s.url, exp: Date.parse(s.expiresAt) });
      return s.url;
    } catch {
      return null;
    }
  }
  const botAudio = (doc: MeetingDoc): Promise<string | null> => signedAudio(doc.meeting.id, doc.bot?.file);
  /** Mac アプリで録った音（回ごと・系統ごとのファイル）を、再生できる形で付ける */
  async function withTrackAudio(doc: MeetingDoc, runs: TranscriptionRun[]): Promise<TranscriptionRun[]> {
    for (const run of runs) {
      const src = doc.runs.find((r) => r.id === run.id);
      for (const t of run.tracks) {
        t.audioPath = await signedAudio(doc.meeting.id, src?.tracks.find((x) => (x.kind === "browser" ? "browser" : "mic") === t.kind)?.file);
      }
    }
    return runs;
  }

  // ---- 知らせ（Mac アプリの通知と同じ形） ----
  let notices: Notice[] = [];
  const raise = (id: string, kind: Notice["kind"], meetingId: string | null, title: string, body: string, actions: [string, string][]) => {
    const n: Notice = { id, kind, meetingId, title, body, actions: actions.map(([a, label]) => ({ id: a, label })) };
    notices = [...notices.filter((x) => x.id !== id), n];
    emit("notice", n);
  };
  const clearNotice = (id: string) => {
    notices = notices.filter((x) => x.id !== id);
  };
  // 17.1：録音中の無音の知らせ
  const silenceWatches = new Map<string, SilenceWatch>();
  const silenceNotice = (meetingId: string, k: SilenceAlert, on: boolean) => {
    const id = `silence_${k === "mic_zero" ? "mic" : "all"}:${meetingId}`;
    if (on) {
      raise(id, k === "mic_zero" ? "silence_mic" : "silence_all", meetingId, SILENCE_TEXT[k].title, SILENCE_TEXT[k].body, [["dismiss", "閉じる"]]);
    } else if (notices.some((n) => n.id === id)) {
      clearNotice(id);
      emit("notice", { id, kind: "dismissed", meetingId: null, title: "", body: "", actions: [] });
    }
  };

  // ---- ブラウザでの文字起こし（8.3） ----
  interface Live {
    meetingId: string;
    runId: string;
    cap: WebCapture;
    utts: Map<string, DocUtterance>;
    dirty: Set<string>;
    run: DocRun;
    runDirty: boolean;
    flushTimer: number;
    /** 取る系統の数（対面ならマイクだけで 1） */
    expect: number;
  }
  let live: Live | null = null;
  let testCap: WebCapture | null = null;
  let testHeard = { mic: 0, browser: 0 };

  const runView = (l: Live): TranscriptionRun => toRun(l.run);
  const emitRun = (l: Live) => emit("run_state", { meetingId: l.meetingId, run: runView(l) });

  /** 17.5：字幕・参加者・メモから「会社名 名前様｜テーマ」の会議名を付ける。force=false なら自分で付けた名前と短い字幕には何もしない */
  async function nameMeeting(id: string, force: boolean): Promise<string | null> {
    const doc = getDoc(id);
    if (!force && doc.titleSource === "user") return null;
    const utts = allUtts(id).filter((u) => !u.hiddenReason && u.text.trim());
    if (utts.reduce((n, u) => n + [...u.text.trim()].length, 0) < TITLE_MIN_CHARS) {
      if (force) throw new Error("字幕が短いため、会議名を付けられません");
      return null;
    }
    const r = await http<{ title: string }>("POST", "/v1/title", {
      title: doc.meeting.title,
      language: "ja",
      utterances: utts.map((u) => ({ ms: u.startMs, speaker: u.speakerName ?? (u.speaker === "me" ? "自分" : "相手"), text: u.text })),
      participants: Array.isArray(doc.participants) ? doc.participants : [],
      organizer: doc.organizer ?? null,
      notes: aiNotes(doc),
      prepFiles: aiPrepFiles(doc),
    });
    let done: string | null = null;
    await mutate(id, (d) => {
      // 待っているあいだに自分で名前を直していたら、そちらを残す
      if (!force && d.titleSource === "user") return null;
      d.meeting.title = r.title;
      d.titleSource = "ai";
      done = r.title;
      return d;
    });
    emit("meeting_changed", { meetingId: id });
    return done;
  }

  /** AI の会議名を付けられなかったことを知らせる（黙って失敗すると、名前が変わらない理由が分からないため） */
  function titleFailed(meetingId: string | null, e: unknown) {
    const why = e instanceof Error ? e.message : String(e);
    raise(`title_failed:${meetingId ?? "-"}`, "title_failed", meetingId, "AI で会議名を付けられませんでした", `${why}。会議の「…」→「AI で名前を付け直す」でも付けられます。`, [["retry_title", "もう一度"], ["dismiss", "閉じる"]]);
  }

  /** 名前が既定（「11/30 13:03 の会議」）のまま終わった最近の会議に名前を付ける。開いたときに1回。失敗したら知らせて止める */
  let sweepStarted = false;
  let sweepDone = false;
  async function nameUnnamed() {
    if (sweepStarted || !autoTitleOn()) return;
    sweepStarted = true;
    const since = Date.now() - 14 * 86400_000;
    const targets = [...docs.values()]
      .map((c) => c.doc)
      .filter((d) => d.meeting.status === "ended" && !d.titleSource && /^\d{1,2}\/\d{1,2} \d{1,2}:\d{2} の会議$/.test(d.meeting.title) && Date.parse(d.meeting.startedAt) >= since)
      .slice(0, 20);
    for (const d of targets) {
      try {
        await nameMeeting(d.meeting.id, false);
      } catch (e) {
        titleFailed(null, e);
        break;
      }
    }
    sweepStarted = false;
  }

  // ---- 17.8 キャプチャ：共有の選択画面で選んだタブ・ウィンドウ・画面を、押した瞬間の画像にする ----
  let capSurface: { stream: MediaStream; video: HTMLVideoElement; label: string } | null = null;
  async function pickCaptureSurface(): Promise<{ label: string }> {
    if (!navigator.mediaDevices?.getDisplayMedia) throw new Error("このブラウザは画面を撮れません（Chrome か Edge を使ってください）");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 2 }, audio: false, ...({ selfBrowserSurface: "exclude", surfaceSwitching: "include" } as object) } as DisplayMediaStreamOptions);
    } catch (e) {
      throw new Error((e as Error).name === "NotAllowedError" ? "選ぶのを取り消しました" : (e as Error).message);
    }
    capSurface?.stream.getTracks().forEach((t) => t.stop());
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play().catch(() => {});
    const track = stream.getVideoTracks()[0];
    // Chrome の track.label は内部の番号のことがあるので、共有の種類で名前を付ける
    const surface = (track?.getSettings() as { displaySurface?: string } | undefined)?.displaySurface;
    const label = surface === "browser" ? "共有したタブ" : surface === "window" ? "共有したウィンドウ" : surface === "monitor" ? "画面全体" : "選んだ画面";
    track?.addEventListener("ended", () => {
      if (capSurface?.stream === stream) capSurface = null;
    });
    capSurface = { stream, video, label };
    return { label };
  }
  async function captureNow(meetingId: string): Promise<CaptureItem> {
    const s = capSurface;
    if (!s || s.stream.getVideoTracks()[0]?.readyState !== "live") throw new Error("no_target: 撮る対象（タブ・ウィンドウ）を選んでください");
    const v = s.video;
    if (!v.videoWidth) await new Promise((r) => setTimeout(r, 300));
    const k = Math.min(1, 1920 / Math.max(v.videoWidth, v.videoHeight, 1));
    const w = Math.max(1, Math.round(v.videoWidth * k));
    const h = Math.max(1, Math.round(v.videoHeight * k));
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d")!.drawImage(v, 0, 0, w, h);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.82));
    if (!blob) throw new Error("画像を作れませんでした");
    const doc = getDoc(meetingId);
    const id = ulid();
    const file = `cap-${id}.jpg`;
    const item: CaptureItem = { id, ms: Math.max(0, Date.now() - Date.parse(doc.meeting.startedAt)), file, width: w, height: h, source: s.label, uploaded: false };
    capBlobs.set(`${meetingId}/${file}`, URL.createObjectURL(blob));
    const r = await fetch(`/v1/files/meetings/${encodeURIComponent(meetingId)}/${file}`, { method: "PUT", headers: { Authorization: `Bearer ${token()}`, "Content-Type": "image/jpeg" }, body: blob }).catch(() => null);
    item.uploaded = !!r?.ok;
    await mutate(meetingId, (d) => {
      d.captures = [...(Array.isArray(d.captures) ? d.captures : []), item];
      return d;
    });
    emit("captures_changed", { meetingId, captures: getDoc(meetingId).captures as CaptureItem[] });
    if (!item.uploaded) raise(`capture_upload:${meetingId}`, "upload", meetingId, "キャプチャをクラウドに送れませんでした", "この画面を開いている間は表示できます。ほかの端末では見られません。", [["dismiss", "閉じる"]]);
    return item;
  }
  /** 撮った直後はまだ署名つき URL を取らずに、手元の画像を出す */
  const capBlobs = new Map<string, string>();

  // ---- 17.7 論点整理モード ----
  const issueRuns = new Map<string, { count: number; next: number; busy: boolean }>();
  function issuesBody(id: string) {
    const doc = getDoc(id);
    const utts = allUtts(id)
      .filter((u) => !u.hiddenReason && u.text.trim())
      .sort((a, b) => a.startMs - b.startMs)
      .map((u) => ({ ms: u.startMs, speaker: u.speakerName ?? (u.speaker === "me" ? "自分" : "相手"), text: u.text }));
    return {
      n: utts.length,
      body: {
        title: doc.meeting.title,
        language: "ja",
        startedAt: doc.meeting.startedAt,
        tzOffsetMin: -new Date().getTimezoneOffset(),
        utterances: utts,
        participants: Array.isArray(doc.participants) ? doc.participants : [],
        notes: aiNotes(doc),
      prepFiles: aiPrepFiles(doc),
        previous: doc.issues ?? null,
        // 17.85 利用者が触った「次にやること」は、作り直しても残す（選ぶのはサーバー）
        keepTodos: ((doc.minutes as MinutesDoc | undefined)?.data ?? (doc.summaryData as SummaryData | undefined))?.todos,
      },
    };
  }
  /** 論点を更新する（force でなければ、新しい字幕が 20 件以上か、2 分たって 1 件以上増えたときだけ） */
  async function updateIssues(id: string, force: boolean): Promise<IssuesState | null> {
    const { n, body } = issuesBody(id);
    const run = issueRuns.get(id) ?? { count: 0, next: 0, busy: false };
    issueRuns.set(id, run);
    const grown = n - run.count;
    if (run.busy || n === 0 || (!force && !(grown >= 20 || (grown >= 1 && Date.now() >= run.next)))) return null;
    run.busy = true;
    emit("issues_state", { meetingId: id, state: "updating" });
    try {
      const r = await http<IssuesState & { model?: string }>("POST", "/v1/issues", body);
      delete r.model;
      const v: IssuesState = { ...r, updatedAt: nowIso(), count: n };
      run.count = n;
      run.next = Date.now() + 120_000;
      await mutate(id, (d) => {
        d.issues = v;
        return d;
      });
      emit("issues_changed", { meetingId: id, issues: v });
      return v;
    } catch (e) {
      run.next = Date.now() + 60_000;
      emit("issues_state", { meetingId: id, state: "error", message: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally {
      run.busy = false;
    }
  }
  // ---- 17.50 カンペモード・ブレストモード ----
  const assistBusy = new Set<string>();
  /** 直近の字幕と事前の資料から短いコメントを出してもらい、doc.assist に足す。いつ呼ぶかは画面が決める */
  async function runAssist(id: string, asked?: AssistMode): Promise<AssistComment[]> {
    const doc = getDoc(id);
    // 画面が今のモードを渡す（モードを保存し終える前に頼んでも、そのモードで出す）
    const mode = asked ?? (doc.assistMode as AssistMode | undefined);
    if (mode !== "cue" && mode !== "brainstorm") return [];
    const utts = allUtts(id)
      .filter((u) => !u.hiddenReason && u.text.trim())
      .sort((a, b) => a.startMs - b.startMs)
      .slice(-120)
      .map((u) => ({ ms: u.startMs, speaker: u.speakerName ?? (u.speaker === "me" ? "自分" : "相手"), text: u.text }));
    if (!utts.length || assistBusy.has(id)) return [];
    const old = (doc.assist as AssistDoc | undefined)?.comments ?? [];
    assistBusy.add(id);
    emit("assist_state", { meetingId: id, state: "thinking" });
    try {
      const r = await http<{ comments: Omit<AssistComment, "id" | "ms" | "mode">[] }>("POST", "/v1/assist", {
        mode,
        title: doc.meeting.title,
        startedAt: doc.meeting.startedAt,
        tzOffsetMin: -new Date().getTimezoneOffset(),
        utterances: utts,
        notes: aiNotes(doc),
        prepFiles: aiPrepFiles(doc),
        previous: old.slice(-30).map((c) => c.text),
      });
      const lastMs = utts[utts.length - 1].ms;
      const fresh: AssistComment[] = (r.comments ?? []).map((c, i) => ({ ...c, id: `a${lastMs}-${i}-${old.length}`, ms: lastMs, mode }));
      let assist: AssistDoc = { comments: [], updatedAt: nowIso() };
      await mutate(id, (d) => {
        assist = { comments: [...((d.assist as AssistDoc | undefined)?.comments ?? []), ...fresh].slice(-300), updatedAt: nowIso() };
        d.assist = assist;
        return d;
      });
      emit("assist_state", { meetingId: id, state: "idle" });
      emit("assist_changed", { meetingId: id, assist });
      return fresh;
    } catch (e) {
      emit("assist_state", { meetingId: id, state: "error", message: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally {
      assistBusy.delete(id);
    }
  }
  async function makeMinutes(id: string): Promise<MinutesDoc> {
    await flushLive().catch(() => {});
    const { n, body } = issuesBody(id);
    if (!n) throw new Error("字幕がないため、議事メモを作れません");
    emit("issues_state", { meetingId: id, state: "minutes" });
    try {
      const r = await http<{ minutes: MinutesDoc["data"]; text: string; model?: string }>("POST", "/v1/minutes", body);
      const m: MinutesDoc = { data: r.minutes, text: r.text, generatedAt: nowIso(), model: r.model ?? null };
      await mutate(id, (d) => {
        d.minutes = m;
        return d;
      });
      emit("meeting_changed", { meetingId: id });
      return m;
    } catch (e) {
      emit("issues_state", { meetingId: id, state: "error", message: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  }
  // 記録中の会議が論点整理モードなら、15 秒ごとに更新が要るか見る
  window.setInterval(() => {
    const id = live?.meetingId;
    if (id && docs.get(id)?.doc.issueMode) void updateIssues(id, false).catch(() => {});
  }, 15_000);

  /** 単語登録をまだ自動で作っていないアカウントなら、これまでの会議から作って登録する（アカウントで1回。サーバーが印を持つ） */
  async function seedVocabulary() {
    try {
      const v = await http<{ terms: string[]; seededAt?: string | null }>("GET", "/v1/vocabulary");
      if (v.seededAt) return;
      const r = await http<{ added?: string[]; skipped?: string }>("POST", "/v1/vocabulary/suggest", { apply: true });
      if (r.added?.length) {
        raise("vocab_seeded:-", "vocab_seeded", null, `これまでの会議から ${r.added.length}語を単語登録しました`, `${r.added.slice(0, 12).join("、")}${r.added.length > 12 ? " ほか" : ""}。音声認識・要約・会議名がこの表記に寄ります。設定の「単語登録」で確かめて、要らない語は消せます。`, [["open_settings", "単語登録を見る"], ["dismiss", "閉じる"]]);
      }
    } catch (e) {
      // 会議がまだ少ない・キーがないときは、次に開いたときにまた試す
      console.warn("vocabulary seed", e);
    }
  }

  /** 17.6：会議について Claude に質問し、答えを会議の qa に残す */
  async function askMeeting(id: string, question: string, memo: boolean): Promise<QaItem> {
    const q = question.trim();
    if (!q) throw new Error("質問を入れてください");
    const doc = getDoc(id);
    const utts = allUtts(id).filter((u) => !u.hiddenReason && u.text.trim());
    const qa: QaItem[] = Array.isArray(doc.qa) ? doc.qa : [];
    const r = await http<{ answer: string; model?: string }>("POST", "/v1/ask", {
      title: doc.meeting.title,
      language: "ja",
      startedAt: doc.meeting.startedAt,
      tzOffsetMin: -new Date().getTimezoneOffset(),
      utterances: utts.sort((a, b) => a.startMs - b.startMs).map((u) => ({ ms: u.startMs, speaker: u.speakerName ?? (u.speaker === "me" ? "自分" : "相手"), text: u.text })),
      participants: Array.isArray(doc.participants) ? doc.participants : [],
      organizer: doc.organizer ?? null,
      notes: aiNotes(doc),
      prepFiles: aiPrepFiles(doc),
      summary: typeof doc.summary === "string" ? doc.summary : null,
      question: q,
      memo,
      history: memo ? [] : qa.map((x) => ({ q: x.q, a: x.a })),
    });
    const item: QaItem = { id: `qa-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, q, a: r.answer.trim(), at: new Date().toISOString(), model: r.model ?? null };
    if (memo) return item; // メモの下書きは、質問の記録には残さない（17.88）
    await mutate(id, (d) => {
      d.qa = [...(Array.isArray(d.qa) ? d.qa : []), item];
      return d;
    });
    emit("meeting_changed", { meetingId: id });
    return item;
  }

  /** 今の発言（送った分 + まだ送っていない分） */
  function allUtts(meetingId: string): DocUtterance[] {
    const base = docs.get(meetingId)?.doc.utterances ?? [];
    if (!live || live.meetingId !== meetingId) return base;
    const m = new Map(base.map((u) => [u.id, u]));
    for (const u of live.utts.values()) m.set(u.id, u);
    return [...m.values()];
  }

  async function flushLive() {
    const l = live;
    if (!l || (!l.dirty.size && !l.runDirty)) return;
    const ids = [...l.dirty];
    l.dirty.clear();
    const runDirty = l.runDirty;
    l.runDirty = false;
    try {
      await mutate(l.meetingId, (d) => {
        for (const id of ids) {
          const u = l.utts.get(id);
          if (!u) continue;
          const cur = d.utterances.find((x) => x.id === id);
          if (!cur) d.utterances.push(u);
          else if (cur.revision === 0) Object.assign(cur, { hiddenReason: u.hiddenReason });
        }
        if (runDirty) {
          const i = d.runs.findIndex((r) => r.id === l.run.id);
          if (i < 0) d.runs.push(structuredClone(l.run));
          else d.runs[i] = structuredClone(l.run);
        }
        return d;
      });
    } catch {
      for (const id of ids) l.dirty.add(id); // 次の回に送る
      if (runDirty) l.runDirty = true;
    }
  }

  function onText(l: Live, e: { track: TrackKind; startMs: number; endMs: number; text: string }) {
    const speaker = e.track === "mic" ? "me" : "browser";
    const u: DocUtterance = { id: ulid(), speaker, startMs: e.startMs, endMs: e.endMs, text: e.text, engine: "openai", finalizedAt: nowIso(), revision: 0, hiddenReason: null };
    const overlap = (x: DocUtterance) => x.startMs <= e.endMs + MARGIN_MS && x.endMs >= e.startMs - MARGIN_MS;
    const existing = allUtts(l.meetingId);
    if (speaker === "me") {
      if (existing.some((b) => b.speaker === "browser" && overlap(b) && isEcho(e.text, b.text))) u.hiddenReason = "echo";
    } else {
      for (const m of existing) {
        if (m.speaker === "me" && !m.hiddenReason && m.revision === 0 && overlap(m) && isEcho(m.text, e.text)) {
          const h = { ...m, hiddenReason: "echo" };
          l.utts.set(h.id, h);
          l.dirty.add(h.id);
          emit("utterance", toUtterance(l.meetingId, h));
        }
      }
    }
    l.utts.set(u.id, u);
    l.dirty.add(u.id);
    emit("utterance", toUtterance(l.meetingId, u));
    const echoes = allUtts(l.meetingId).filter((x) => x.hiddenReason === "echo").length;
    if (echoes >= 3 && !notices.some((n) => n.id === "echo")) {
      raise("echo", "echo", l.meetingId, "相手の声がマイクに入っています", "スピーカーの音がマイクに入り、同じ発言が二重になっています（自分の方は隠しています）。イヤホンを使うと防げます。", [["dismiss", "閉じる"]]);
    }
  }

  function onTrack(l: Live, k: TrackKind, st: TrackState, detail: string | null) {
    const t = l.run.tracks.find((x) => x.kind === k);
    if (t) {
      t.status = st;
      t.device = st === "running" ? detail : t.device;
    }
    const running = l.run.tracks.filter((x) => x.status === "running").length;
    if (l.run.status !== "stopping" && l.run.status !== "stopped") l.run.status = running >= l.expect ? "running" : running >= 1 ? "degraded" : "failed";
    l.runDirty = true;
    emitRun(l);
    if (st === "failed") {
      const [title, body] =
        k === "browser"
          ? ["ブラウザ音声を取得できません", `会議のタブの音を取り込めませんでした。自分のマイクだけで文字起こしを続けています。（${detail ?? ""}）`]
          : ["マイクを取得できません", `マイクの音を取り込めませんでした。ブラウザ音声だけで文字起こしを続けています。（${detail ?? ""}）`];
      raise(`track_failed_${k}`, "track_failed", l.meetingId, title, body, k === "browser" ? [["share_tab", "会議のタブを選ぶ"], ["dismiss", "閉じる"]] : [["dismiss", "閉じる"]]);
    } else if (st === "running" && k === "browser") {
      clearNotice(`track_failed_browser`);
    }
  }

  /** 録音中に、会議のタブを（あとから・選び直して）共有する。ボタンを押した直後に呼ぶ（ユーザー操作の中でないと出せない） */
  async function shareTab() {
    const l = live;
    if (!l) throw new Error("文字起こしをしていません");
    await l.cap.shareTab();
    // マイクだけで始めた会議（対面モード）でも、タブを足したら2系統として数える
    l.expect = 2;
  }

  async function startLive(meetingId: string): Promise<TranscriptionRun> {
    if (live) throw new Error(live.meetingId === meetingId ? "この会議はすでに文字起こし中です" : "ほかの会議で文字起こし中です。先に止めてください");
    const doc = getDoc(meetingId);
    const t = token();
    if (!t) throw new Error("ログインしてください");
    const offsetMs = Math.max(0, Date.now() - Date.parse(doc.meeting.startedAt));
    const runId = ulid();
    const run: DocRun = {
      id: runId,
      engine: "openai",
      startedMs: offsetMs,
      stoppedMs: null,
      status: "starting",
      tracks: [
        { id: ulid(), kind: "mic", device: null, status: "stopped", file: null },
        { id: ulid(), kind: "browser", device: null, status: "stopped", file: null },
      ],
    };
    const tabAudio = getRecMode() === "online";
    const silence = new SilenceWatch();
    silenceWatches.set(meetingId, silence);
    const l: Live = { meetingId, runId, cap: null as unknown as WebCapture, utts: new Map(), dirty: new Set(), run, runDirty: true, flushTimer: 0, expect: tabAudio ? 2 : 1 };
    l.cap = new WebCapture({
      onText: (e) => onText(l, e),
      onSpeaking: (k, active) => emit("speaking", { meetingId, speaker: k === "mic" ? "me" : "browser", active }),
      onLevels: (mic, browser) => {
        emit("levels", { meetingId, mic, browser });
        // ミュート中のマイクは「音が届いていない」の見張りに入れない（少しだけ音があることにする）
        const m = l.cap?.micMuted ? 0.001 : mic;
        for (const [k, on] of silence.push(Date.now(), m, browser)) silenceNotice(meetingId, k, on);
      },
      onTrack: (k, st, detail) => onTrack(l, k, st, detail),
      onQueue: (pending) => emit("queue", { meetingId, pending }),
      onFatal: (message) =>
        raise("openai_key", "openai_key", meetingId, "文字起こしを止めています", `${message}。直したら「再試行」を押してください。音声は保っています。`, [["retry", "再試行"], ["open_settings", "設定を開く"]]),
    });
    live = l;
    try {
      // タブの共有の選択は、ボタンを押した直後に出す必要があるので、ほかの通信より先に
      // 自動試験だけが使う：本物の機器の代わりの音（window.__myrecTestStreams = { mic, browser }）
      const testStreams = (window as unknown as { __myrecTestStreams?: { mic?: MediaStream; browser?: MediaStream } }).__myrecTestStreams;
      await l.cap.start({ token: t, language: "ja", offsetMs, streams: testStreams, tabAudio, record: true, micDeviceId: (() => { try { return localStorage.getItem("myrec.webMic"); } catch { return null; } })() });
    } catch (e) {
      live = null;
      throw e;
    }
    // 17.43 会議をまるごと送るので 15 秒ごと（4 秒ごとだと長い会議ほど重かった）。閉じる前と終えるときにも送る
    l.flushTimer = window.setInterval(() => void flushLive(), 15000);
    window.addEventListener("beforeunload", beforeUnload);
    await mutate(meetingId, (d) => {
      if (d.meeting.status !== "active") {
        d.meeting.status = "active";
        d.meeting.endedAt = null;
      }
      d.runs.push(structuredClone(l.run));
      return d;
    });
    l.runDirty = false;
    emitRun(l);
    return runView(l);
  }

  function beforeUnload(e: BeforeUnloadEvent) {
    if (live || pendingRecs.size || uploading > 0) {
      e.preventDefault();
      e.returnValue = "";
    }
  }

  /** 17.90 取り込んだものを、終わった会議にする */
  async function createPast(title: string, startedAt: string, kind: "text" | "audio", durationMs: number, engine: string, lines: { startMs: number; endMs: number; text: string; speaker?: string | null; me?: boolean }[]): Promise<string> {
    const t0 = Date.parse(startedAt);
    if (Number.isNaN(t0)) throw new Error("会議の日時が正しくありません");
    const id = ulid();
    const now = new Date().toISOString();
    const doc: MeetingDoc = {
      v: 1,
      meeting: { id, title: title.trim() || "取り込んだ会議", meetingUrl: null, startedAt: new Date(t0).toISOString(), endedAt: new Date(t0 + durationMs).toISOString(), status: "ended" },
      runs: [],
      utterances: lines.map((l) => ({
        id: ulid(), speaker: l.me ? "me" : "browser", ...(l.speaker && !l.me ? { speakerName: l.speaker } : {}),
        startMs: l.startMs, endMs: Math.max(l.endMs, l.startMs + 1), text: l.text.trim(), engine, finalizedAt: now, revision: 0, hiddenReason: null,
      })),
      revisions: [],
      gaps: [],
      bot: null,
      imported: { at: now, kind },
    };
    await mutate(id, (x) => x, { create: doc });
    return id;
  }

  async function stopLive(meetingId: string) {
    const l = live;
    if (!l || l.meetingId !== meetingId) return;
    l.run.status = "stopping";
    emitRun(l);
    const rec = await l.cap.stop();
    for (const k of silenceWatches.get(meetingId)?.active() ?? []) silenceNotice(meetingId, k, false);
    silenceWatches.delete(meetingId);
    const m = docs.get(meetingId)?.doc.meeting;
    l.run.status = "stopped";
    l.run.stoppedMs = m ? Math.max(0, Date.now() - Date.parse(m.startedAt)) : null;
    for (const t of l.run.tracks) if (t.status === "running") t.status = "stopped";
    l.runDirty = true;
    clearInterval(l.flushTimer);
    await flushLive();
    emitRun(l);
    live = null;
    window.removeEventListener("beforeunload", beforeUnload);
    if (rec) void uploadRecording(meetingId, l.runId, rec);
  }

  /** 録った音声をサーバーに置き、会議の「音声」にする（まだ音声も録画もなければ） */
  async function uploadRecording(meetingId: string, runId: string, rec: Recording) {
    uploading++;
    window.addEventListener("beforeunload", beforeUnload);
    try {
      await uploadRecordingInner(meetingId, runId, rec);
    } finally {
      uploading--;
      if (!live && !pendingRecs.size && uploading === 0) window.removeEventListener("beforeunload", beforeUnload);
    }
  }
  let uploading = 0;
  async function uploadRecordingInner(meetingId: string, runId: string, rec: Recording) {
    const file = `rec-${runId}.${rec.ext}`;
    const t = token();
    let lastErr = "";
    for (let i = 0; i < 4; i++) {
      try {
        const r = await fetch(`/v1/files/meetings/${encodeURIComponent(meetingId)}/${file}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${t}`, "Content-Type": rec.blob.type || "application/octet-stream" },
          body: rec.blob,
        });
        if (r.ok) {
          await mutate(meetingId, (d) => {
            if (!d.audio && !d.video) d.audio = { file, status: "ready" } satisfies MediaRef;
            return d;
          });
          emit("meeting_changed", { meetingId });
          clearNotice("upload_recording");
          return;
        }
        const data = (await r.json().catch(() => null)) as { message?: string } | null;
        lastErr = data?.message ?? `サーバー ${r.status}`;
        if (r.status === 413 || r.status === 401 || r.status === 403) break;
      } catch {
        lastErr = "サーバーにつながりません";
      }
      await new Promise((res) => setTimeout(res, 2000 * 2 ** i));
    }
    pendingRecs.set(meetingId, { runId, rec });
    raise("upload_recording", "upload", meetingId, "録音を保存できませんでした", `字幕は保存しています。音声をサーバーに送れませんでした（${lastErr}）。このページを閉じる前に「再試行」を押してください。`, [["retry_upload", "再試行"], ["dismiss", "閉じる"]]);
  }
  const pendingRecs = new Map<string, { runId: string; rec: Recording }>();

  /** いまこのタブで文字起こし中の会議 */
  const liveMeeting = () => live?.meetingId ?? null;

  // ---- ブラウザから呼んだボットの見張り ----
  const watching = new Set<string>();
  async function checkBots() {
    for (const c of docs.values()) {
      const b = c.doc.bot;
      if (!b?.botId || (TERMINAL.includes(b.status as BotState) && !(b.status === "done" && !b.file))) continue;
      if (watching.has(b.botId)) continue;
      watching.add(b.botId);
      try {
        let sb: ServerBot;
        try {
          sb = await http<ServerBot>("GET", `/v1/bots/${encodeURIComponent(b.botId)}`);
        } catch (e) {
          if (e instanceof HttpErr && e.status === 404) continue; // ほかの端末（Mac）が呼んだボット
          throw e;
        }
        let file: string | null = b.file;
        let video: string | null = null;
        let note: string | null = null;
        if (sb.status === "done" && sb.audioReady && !file) {
          try {
            // 録画をまだ作っている途中なら 409（次の回にもう一度）
            const a = await http<{ file: string; video?: string | null }>("POST", `/v1/bots/${encodeURIComponent(sb.id)}/archive`);
            file = a.file;
            video = a.video ?? null;
          } catch (e) {
            if (e instanceof HttpErr && e.code === "files_not_configured") note = "録音は Recall に残っています（サーバーに R2 を設定すると保存できます）";
            else if (e instanceof HttpErr && e.status === 410) note = "録音はすでに削除されています";
            else throw e;
          }
        }
        const offset = sb.recordingStartedAt ? Date.parse(sb.recordingStartedAt) - Date.parse(c.doc.meeting.startedAt) : null;
        const changed = sb.status !== b.status || sb.error !== b.error || file !== b.file || sb.recordingStartedAt !== b.recordingStartedUtc;
        if (changed) {
          const doc = await mutate(c.id, (d) => {
            if (!d.bot || d.bot.botId !== sb.id) return null;
            d.bot = { ...d.bot, status: sb.status, error: sb.error ?? note, file, recordingStartedUtc: sb.recordingStartedAt, recordingOffsetMs: offset };
            if (video && !d.video) d.video = { file: video, status: "ready" } satisfies MediaRef;
            // ブラウザで作った会議（文字起こしなし）は、ボットが終われば会議も終わり
            if ((sb.status === "done" || sb.status === "failed") && d.runs.length === 0 && d.meeting.status === "active") {
              d.meeting.status = "ended";
              d.meeting.endedAt = nowIso();
            }
            return d;
          });
          if (doc) emit("bot_state", { meetingId: c.id, bot: toBot(doc.bot, await botAudio(doc)) });
        }
      } catch {
        /* 次の回にまた確かめる */
      } finally {
        watching.delete(b.botId);
      }
    }
  }

  // 定期的に：15 秒ごとに同期、5 秒ごとにボット
  let timers: number[] = [];
  let unknownAt = 0;
  /** 17.105 ほかの端末で記録中の会議の字幕のうち、ここに届かなかったものを取り込む */
  async function refreshLive(id: string) {
    if (!token() || live?.meetingId === id || !docs.has(id)) return;
    const { utterances } = await http<{ utterances: Utterance[] }>("GET", `/v1/live/${encodeURIComponent(id)}`);
    const have = new Map((docs.get(id)?.doc.utterances ?? []).map((u) => [u.id, u.revision]));
    for (const u of utterances) if ((have.get(u.id) ?? -1) < u.revision) applyLive({ meetingId: id, kind: "utterance", data: u });
  }
  /** ほかの端末から届いた変化を、手元の会議に取り込む（サーバーへは送らない。同期で追いつく） */
  function applyLive(v: { meetingId: string; kind: string; data: any; device?: string }) {
    if (v.device === deviceId) return;
    const c = docs.get(v.meetingId);
    if (!c) {
      // ほかの端末で始まったばかりの会議：次の同期を待たずに取りに行く
      if (v.data?.status !== "ended" && Date.now() - unknownAt > 5000) {
        unknownAt = Date.now();
        void sync(true).catch(() => {});
      }
      return;
    }
    const id = v.meetingId;
    const d = c.doc;
    const remote = <T extends object>(p: T) => ({ ...p, _remote: true }) as T;
    applyingRemote = true;
    try {
      switch (v.kind) {
        case "utterance": {
          // 自分が記録している会議には取り込まない
          if (live?.meetingId === id) return;
          const u = v.data as Utterance & { speakerName?: string | null };
          const du: DocUtterance = { id: u.id, speaker: u.speaker, startMs: u.startMs, endMs: u.endMs, text: u.text, engine: u.engine, finalizedAt: u.finalizedAt, revision: u.revision, hiddenReason: u.hidden ? "echo" : null, speakerName: u.speakerName ?? null };
          const i = d.utterances.findIndex((x) => x.id === du.id);
          // 遅れて届いた、直す前・隠す前の字幕（隠しても revision は上がらない）
          const old = d.utterances[i];
          if (old && (old.revision > du.revision || (old.revision === du.revision && old.hiddenReason && !du.hiddenReason))) return;
          if (i >= 0) d.utterances[i] = { ...d.utterances[i], ...du };
          else d.utterances.push(du);
          emit("utterance", remote(toUtterance(id, du)));
          break;
        }
        case "extra": {
          const key = String(v.data?.key ?? "");
          if (![...LIVE_EXTRA, "issues", "captures"].includes(key)) return;
          d[key] = v.data.value ?? undefined;
          if (key === "issues" && v.data.value) emit("issues_changed", remote({ meetingId: id, issues: v.data.value }));
          if (key === "captures") emit("captures_changed", remote({ meetingId: id, captures: v.data.value ?? [] }));
          if (key === "highlights") emit("highlights_changed", remote({ meetingId: id, highlights: v.data.value ?? [] }));
          emit("extra_changed", remote({ meetingId: id, key, value: v.data.value }));
          if (!["notes", "issues", "captures", "highlights"].includes(key)) emit("meeting_changed", { meetingId: id });
          break;
        }
        case "title":
          if (typeof v.data?.title === "string") d.meeting.title = v.data.title;
          emit("meeting_changed", { meetingId: id });
          break;
        case "status":
          if (v.data?.status === "ended" && live?.meetingId !== id) {
            d.meeting.status = "ended";
            d.meeting.endedAt = v.data.endedAt ?? nowIso();
            // 記録していた回も終わったことにする（会議中の画面から詳細へ移るため）
            for (const r of d.runs) if (!["stopped", "failed"].includes(r.status)) r.status = "stopped";
            emit("meeting_changed", { meetingId: id });
          }
          break;
        case "run": {
          const r = v.data as TranscriptionRun;
          if (r?.id) {
            const i = d.runs.findIndex((x) => x.id === r.id);
            const st = r.state === "running" || r.state === "degraded" || r.state === "reconnecting" || r.state === "starting" || r.state === "stopping" ? r.state : "stopped";
            if (i >= 0) d.runs[i] = { ...d.runs[i], status: st };
            else d.runs.push({ id: r.id, engine: r.engine, startedMs: r.startedMs, stoppedMs: r.stoppedMs, status: st, tracks: [] });
            emit("run_state", remote({ meetingId: id, run: r }));
          }
          break;
        }
        case "speaking":
          emit("speaking", remote({ meetingId: id, speaker: v.data?.speaker, active: !!v.data?.active }));
          break;
      }
      docs.set(id, { ...c, doc: d });
    } finally {
      applyingRemote = false;
    }
  }

  // ほかの端末からの知らせ（WebSocket）。ブラウザはヘッダーを付けられないので、サブプロトコルでトークンを渡す
  let ws: WebSocket | null = null;
  let wsRetry = 1000;
  let wsOpened = false;
  function connectEvents() {
    const t = token();
    if (!t || ws) return;
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/events`;
    let sock: WebSocket;
    try {
      sock = new WebSocket(url, ["myrec", t]);
    } catch {
      return;
    }
    ws = sock;
    sock.onopen = () => {
      // つなぎ直したとき：切れていたあいだの変化を取り込む
      if (wsOpened) void sync(true).catch(() => {});
      wsOpened = true;
      wsRetry = 1000;
    };
    sock.onmessage = (m) => {
      try {
        const v = JSON.parse(String(m.data));
        if (v?.type === "live") applyLive(v);
      } catch {
        /* 壊れた知らせは捨てる */
      }
    };
    sock.onclose = () => {
      ws = null;
      if (!token()) return;
      window.setTimeout(connectEvents, wsRetry);
      wsRetry = Math.min(30_000, wsRetry * 2);
    };
  }

  function startTimers() {
    connectEvents();
    if (timers.length) return;
    timers = [
      window.setInterval(() => void sync(true).catch(() => {}), 15_000),
      window.setInterval(() => void checkBots(), 5_000),
    ];
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void sync(true).catch(() => {});
    });
  }

  const prepQuery = (keys: unknown) => (Array.isArray(keys) ? keys : [keys]).filter((k) => typeof k === "string" && k).map((k) => `key=${encodeURIComponent(k as string)}`).join("&");
  const prepFileUrl = async (fileId: unknown) => {
    if (typeof fileId !== "string" || !/^[A-Za-z0-9_-]{8,40}$/.test(fileId)) throw new Error("資料 ID が正しくありません");
    const { url } = await http<{ url: string }>("POST", `/v1/prep-files/${fileId}/url`);
    // 本人の資料を開く相対 URL だけを受け取る。外部の URL は使わない。
    if (typeof url !== "string" || /^\/v1\/files\/preps\/[A-Za-z0-9_-]{1,64}\/([A-Za-z0-9_-]{8,40})\?[^\s#]+$/.exec(url)?.[1] !== fileId) {
      throw new Error("資料の URL が正しくありません");
    }
    return url;
  };
  const localSettings = () => handlers.__local_settings({}) as Settings;
  /** 予定に書いておいた議題・前提・資料を会議に足す。会議の側に書いた分は消さない */
  async function copyEventPrep(id: string, e: StartEvent) {
    await settlePreps(8000); // 書いてすぐ始めたときの、最後の入力まで写す
    const p = await http<EventPrepData>("GET", `/v1/event-prep?${prepQuery(prepKeys({ id: e.id, uid: e.uid, start: e.start }).read)}`);
    if (!p.agenda?.trim() && !p.premises?.trim() && !p.files?.length) return;
    const doc = await mutate(id, (d) => ({ ...d, prep: mergePrep(d.prep as MeetingPrep | undefined, p) }));
    if (doc) emit("extra_changed", { meetingId: id, key: "prep", value: doc.prep, fromEvent: p });
  }
  const handlers: Record<string, (a: Record<string, unknown>) => unknown> = {
    // 17.37 予定の議題・前提と資料（サーバー）
    event_prep: ({ keys }) => http("GET", `/v1/event-prep?${prepQuery(keys)}`),
    set_event_prep: ({ key, prep, start }) => {
      const p = (prep ?? {}) as { agenda?: string; premises?: string };
      return http("PUT", `/v1/event-prep?${prepQuery(key)}`, { agenda: p.agenda ?? "", premises: p.premises ?? "", start: start ?? null });
    },
    prep_file_add: async ({ key, name, data, ai }) => {
      const t = token();
      if (!t) throw new HttpErr(401, "unauthorized", "ログインしてください");
      const bin = Uint8Array.from(atob(String(data)), (c) => c.charCodeAt(0));
      const r = await fetch(`/v1/event-prep/files?${prepQuery(key)}&name=${encodeURIComponent(String(name))}${ai === false ? "&ai=false" : ""}`, { method: "POST", headers: { Authorization: `Bearer ${t}` }, body: bin });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new HttpErr(r.status, j?.error ?? "error", j?.message ?? `サーバー ${r.status}`);
      return j;
    },
    prep_file_ai: ({ key, fileId, ai }) => http("PATCH", `/v1/event-prep/files/${encodeURIComponent(String(fileId))}?${prepQuery(key)}`, { ai: ai !== false }),
    prep_file_remove: ({ key, fileId }) => http("DELETE", `/v1/event-prep/files/${encodeURIComponent(String(fileId))}?${prepQuery(key)}`),
    open_external: ({ url }) => {
      window.open(String(url), "_blank", "noopener");
    },
    prep_file_url: ({ fileId }) => prepFileUrl(fileId),
    prep_file_open: async ({ fileId }) => {
      const w = window.open("about:blank", "_blank");
      const url = await prepFileUrl(fileId);
      if (w) w.location.href = url;
      else window.open(url, "_blank", "noopener");
    },
    list_meetings: async ({ query }) => {
      await ensureLoaded();
      startTimers();
      if (!sweepDone) {
        sweepDone = true;
        window.setTimeout(() => void nameUnnamed(), 3000);
        window.setTimeout(() => void seedVocabulary(), 6000);
      }
      const ts = terms(String(query ?? ""));
      // JSON は文字の値だけを集める（項目名では一致させない）
      const leaves = (v: unknown, out: string[]) => {
        if (typeof v === "string") out.push(v);
        else if (Array.isArray(v)) v.forEach((x) => leaves(x, out));
        else if (v && typeof v === "object") Object.values(v).forEach((x) => leaves(x, out));
      };
      return [...docs.values()]
        .filter((c) => {
          if (!ts.length) return true;
          // 言葉ごとに、会議名・参加者（名前とメール）・主催者・メモ・要約・話者名・発言のどこかにあればよい。どの言葉も含む会議だけ
          const d = c.doc as typeof c.doc & Record<string, unknown>;
          const parts: string[] = [d.meeting.title];
          for (const k of ["participants", "organizer", "notes", "summary", "summaryData", "minutes"]) leaves(d[k], parts);
          parts.push(...d.utterances.map((u) => u.speakerName ?? ""));
          const hay = norm(parts.join("\n"));
          const said = norm(d.utterances.filter((u) => !u.hiddenReason).map((u) => u.text).join("\n"));
          return ts.every((t) => hay.includes(t) || said.includes(t));
        })
        .map(summary)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    },
    get_meeting: async ({ id }): Promise<MeetingDetail> => {
      await ensureLoaded();
      startTimers();
      const doc = getDoc(String(id));
      const m = doc.meeting;
      // 録音は始まったが、まだクラウドに保存できていない回も出す（止める操作ができるように）
      const runs = live?.meetingId === m.id && !doc.runs.some((r) => r.id === live!.runId) ? [...doc.runs, live.run] : doc.runs;
      return {
        meeting: { id: m.id, title: m.title, meetingUrl: m.meetingUrl, startedAt: m.startedAt, endedAt: m.endedAt, status: (m.status as Meeting["status"]) ?? "ended" },
        utterances: allUtts(m.id).map((u) => toUtterance(m.id, u)),
        runs: await withTrackAudio(doc, runs.map((r) => (live && live.meetingId === m.id && r.id === live.runId ? toRun(live.run) : toRun(r)))),
        bot: toBot(doc.bot, await botAudio(doc)),
        gaps: doc.gaps,
        extra: docExtra(doc),
        speakerNames: Object.fromEntries(allUtts(m.id).filter((u) => u.speakerName).map((u) => [u.id, u.speakerName as string])),
      };
    },
    create_meeting: async ({ title, meetingUrl }): Promise<Meeting> => {
      await ensureLoaded();
      const id = ulid();
      const d = new Date();
      const t = String(title ?? "").trim() || `${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())} の会議`;
      const url = String(meetingUrl ?? "").trim() || null;
      const doc: MeetingDoc = {
        v: 1,
        meeting: { id, title: t, meetingUrl: url, startedAt: d.toISOString(), endedAt: null, status: "active" },
        runs: [],
        utterances: [],
        revisions: [],
        gaps: [],
        bot: null,
      };
      await mutate(id, (x) => x, { create: doc });
      return { id, title: t, meetingUrl: url, startedAt: doc.meeting.startedAt, endedAt: null, status: "active" };
    },
    // 17.90 取り込み：終わった会議として作る（Mac の core/import.rs と同じ形）
    import_transcript: async ({ title, startedAt, lines }) => {
      await ensureLoaded();
      const us = (lines as { startMs: number; endMs: number; text: string; speaker: string | null; me: boolean }[]).filter((l) => l.text.trim());
      if (!us.length) throw new Error("取り込める発言がありません");
      if (us.length > 20_000) throw new Error("発言が多すぎます（20000 件まで）");
      return createPast(String(title ?? ""), String(startedAt), "text", Math.max(...us.map((l) => l.endMs)), "import", us);
    },
    import_audio: async ({ file, ext, title, startedAt, onProgress, signal }) => {
      await ensureLoaded();
      const f = file as File;
      const t = token();
      if (!t) throw new Error("ログインしてください");
      uploading++; // 途中で閉じようとしたら確かめる
      window.addEventListener("beforeunload", beforeUnload);
      try {
        const r = await transcribeFile(f, t, onProgress as (label: string, rate: number) => void, signal as AbortSignal);
        const id = await createPast(String(title ?? ""), String(startedAt), "audio", r.durationMs, "openai", r.lines);
        void uploadRecording(id, "import", { blob: f, ext: String(ext || "bin") });
        return id;
      } finally {
        uploading--;
        if (!live && !pendingRecs.size && uploading === 0) window.removeEventListener("beforeunload", beforeUnload);
      }
    },
    call_bot: async ({ meetingId, meetingUrl }): Promise<BotSession> => {
      const id = String(meetingId);
      const url = String(meetingUrl ?? "").trim();
      if (!/^https?:\/\//.test(url)) throw new Error("会議 URL を入力してください（https:// から始まる URL）");
      const cur = getDoc(id);
      if (cur.bot && !TERMINAL.includes(cur.bot.status as BotState)) throw new Error("この会議にはすでに録音ボットがいます");
      const botName = (() => {
        try {
          return localStorage.getItem(BOT_NAME_KEY) || "myrec 録音";
        } catch {
          return "myrec 録音";
        }
      })();
      const sb = await http<ServerBot>("POST", "/v1/bots", { meetingId: id, meetingUrl: url, botName, chatMessage: "この会議は myrec で録音されています" });
      const doc = await mutate(id, (d) => {
        d.meeting.meetingUrl = url;
        if (d.meeting.status !== "active") {
          d.meeting.status = "active";
          d.meeting.endedAt = null;
        }
        d.bot = { botId: sb.id, status: sb.status, events: "[]", recordingStartedUtc: null, recordingOffsetMs: null, error: sb.error, file: null };
        return d;
      });
      const bot = toBot(doc!.bot, null);
      emit("bot_state", { meetingId: id, bot });
      void checkBots();
      return bot;
    },
    leave_bot: async ({ meetingId }) => {
      const b = getDoc(String(meetingId)).bot;
      if (!b?.botId) return;
      try {
        await http("POST", `/v1/bots/${encodeURIComponent(b.botId)}/leave`);
      } catch (e) {
        if (e instanceof HttpErr && e.status === 404) throw new Error("このボットは Mac アプリから呼ばれたため、ブラウザからは操作できません");
        throw e;
      }
      void checkBots();
    },
    start_transcription: ({ meetingId }) => startLive(String(meetingId)),
    stop_transcription: ({ meetingId }) => stopLive(String(meetingId)),
    web_live_meeting: () => liveMeeting(),
    refresh_live: ({ meetingId }) => refreshLive(String(meetingId)),
    // 17.105 予定から記録を始める（Mac の core.rs の start_from_event と同じ）
    start_from_event: async ({ eventId, transcribe, bot, event }): Promise<Meeting> => {
      await ensureLoaded();
      const e = event as StartEvent | null;
      if (!e || e.id !== eventId) throw new Error("予定が見つかりません。カレンダーを読み直してください");
      if (bot && !e.url) throw new Error("この予定には会議URLがありません");
      // 同じ予定（同じ回）の会議が進行中なら、作り直さずにそれを使う
      const same = (d: MeetingDoc) => {
        const l = d.calendarEvent as CalendarLink | undefined;
        return d.meeting.status === "active" && !!l && !l.detached && (l.id === e.id || (!!e.uid && l.uid === e.uid)) && Date.parse(l.start ?? "") === Date.parse(e.start);
      };
      const found = [...docs.values()].find((c) => same(c.doc))?.doc;
      if (transcribe && live && live.meetingId !== found?.meeting.id) throw new Error("ほかの会議で文字起こし中です。先に止めてください");
      let doc = found;
      if (!doc) {
        const id = ulid();
        const people = (e.attendees ?? []).map((a) => ({ name: a.name, email: a.email ?? null }));
        const link: CalendarLink = { id: e.id, uid: e.uid ?? null, calendarId: e.calendarId ?? null, title: e.title, start: e.start, end: e.end };
        doc = {
          v: 1,
          meeting: { id, title: e.title.trim() || "無題の会議", meetingUrl: e.url ?? null, startedAt: nowIso(), endedAt: null, status: "active" },
          runs: [], utterances: [], revisions: [], gaps: [], bot: null,
          calendarEvent: link,
          ...(people.length ? { participants: people } : {}),
        };
        await mutate(id, (x) => x, { create: doc });
      }
      const m = doc.meeting;
      const last = doc.runs[doc.runs.length - 1];
      const elsewhere = live?.meetingId !== m.id && !!last && ["starting", "running", "degraded", "reconnecting", "stopping"].includes(last.status);
      if (transcribe && live?.meetingId !== m.id && !elsewhere) {
        try {
          await startLive(m.id);
        } catch (err) {
          // 共有するタブの選択をやめた・マイクを使えなかった：ここで作った空の会議を「会議中」のまま残さない
          if (live?.meetingId !== m.id) {
            if (!found) await mutate(m.id, (d) => d, { deleted: true }).catch(() => {});
            throw err;
          }
          // 録音は始まっていて、クラウドへの保存だけ失敗した：会議を開き、次の回（15 秒ごと）に送り直す
          emitRun(live);
        }
      }
      if (bot && (!doc.bot || TERMINAL.includes(doc.bot.status as BotState))) {
        // 呼べなかったときも会議は開く（Mac と同じ）。その画面で呼び直すか、会議を終えられる
        await Promise.resolve(handlers.call_bot({ meetingId: m.id, meetingUrl: e.url })).catch((err) => raise(`bot_failed:${m.id}`, "bot_failed", m.id, "録音ボットを呼べませんでした", (err as Error).message, [["dismiss", "閉じる"]]));
      }
      // 議題・前提の写しは録音を始めたあと（通信を待って出だしを取りこぼさないように）
      void copyEventPrep(m.id, e).catch((err) => raise(`prep_copy:${m.id}`, "upload", m.id, "予定の議題・前提を会議に入れられませんでした", (err as Error).message, [["dismiss", "閉じる"]]));
      return { id: m.id, title: m.title, meetingUrl: m.meetingUrl, startedAt: m.startedAt, endedAt: null, status: "active" };
    },
    list_inputs: async () => {
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        return devs.filter((d) => d.kind === "audioinput" && d.deviceId !== "default" && d.deviceId !== "communications").map((d, i) => ({ uid: d.deviceId, name: d.label || `マイク ${i + 1}`, default: i === 0 }));
      } catch {
        return [];
      }
    },
    end_meeting: async ({ meetingId }) => {
      const id = String(meetingId);
      const here = liveMeeting() === id;
      await stopLive(id);
      const b = getDoc(id).bot;
      if (b?.botId && !TERMINAL.includes(b.status as BotState) && b.status !== "ingesting") await Promise.resolve(handlers.leave_bot({ meetingId: id })).catch(() => {});
      await mutate(id, (d) => {
        if (d.meeting.status !== "active") return null;
        closeMeeting(d, here, nowIso());
        return d;
      });
      // 17.5：設定でオンなら、字幕と参加者から会議名を付ける（自分で付けた名前は変えない）
      if (autoTitleOn()) void nameMeeting(id, false).catch((e) => titleFailed(id, e));
      // 17.7：論点整理モードなら議事メモにする
      if (getDoc(id).issueMode)
        void makeMinutes(id)
          .catch((e) => raise(`minutes_failed:${id}`, "minutes_failed", id, "議事メモを作れませんでした", `${e instanceof Error ? e.message : String(e)}。会議の「議事メモ」から作り直せます。`, [["retry_minutes", "もう一度"], ["dismiss", "閉じる"]]))
          .finally(() => issueRuns.delete(id));
    },
    share_tab: () => shareTab(),
    share_link: async ({ meetingId, op }) => {
      const id = encodeURIComponent(String(meetingId));
      if (op === "create") await sync(true).catch(() => {});
      const r = await http<{ url: string | null }>(op === "create" ? "POST" : op === "revoke" ? "DELETE" : "GET", `/v1/shares/${id}`, op === "create" ? {} : undefined);
      return r.url;
    },
    // 17.69 会社・人のマスタ
    directory: ({ method, path, body }) => http(String(method), String(path), body ?? undefined),
    booking_link: async ({ op, settings }) => {
      const r = await http<{ link: Record<string, unknown> | null; problem?: string | null }>(op === "save" ? "POST" : op === "revoke" ? "DELETE" : "GET", "/v1/booking", op === "save" ? settings ?? {} : undefined);
      return r.link ? { ...r.link, problem: r.problem ?? null } : null;
    },
    set_mic_muted: ({ meetingId, on }) => {
      if (!live || live.meetingId !== String(meetingId)) throw new Error("この会議は文字起こし中ではありません");
      live.cap.setMicMuted(!!on);
      if (on) clearNotice(`silence_mic:${meetingId}`);
      emit("mic_muted", { meetingId: String(meetingId), muted: !!on });
    },
    mic_muted: () => !!live?.cap.micMuted,
    pick_capture_surface: () => pickCaptureSurface(),
    capture_now: ({ meetingId }) => captureNow(String(meetingId)),
    delete_capture: async ({ meetingId, captureId }) => {
      const id = String(meetingId);
      const all = (d: MeetingDoc) => (Array.isArray(d.captures) ? (d.captures as CaptureItem[]) : []);
      const item = all(getDoc(id)).find((c) => c.id === captureId);
      if (!item) return;
      // クラウドから消せたときだけ、一覧から外す（消えたように見えて残るのを防ぐ）
      if (item.uploaded) await http("DELETE", `/v1/files/meetings/${encodeURIComponent(id)}/${encodeURIComponent(item.file)}`);
      await mutate(id, (d) => {
        d.captures = all(d).filter((c) => c.id !== captureId);
        return d;
      });
      const key = `${id}/${item.file}`;
      const local = capBlobs.get(key);
      if (local) URL.revokeObjectURL(local);
      capBlobs.delete(key);
      emit("captures_changed", { meetingId: id, captures: all(getDoc(id)), removed: String(captureId) });
    },
    capture_src: async ({ meetingId, file }) => {
      const key = `${String(meetingId)}/${String(file)}`;
      const local = capBlobs.get(key);
      if (local) return { url: local };
      const u = await handlers.media_url({ meetingId, media: { file: String(file) } });
      return u ? { url: u as string } : null;
    },
    set_issue_mode: async ({ meetingId, on }) => {
      const id = String(meetingId);
      await mutate(id, (d) => {
        d.issueMode = !!on;
        return d;
      });
      emit("meeting_changed", { meetingId: id });
      if (on && live?.meetingId === id) void updateIssues(id, true).catch(() => {});
    },
    refresh_issues: ({ meetingId }) => updateIssues(String(meetingId), true),
    run_assist: ({ meetingId, mode }) => runAssist(String(meetingId), mode as AssistMode | undefined),
    make_minutes: ({ meetingId }) => makeMinutes(String(meetingId)),
    rename_meeting: async ({ meetingId, title }) => {
      const t = String(title ?? "").trim();
      if (!t) throw new Error("会議名を入力してください");
      await mutate(String(meetingId), (d) => {
        if (d.meeting.title === t && d.titleSource === "user") return null;
        d.meeting.title = t;
        d.titleSource = "user"; // 自分で付けた名前は、AI の名前付け（17.5）で上書きしない
        return d;
      });
    },
    delete_meeting: async ({ meetingId }) => {
      await mutate(String(meetingId), (d) => d, { deleted: true });
    },
    update_utterance: async ({ id, text }): Promise<Utterance> => {
      const uid = String(id);
      const t = String(text ?? "").trim();
      if (!t) throw new Error("空にはできません");
      const owner = [...docs.values()].find((c) => c.doc.utterances.some((u) => u.id === uid));
      if (!owner) throw new Error("発言が見つかりません");
      const doc = await mutate(owner.id, (d) => {
        const u = d.utterances.find((x) => x.id === uid);
        if (!u || u.text === t) return null;
        if (!d.revisions.some((r) => r.utteranceId === uid && r.revision === u.revision)) {
          d.revisions.push({ utteranceId: uid, revision: u.revision, text: u.text, editedAt: nowIso() });
        }
        u.text = t;
        u.revision += 1;
        return d;
      });
      return toUtterance(owner.id, doc!.utterances.find((u) => u.id === uid)!);
    },
    export_meeting: ({ meetingId, format }) => exportDoc(getDoc(String(meetingId)), format as ExportFormat),
    get_settings: async (): Promise<Settings> => {
      // 17.41 ボットの名前はサーバーのユーザー設定（全端末で同じ）。読めないときは、この端末で覚えている名前
      try {
        const p = await http<{ botName: string | null }>("GET", "/v1/prefs");
        if (p.botName) localStorage.setItem(BOT_NAME_KEY, p.botName);
      } catch {
        /* */
      }
      return localSettings();
    },
    save_settings: async ({ settings }) => {
      const s = settings as Settings;
      const name = s.botName.trim() || "myrec 録音";
      let prev: string | null = null;
      try {
        prev = localStorage.getItem(BOT_NAME_KEY);
        localStorage.setItem(BOT_NAME_KEY, name);
        if (s.micDeviceUid) localStorage.setItem("myrec.webMic", s.micDeviceUid);
        else localStorage.removeItem("myrec.webMic");
        localStorage.setItem(AUTO_TITLE_KEY, s.autoTitle === false ? "0" : "1");
      } catch {
        /* */
      }
      if (name !== prev) await http("PUT", "/v1/prefs", { botName: name });
      return localSettings();
    },
    __local_settings: (): Settings => ({
      micDeviceUid: (() => {
        try {
          return localStorage.getItem("myrec.webMic");
        } catch {
          return null;
        }
      })(),
      browser: "",
      voiceProcessing: false,
      defaultEngine: "openai",
      fallbackToOpenai: false,
      language: "ja-JP",
      openaiKeySet: false,
      botName: (() => {
        try {
          return localStorage.getItem(BOT_NAME_KEY) || "myrec 録音";
        } catch {
          return "myrec 録音";
        }
      })(),
      botChatMessage: true,
      serverUrl: location.origin,
      serverTokenSet: !!token(),
      keepLocalAudioDays: null,
      calendarEnabled: false,
      shortcutsEnabled: false,
      launchAtLogin: false,
      cloudSync: true,
      cloudSyncAudio: true,
      autoTitle: autoTitleOn(),
    }),
    get_usage: async (): Promise<Usage | null> => http<Usage>("GET", "/v1/usage"),
    test_server: async () => {
      try {
        const u = await http<Usage>("GET", "/v1/usage");
        return { ok: true, message: `接続できました（今月の録音ボット ${u.botMinutes} 分）` };
      } catch (e) {
        return { ok: false, message: (e as Error).message };
      }
    },
    get_sync_status: async (): Promise<SyncStatus> => {
      try {
        const st = await http<{ files: boolean }>("GET", "/v1/sync/stats");
        status = { ...status, filesAvailable: st.files };
      } catch {
        /* */
      }
      return { ...status };
    },
    sync_now: async () => {
      await sync();
      return { ...status };
    },
    // ---- 10章：音声の確認（ブラウザ版：マイクと共有したタブ。話すと文字になる） ----
    permissions: async (): Promise<Permissions> => {
      let mic: Permissions["mic"] = "unknown";
      try {
        const r = await navigator.permissions.query({ name: "microphone" as PermissionName });
        mic = r.state === "granted" ? "granted" : r.state === "denied" ? "denied" : "undetermined";
      } catch {
        /* Safari など */
      }
      return { mic, speech: "not_needed", systemAudio: "test" };
    },
    request_permission: async () => {
      try {
        const s2 = await navigator.mediaDevices.getUserMedia({ audio: true });
        s2.getTracks().forEach((t) => t.stop());
      } catch {
        /* 拒否 */
      }
      return handlers.permissions({});
    },
    start_audio_test: async () => {
      if (live) throw new Error("文字起こし中はテストできません");
      if (testCap) return;
      const t = token();
      if (!t) throw new Error("ログインしてください");
      const heard = { mic: 0, browser: 0 };
      testHeard = heard;
      testCap = new WebCapture({
        onText: (e) => emit("audio_test_text", { text: e.text, track: e.track }),
        onSpeaking: () => {},
        onLevels: (mic, browser) => {
          heard.mic = Math.max(heard.mic, mic);
          heard.browser = Math.max(heard.browser, browser);
          emit("audio_test", { mic, browser });
        },
        onTrack: (k, st, detail) => emit("audio_test_track", { track: k, state: st, detail }),
        onQueue: () => {},
        onFatal: (message) => emit("audio_test_text", { text: `（文字にできませんでした：${message}）`, track: "mic" }),
      });
      try {
        await testCap.start({ token: t, language: "ja", offsetMs: 0, tabAudio: getRecMode() === "online" });
      } catch (e) {
        testCap = null;
        throw e;
      }
    },
    stop_audio_test: async () => {
      const c = testCap;
      testCap = null;
      if (c) await c.stop(5000);
      return testHeard;
    },
    audio_test_transcribe: async () => {
      throw new Error("ブラウザ版では、話すと自動で文字になります");
    },
    open_privacy: () => undefined,
    // 17.5：会議名を AI で付け直す（ボタン）。自分で付けた名前でも付け直す
    name_meeting: ({ meetingId }) => nameMeeting(String(meetingId), true),
    // 17.12：すべての会議に質問する（サーバーが同期した会議から選んで読む）
    ask_all: ({ question, history }) => http("POST", "/v1/ask-all", { question: String(question ?? ""), history: Array.isArray(history) ? history : [], tzOffsetMin: -new Date().getTimezoneOffset() }),
    ask_meeting: ({ meetingId, question, memo }) => askMeeting(String(meetingId), String(question ?? ""), memo === true),
    // 15章：要約。字幕・メモ・印をサーバーに送り、返ってきた要約を会議の文書に入れる
    summarize_meeting: async ({ meetingId }) => {
      const id = String(meetingId);
      const doc = getDoc(id);
      const utterances = doc.utterances
        .filter((u) => !u.hiddenReason && u.text.trim())
        .map((u) => ({ ms: u.startMs, speaker: u.speakerName ?? (u.speaker === "me" ? "自分" : "相手"), text: u.text }));
      if (!utterances.length) throw new Error("字幕がないため、要約を作れません");
      const r = await http<{ summary: SummaryData; text: string }>("POST", "/v1/summarize", {
        title: doc.meeting.title,
        language: "ja",
        startedAt: doc.meeting.startedAt,
        utterances,
        notes: aiNotes(doc),
      prepFiles: aiPrepFiles(doc),
        highlights: Array.isArray(doc.highlights) ? doc.highlights : [],
        keepTodos: (doc.summaryData as SummaryData | undefined)?.todos,
      });
      await mutate(id, (d) => {
        d.summary = r.text;
        d.summaryData = r.summary;
        return d;
      });
      emit("meeting_changed", { meetingId: id });
      return r.summary;
    },
    // 15章：単語登録（サーバーに置く。Mac アプリ・iPhone と同じ一覧）
    get_vocabulary: async () => (await http<{ terms: string[] }>("GET", "/v1/vocabulary")).terms,
    save_vocabulary: async ({ terms }) => (await http<{ terms: string[] }>("PUT", "/v1/vocabulary", { terms })).terms,
    suggest_vocabulary: async () => {
      await flushLive();
      return http<{ terms: { term: string; reason: string }[]; meetings: number }>("POST", "/v1/vocabulary/suggest", {});
    },
    // 17.2：話者名を直す。同じ話者・同じ今の名前の発言すべてに付ける（to が空なら外す）
    rename_speaker: async ({ meetingId, speaker, from, to }) => {
      const id = String(meetingId);
      const f = (from as string | null) || null;
      const t = String(to ?? "").trim();
      if (t.length > 60) throw new Error("名前が長すぎます（60文字まで）");
      let n = 0;
      await mutate(id, (d) => {
        for (const u of d.utterances) {
          if (u.speaker !== speaker || (u.speakerName || null) !== f) continue;
          if (t) u.speakerName = t;
          else delete u.speakerName;
          n++;
        }
        return d;
      });
      emit("meeting_changed", { meetingId: id });
      return n;
    },
    set_meeting_extra: async ({ meetingId, key, value }) => {
      const k = String(key);
      if (k !== "notes" && k !== "highlights" && k !== "participants" && k !== "prep" && k !== "calendarEvent" && k !== "assistMode" && k !== "summary" && k !== "summaryData" && k !== "minutes") throw new Error("この項目は書き換えられません");
      await mutate(String(meetingId), (d) => {
        if (value === null || value === undefined || value === "") delete d[k];
        else d[k] = value;
        return d;
      });
    },
    media_url: async ({ meetingId, media }) => {
      const r = media as MediaRef;
      if (r?.url) return r.url;
      if (!r?.file) return null;
      const key = `meetings/${String(meetingId)}/${r.file}`;
      const hit = audioUrls.get(key);
      if (hit && hit.exp > Date.now() + 60_000) return hit.url;
      const s2 = await http<{ url: string; expiresAt: string }>("POST", "/v1/files-sign", { key });
      audioUrls.set(key, { url: s2.url, exp: Date.parse(s2.expiresAt) });
      return s2.url;
    },
    // 17.17 Google と直接つないだカレンダー（ブラウザ版は Mac の「カレンダー」がないので、Google だけ）
    list_calendars: async () => {
      const a = await http<{ accounts: { id: string; email: string; broken: string | null }[]; configured: boolean }>("GET", "/v1/google/accounts");
      const g = a.accounts.length ? await http<{ calendars: unknown[]; errors: unknown[] }>("GET", "/v1/google/calendars") : { calendars: [], errors: [] };
      let primary: string | null = null;
      try {
        primary = localStorage.getItem("myrec.primaryCalendar");
      } catch {
        /* */
      }
      let accountOrder: string[] = [];
      try {
        accountOrder = JSON.parse(localStorage.getItem("myrec.accountOrder") ?? "[]");
      } catch {
        /* */
      }
      return { calendars: g.calendars, hidden: webHiddenCalendars(), primary, accountOrder, colors: webCalendarColors(), google: { accounts: a.accounts, errors: g.errors, configured: a.configured }, macReason: null };
    },
    list_events_range: async ({ start, end }) => {
      const a = await http<{ accounts: unknown[] }>("GET", "/v1/google/accounts");
      if (!a.accounts.length) return [];
      const r = await http<{ events: unknown[] }>("GET", `/v1/google/events?start=${encodeURIComponent(String(start))}&end=${encodeURIComponent(String(end))}`);
      return r.events;
    },
    // 書いたら画面に知らせて読み直させる（Mac のコアと同じ。知らせないと、ページを読み直すまで前のまま出ていた）
    save_event: async ({ event, sendUpdates, scope }) => {
      const r = (await http<{ event: unknown }>("POST", "/v1/google/events", { event, sendUpdates: sendUpdates ?? "none", scope: scope ?? "this" })).event;
      emit("calendar_changed", {} as Record<string, never>);
      return r;
    },
    delete_event: async ({ eventId, sendUpdates, scope }) => {
      await http("DELETE", `/v1/google/events?id=${encodeURIComponent(String(eventId))}&sendUpdates=${encodeURIComponent(String(sendUpdates ?? "none"))}&scope=${encodeURIComponent(String(scope ?? "this"))}`);
      emit("calendar_changed", {} as Record<string, never>);
    },
    rsvp_event: async ({ eventId, response }) => {
      const r = (await http<{ event: unknown }>("POST", "/v1/google/rsvp", { id: eventId, response })).event;
      emit("calendar_changed", {} as Record<string, never>);
      return r;
    },
    google_connect: async ({ loginHint }) => {
      const r = await http<{ url: string }>("POST", "/v1/google/connect", { loginHint: loginHint ?? null });
      if (!r.url.startsWith("https://accounts.google.com/")) throw new Error("つなぐページの URL が正しくありません");
      window.open(r.url, "_blank", "noopener");
    },
    google_disconnect: async ({ id }) => {
      await http("DELETE", `/v1/google/accounts/${encodeURIComponent(String(id))}`);
      emit("calendar_changed", {} as Record<string, never>);
    },
    set_event_color: () => {
      throw new Error("ブラウザ版では、Mac の予定の色は変えられません");
    },
    set_calendar_color: ({ id, color }) => {
      const v = webCalendarColors();
      const c = typeof color === "string" ? color.trim().toLowerCase() : "";
      if (c && !/^#[0-9a-f]{6}$/.test(c)) throw new Error(`色の形が正しくありません：${c}`);
      if (c) v[String(id)] = c;
      else delete v[String(id)];
      try {
        localStorage.setItem("myrec.calendarColors", JSON.stringify(v));
      } catch {
        /* 覚えられなくても続ける */
      }
      return v;
    },
    set_hidden_calendars: ({ ids }) => {
      const v = [...new Set((ids as string[]) ?? [])];
      try {
        localStorage.setItem("myrec.hiddenCalendars", JSON.stringify(v));
      } catch {
        /* 覚えられなくても続ける */
      }
      return v;
    },
    request_calendar_access: () => true,
    set_account_order: ({ ids }) => {
      try {
        localStorage.setItem("myrec.accountOrder", JSON.stringify(ids ?? []));
      } catch {
        /* */
      }
    },
    set_primary_calendar: ({ id }) => {
      try {
        if (id) localStorage.setItem("myrec.primaryCalendar", String(id));
        else localStorage.removeItem("myrec.primaryCalendar");
      } catch {
        /* */
      }
    },
    // 個人のキー。管理者のチーム設定や会議データの同期とは別に扱う。
    speechmatics_status: async (): Promise<SpeechmaticsStatus> => {
      const info = await http<SpeechmaticsKeyInfo>("GET", "/v1/speechmatics");
      if (typeof info?.configured !== "boolean") throw new Error("登録状況を確認できませんでした。");
      return {
        scope: "account", hasLocal: false, hasExisting: false, syncError: null, meetingId: null, active: false,
        configured: info.configured, updatedAt: info.updatedAt, verified: info.verified,
      };
    },
    set_speechmatics_key: async ({ key }) => {
      const info = await http<SpeechmaticsKeyInfo>("PUT", "/v1/speechmatics", { key });
      if (info?.configured !== (key !== null)) throw new Error("保存結果を確認できませんでした。");
    },
    test_speechmatics_key: () => http("POST", "/v1/speechmatics/test", {}),
    get_server_config: () => http("GET", "/v1/config"),
    save_server_config: ({ input }) => http("PUT", "/v1/config", input),
    test_recall: () => http("POST", "/v1/config/test"),
    test_server_openai: () => http("POST", "/v1/config/test-openai"),
    test_server_anthropic: () => http("POST", "/v1/config/test-anthropic"),
    list_notices: () => [...notices],
    notice_action: ({ noticeId, actionId }) => {
      const id = String(noticeId);
      clearNotice(id);
      if (actionId === "retry") live?.cap.resume();
      if (actionId === "share_tab") void shareTab().catch((e) => raise("track_failed_browser", "track_failed", live?.meetingId ?? null, "ブラウザ音声を取得できません", `${e instanceof Error ? e.message : String(e)}。もう一度選べます。`, [["share_tab", "会議のタブを選ぶ"], ["dismiss", "閉じる"]]));
      if (actionId === "retry_minutes") {
        const mid = id.replace(/^minutes_failed:/, "");
        void makeMinutes(mid).catch(() => {});
      }
      if (actionId === "retry_title") {
        const mid = notices.find((x) => x.id === id)?.meetingId ?? id.replace(/^title_failed:/, "");
        if (mid && mid !== "-") void nameMeeting(mid, true).catch((e) => titleFailed(mid, e));
        else void nameUnnamed();
      }
      if (actionId === "retry_upload") {
        for (const [mid, p] of pendingRecs) {
          pendingRecs.delete(mid);
          void uploadRecording(mid, p.runId, p.rec);
        }
      }
    },
    list_upcoming_events: () => [],
  };

  return {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      const h = handlers[cmd];
      if (!h) throw new Error("この操作は Mac アプリでだけ使えます");
      return (await h(args ?? {})) as T;
    },
    async listen<K extends EventName>(event: K, handler: (payload: EventMap[K]) => void): Promise<Unlisten> {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(handler as (p: unknown) => void);
      return () => set!.delete(handler as (p: unknown) => void);
    },
    audioSrc: (path) => path,
  };
}

/** トークンが使えるか確かめる（ログイン画面用） */
export async function checkToken(t: string): Promise<{ ok: boolean; message: string }> {
  try {
    const r = await fetch("/v1/usage", { headers: { Authorization: `Bearer ${t}` } });
    if (r.status === 401) return { ok: false, message: "トークンが正しくありません" };
    if (!r.ok) return { ok: false, message: `サーバー ${r.status}` };
    return { ok: true, message: "ok" };
  } catch {
    return { ok: false, message: "サーバーにつながりません" };
  }
}

/** パスワードでログインして、このブラウザ用のトークンを受け取る */
export async function loginWithPassword(email: string, password: string): Promise<{ token: string } | { error: string }> {
  try {
    const r = await fetch("/v1/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: email.trim() || undefined, password, name: "ブラウザ" }) });
    const data = await r.json().catch(() => null);
    if (r.ok && data?.token) return { token: data.token };
    return { error: data?.message ?? `サーバー ${r.status}` };
  } catch {
    return { error: "サーバーにつながりません" };
  }
}

/** ログアウト：このブラウザのトークンを使えなくし、控えも消す */
export async function clearWebData() {
  const t = token();
  if (t) await fetch("/v1/logout", { method: "POST", headers: { Authorization: `Bearer ${t}` } }).catch(() => {});
  setWebToken(null);
  try {
    indexedDB.deleteDatabase(DB_NAME);
  } catch {
    /* */
  }
}
