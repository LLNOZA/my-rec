// 17.38 ほかの AI から myrec に書き込む MCP の道具（CONTRACTS.md 17.38）。
// 「書き込みも許す」で発行した MCP 用のトークンだけが使える。予定は消せる（17.67。この回だけ。消したものは記録に残す）。
// 書いたことはすべて mcp_writes に残し、設定の「AI 連携（MCP）」で見られる。
import { randomBytes } from "node:crypto";
import type { SqlDb } from "./sql.ts";
import type { Google } from "./google.ts";
import { putPrepText, getPrep, validPrepKey } from "./prep.ts";
import { MAX_DOC_BYTES } from "./sync.ts";

type Json = Record<string, unknown>;

export const MCP_WRITE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS mcp_writes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_id TEXT NOT NULL,
      tool TEXT NOT NULL,
      target TEXT NOT NULL,
      detail TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS mcp_writes_user ON mcp_writes(user_id, at);
`;

const NOTE_MAX = 20_000;

export const WRITE_TOOLS = [
  {
    name: "add_meeting_note",
    title: "会議にメモを足す",
    description:
      "myrec の会議（list_meetings の id）のメモの末尾に文を足す。前のメモは消さない。Markdown で書くと、見出し（## ）・箇条書き（- ）・チェック（- [ ] ）・**太字**・[文字](URL) が、そのままの見た目で入る。足した文の頭には「AI より」と日時が付く。myrec の Mac・ブラウザ・iPhone に同期される。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "会議の id" },
        text: { type: "string", description: `足す文（${NOTE_MAX} 字まで）` },
      },
      required: ["id", "text"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "write_event_prep",
    title: "予定の議題・前提を書く",
    description:
      "カレンダーの予定（list_events）に、会議の前の議題（1 行に 1 つ）と前提条件を書く。myrec はその予定から会議を始めると、これを踏まえて論点整理・議事メモを作る。予定は list_events の structuredContent.events の uid と start（繰り返しの予定なら recurring も）で指定する。uid がなければ id。append を true にすると今の内容の後ろに足す（既定は置きかえ）。",
    inputSchema: {
      type: "object",
      properties: {
        uid: { type: "string", description: "予定の uid（list_events の events[].uid）" },
        start: { type: "string", description: "予定の開始（list_events の events[].start）" },
        recurring: { type: "boolean", description: "繰り返しの予定の 1 回か（list_events の events[].recurring）" },
        id: { type: "string", description: "予定の id（uid がないとき）" },
        agenda: { type: "string", description: "議題（1 行に 1 つ）" },
        premises: { type: "string", description: "前提条件（予算・期限・決まっていること・相手の事情など。相手には送らない）" },
        append: { type: "boolean", description: "true なら今の内容の後ろに足す" },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

export const WRITE_CAL_TOOLS = [
  {
    name: "create_event",
    title: "予定を作る",
    description:
      "つないだ Google カレンダーに予定を作る。calendar は list_calendars の id（なければ最初のアカウントのメインのカレンダー）。参加者に招待を送るのは notify_attendees が true のときだけ（既定は送らない）。日時は ISO 8601（例 2026-12-10T15:00:00+09:00）。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        start: { type: "string", description: "始まり（ISO 8601。終日なら 2026-12-10）" },
        end: { type: "string", description: "終わり（ISO 8601）" },
        all_day: { type: "boolean" },
        calendar: { type: "string", description: "list_calendars の id（任意）" },
        description: { type: "string", description: "説明（任意）" },
        location: { type: "string", description: "場所（任意）" },
        attendees: { type: "array", items: { type: "string" }, description: "参加者のメールアドレス（任意）" },
        add_meet: { type: "boolean", description: "Google Meet の会議を付ける" },
        notify_attendees: { type: "boolean", description: "参加者に招待を送る（既定 false）" },
      },
      required: ["title", "start", "end"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "update_event",
    title: "予定を直す",
    description:
      "つないだ Google カレンダーの予定（list_events の events[].id）の題名・日時・場所・説明を直す（渡した項目だけ）。繰り返しの予定はこの回だけ。参加者に知らせるのは notify_attendees が true のときだけ。消すときは delete_event。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "予定の id（list_events の events[].id）" },
        title: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        description: { type: "string" },
        location: { type: "string" },
        notify_attendees: { type: "boolean" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "delete_event",
    title: "予定を消す",
    description:
      "つないだ Google カレンダーの予定（list_events の events[].id）を消す。繰り返しの予定はこの回だけ消す（シリーズ全体は消さない）。参加者にキャンセルを知らせるのは notify_attendees が true のときだけ（既定は知らせない）。消した予定の題名・日時・場所は myrec の「AI が書いたことの記録」に残る。消す前に、利用者が消すよう頼んだ予定かを確かめること。",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "予定の id（list_events の events[].id）" },
        notify_attendees: { type: "boolean", description: "参加者にキャンセルを知らせる（既定 false）" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
];

export function logWrite(db: SqlDb, userId: string, tokenId: string, tool: string, target: string, detail: string, nowIso: string) {
  db.prepare("INSERT INTO mcp_writes (id, user_id, token_id, tool, target, detail, at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    randomBytes(9).toString("base64url"),
    userId,
    tokenId,
    tool,
    target.slice(0, 300),
    detail.slice(0, 500),
    nowIso,
  );
}

export function listWrites(db: SqlDb, userId: string, limit = 100) {
  const rows = db
    .prepare(
      "SELECT w.id, w.tool, w.target, w.detail, w.at, t.name AS token_name FROM mcp_writes w LEFT JOIN tokens t ON t.id = w.token_id WHERE w.user_id = ? ORDER BY w.at DESC LIMIT ?",
    )
    .all(userId, limit) as { id: string; tool: string; target: string; detail: string; at: string; token_name: string | null }[];
  return rows.map((r) => ({ id: r.id, tool: r.tool, target: r.target, detail: r.detail, at: r.at, tokenName: r.token_name }));
}

export interface WriteCtx {
  db: SqlDb;
  userId: string;
  tokenId: string;
  nowIso: string;
  /** 会議の文書を書き換えて、新しい版にする（ほかの端末の書き込みと同じ扱い） */
  editDoc: (id: string, fn: (doc: Json) => void) => boolean;
  /** 書いたことを、つないでいる端末に知らせる */
  publish?: (msg: unknown) => void;
}

function text(t: string, structured?: unknown) {
  return { content: [{ type: "text", text: t }], ...(structured !== undefined ? { structuredContent: structured } : {}), isError: false };
}
function toolError(t: string) {
  return { content: [{ type: "text", text: t }], isError: true };
}

const ISO_START_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:([Zz])|([+-])(\d{2}):?(\d{2}))?)?$/;

function isValidIsoStart(s: string): boolean {
  const m = ISO_START_RE.exec(s);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > maxDay) return false;
  if (m[4] !== undefined) {
    const hour = Number(m[4]);
    const min = Number(m[5]);
    const sec = m[6] !== undefined ? Number(m[6]) : 0;
    if (hour > 23 || min > 59 || sec > 59) return false;
    if (m[8] !== undefined) {
      const offH = Number(m[9]);
      const offM = Number(m[10]);
      if (offH > 23 || offM > 59) return false;
    }
  }
  return !Number.isNaN(Date.parse(s));
}

/** 予定の議題・前提の鍵（Mac・ブラウザ版・iPhone の prepKeys と同じ） */
export function prepKeyOf(uid: string, start: string, recurring: boolean): string {
  if (!recurring) return uid;
  const minute = /^\d{4}-\d{2}-\d{2}$/.test(start) ? `${start}T00:00` : new Date(start).toISOString().slice(0, 16);
  return `${uid}|${minute}`;
}

export function callWriteTool(c: WriteCtx, name: string, args: Json) {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
  switch (name) {
    case "add_meeting_note": {
      const id = str("id").trim();
      const add = str("text").trim().slice(0, NOTE_MAX);
      if (!id || !add) return toolError("id と text を入れてください");
      // 日本の時刻で書く（ほかの所の既定と同じ +9 時間）
      const stamp = new Date(Date.parse(c.nowIso) + 9 * 3600_000).toISOString().slice(0, 16).replace("T", " ");
      let title = "";
      let tooBig = false;
      const ok = c.editDoc(id, (doc) => {
        const cur = typeof doc.notes === "string" ? doc.notes : "";
        const next = `${cur}${cur.trim() ? "\n\n" : ""}（AI より ${stamp}）\n${add}`;
        const m = doc.meeting as { title?: string } | undefined;
        title = m?.title ?? "";
        doc.notes = next;
        if (new TextEncoder().encode(JSON.stringify(doc)).length > MAX_DOC_BYTES) tooBig = true;
      });
      if (tooBig) return toolError("この会議は大きすぎて、これ以上書き足せません");
      if (!ok) return toolError("その id の会議は見つかりませんでした。list_meetings で id を確かめてください");
      logWrite(c.db, c.userId, c.tokenId, name, `${title}（${id}）`, add, c.nowIso);
      c.publish?.({ type: "sync" });
      return text(`「${title}」のメモに足しました。`, { id });
    }
    case "write_event_prep": {
      const uid = str("uid").trim();
      const id = str("id").trim();
      const start = str("start").trim();
      let key: string;
      if (uid) {
        if (args.recurring === true) {
          if (!start) return toolError("繰り返しの予定には start も入れてください");
          if (!isValidIsoStart(start)) return toolError("start は ISO 8601 の日時で指定してください");
        }
        key = prepKeyOf(uid, start, args.recurring === true);
      } else if (id) key = `id:${id}`;
      else return toolError("uid（なければ id）で予定を指定してください");
      if (!validPrepKey(key)) return toolError("予定の指定が正しくありません");
      const agenda = typeof args.agenda === "string" ? args.agenda : undefined;
      const premises = typeof args.premises === "string" ? args.premises : undefined;
      if (agenda === undefined && premises === undefined) return toolError("agenda か premises を入れてください");
      const cur = getPrep(c.db, c.userId, key);
      const join = (a: string, b: string) => (a.trim() ? `${a.replace(/\s+$/, "")}\n${b}` : b);
      const body = {
        agenda: agenda === undefined ? cur.agenda : args.append === true ? join(cur.agenda, agenda) : agenda,
        premises: premises === undefined ? cur.premises : args.append === true ? join(cur.premises, premises) : premises,
        start: start || null,
      };
      const p = putPrepText(c.db, c.userId, key, body, c.nowIso);
      logWrite(c.db, c.userId, c.tokenId, name, key, [agenda ? `議題：${agenda}` : "", premises ? `前提：${premises}` : ""].filter(Boolean).join(" / "), c.nowIso);
      return text("予定の議題・前提を書きました。", { key, agenda: p.agenda, premises: p.premises });
    }
    default:
      return null;
  }
}

export async function callWriteCalTool(c: WriteCtx, g: Google, name: string, args: Json) {
  const str = (k: string) => (typeof args[k] === "string" ? (args[k] as string).trim() : "");
  const send = args.notify_attendees === true ? "all" : "none";
  try {
    if (name === "create_event") {
      const title = str("title");
      if (!title || !str("start") || !str("end")) return toolError("title・start・end を入れてください");
      let calendarId = str("calendar");
      if (!calendarId) {
        const cals = (await g.calendars(c.userId)).calendars;
        const def = cals.find((x) => x.default && x.writable) ?? cals.find((x) => x.writable);
        if (!def) return toolError("書き込めるカレンダーがありません。myrec で Google アカウントをつないでください");
        calendarId = def.id;
      }
      const attendees = Array.isArray(args.attendees)
        ? (args.attendees as unknown[]).filter((x): x is string => typeof x === "string" && /@/.test(x)).slice(0, 50).map((email) => ({ name: "", email }))
        : undefined;
      const ev = await g.save(
        c.userId,
        { calendarId, title, start: str("start"), end: str("end"), allDay: args.all_day === true, notes: str("description") || undefined, location: str("location") || undefined, attendees: attendees as never, addMeet: args.add_meet === true },
        send,
      );
      logWrite(c.db, c.userId, c.tokenId, name, `${title}（${ev.start}）`, `${send === "all" ? "招待を送った" : "招待は送っていない"}${attendees?.length ? `・参加者 ${attendees.length} 人` : ""}`, c.nowIso);
      return text(`予定「${title}」を作りました（${ev.start}）。${send === "all" ? "参加者に招待を送りました。" : ""}`, { event: ev });
    }
    if (name === "update_event") {
      const id = str("id");
      if (!id) return toolError("id を入れてください");
      const patch: Record<string, unknown> = { id };
      for (const [k, to] of [["title", "title"], ["description", "notes"], ["location", "location"]] as const) if (typeof args[k] === "string") patch[to] = args[k];
      if (str("start") || str("end")) {
        if (!str("start") || !str("end")) return toolError("日時を変えるときは start と end の両方を入れてください");
        patch.start = str("start");
        patch.end = str("end");
      }
      if (Object.keys(patch).length === 1) return toolError("直す項目（title・start と end・description・location）を入れてください");
      const ev = await g.save(c.userId, patch as never, send, "this");
      logWrite(c.db, c.userId, c.tokenId, name, `${ev.title}（${ev.start}）`, Object.keys(patch).filter((k) => k !== "id").join("・") + (send === "all" ? "・参加者に知らせた" : ""), c.nowIso);
      return text(`予定「${ev.title}」を直しました。`, { event: ev });
    }
    if (name === "delete_event") {
      const id = str("id");
      if (!id) return toolError("id を入れてください");
      // 何を消すかを先に読む（見つからなければ消さない）。記録に、元に戻せるだけのことを残す
      const ev = await g.get(c.userId, id);
      await g.remove(c.userId, id, send, "this");
      const when = ev.allDay ? `${ev.start.slice(0, 10)}（終日）` : `${ev.start}〜${ev.end}`;
      logWrite(
        c.db,
        c.userId,
        c.tokenId,
        name,
        `${ev.title || "（題名なし）"}（${ev.start}）`,
        [`消した：${when}`, ev.location ? `場所：${ev.location}` : "", ev.attendees.length ? `参加者 ${ev.attendees.length} 人` : "", ev.recurring ? "繰り返しのこの回だけ" : "", send === "all" ? "参加者に知らせた" : "参加者には知らせていない"].filter(Boolean).join("・"),
        c.nowIso,
      );
      return text(`予定「${ev.title}」（${when}）を消しました。${send === "all" ? "参加者にキャンセルを知らせました。" : ""}`, { deleted: { id: ev.id, title: ev.title, start: ev.start, end: ev.end } });
    }
  } catch (e) {
    return toolError(e instanceof Error ? e.message : String(e));
  }
  return null;
}
