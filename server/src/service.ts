// ボットの状態管理。Recall の Webhook と模擬モードの通知は、どちらも applyStatus() に入る。
import { randomUUID } from "node:crypto";
import { savedBotName } from "./prefs.ts";
import type { SqlDb } from "./sql.ts";
import type { BotRow } from "./store.ts";
import type { Bot, BotState, RecallAdapter, RecallMediaEvent, RecallStatusEvent } from "./types.ts";
import { RecallError } from "./types.ts";
import { WAITING_TIMEOUT_MESSAGE, callEndedFailure, createErrorMessage, fatalMessage, mapRecallCode, parseRecallWebhook } from "./recall.ts";

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface ServiceOptions {
  db: SqlDb;
  adapter: RecallAdapter;
  monthlyLimitMinutes: number | null;
  waitingTimeoutMs: number;
  now?: () => number;
  /** done を受けたのに音声 URL がまだ無いときの取り直し間隔。 */
  audioRetryDelaysMs?: number[];
}

const TERMINAL = new Set(["done", "failed"]);
const LIVE: BotState[] = ["preparing", "waiting", "joined", "recording"];
export const DEFAULT_BOT_NAME = "myrec 録音";
/** 17.35 Webhook が来ないまま、これだけたったボットは Recall に問い合わせて照合する（同じボットは 5 分おき） */
const STALE_MS = 10 * 60_000;
const RECONCILE_EVERY_MS = 5 * 60_000;
/** 17.35 これだけたっても終わらないボットは、状態が分からなくなったとみなして終える。利用量も 1 ボットこれまでに抑える */
const MAX_BOT_MS = 6 * 60 * 60_000;
const LOST_MESSAGE = "ボットの状態が分からなくなったため、終わったものとして扱いました（Recall からの知らせが届きませんでした）";

function normTime(s: string, fallback: number): string {
  const t = Date.parse(s);
  return new Date(Number.isFinite(t) ? t : fallback).toISOString();
}
const ms = (s: string | null) => (s ? Date.parse(s) : NaN);

export class BotService {
  private db: SqlDb;
  private adapter: RecallAdapter;
  private limit: number | null;
  private waitingTimeoutMs: number;
  private retryDelays: number[];
  private inflightAudio = new Set<string>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  /** 変わったボットを、持ち主のユーザーに知らせる */
  private listeners: ((userId: string, bot: Bot) => void)[] = [];
  now: () => number;

  constructor(o: ServiceOptions) {
    this.db = o.db;
    this.adapter = o.adapter;
    this.limit = o.monthlyLimitMinutes;
    this.waitingTimeoutMs = o.waitingTimeoutMs;
    this.now = o.now ?? Date.now;
    this.retryDelays = o.audioRetryDelaysMs ?? [3000, 10000, 30000, 60000, 120000, 300000];
    this.adapter.onStatus?.((ev) => this.applyStatus(ev));
  }

  /** Recall の設定が変わったとき、つなぎ先を替える */
  setAdapter(a: RecallAdapter) {
    this.adapter.close?.();
    this.adapter = a;
    this.adapter.onStatus?.((ev) => this.applyStatus(ev));
  }

  onChange(fn: (userId: string, bot: Bot) => void) {
    this.listeners.push(fn);
  }

  private iso() {
    return new Date(this.now()).toISOString();
  }

  // ------------------------------------------------------------ 行の読み書き

  private row(id: string): BotRow | null {
    return (this.db.prepare("SELECT * FROM bots WHERE id = ?").get(id) as BotRow | undefined) ?? null;
  }

  /** ボットは呼んだユーザーのもの（同じユーザーなら、別の端末からも見える） */
  private ownedRow(userId: string, id: string): BotRow {
    const r = this.row(id);
    if (!r || (r.user_id ?? null) !== userId) throw new HttpError(404, "not_found", "ボットが見つかりません");
    return r;
  }

  private update(id: string, fields: Partial<BotRow>) {
    const keys = Object.keys(fields) as (keyof BotRow)[];
    if (keys.length === 0) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.db.prepare(`UPDATE bots SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => fields[k] as any), this.iso(), id);
  }

  static toBot(r: BotRow): Bot {
    return {
      id: r.id,
      meetingId: r.meeting_id,
      status: r.status as BotState,
      recallBotId: r.recall_bot_id,
      recordingStartedAt: r.recording_started_at,
      audioReady: r.audio_ready === 1,
      error: r.error,
      events: JSON.parse(r.events_json),
    };
  }

  /** 変更を書き、Bot の見た目が変わったときだけ通知する。 */
  private commit(before: BotRow, fields: Partial<BotRow>): Bot {
    this.update(before.id, fields);
    const after = this.row(before.id)!;
    const b0 = JSON.stringify(BotService.toBot(before));
    const b1 = BotService.toBot(after);
    if (JSON.stringify(b1) !== b0) for (const fn of this.listeners) fn(after.user_id ?? after.token_id, b1);
    return b1;
  }

  private withEvent(r: BotRow, status: string, at: string): string {
    const events: { status: string; at: string }[] = JSON.parse(r.events_json);
    if (!events.some((e) => e.status === status && e.at === at)) {
      events.push({ status, at });
      events.sort((a, b) => ms(a.at) - ms(b.at));
    }
    return JSON.stringify(events);
  }

  // ------------------------------------------------------------ API

  async createBot(owner: { tokenId: string; userId: string }, input: unknown): Promise<{ bot: Bot; created: boolean }> {
    const { tokenId, userId } = owner;
    const b = (input ?? {}) as Record<string, unknown>;
    const meetingId = b.meetingId, meetingUrl = b.meetingUrl;
    if (typeof meetingId !== "string" || !meetingId) throw new HttpError(400, "bad_request", "meetingId が必要です");
    if (typeof meetingUrl !== "string" || !/^https?:\/\/\S+$/i.test(meetingUrl)) throw new HttpError(400, "bad_request", "meetingUrl が正しくありません");
    // 17.41 利用者が保存したボットの名前を優先（端末ごとの古い名前で呼ばない）
    const botName = savedBotName(this.db, userId) ?? (typeof b.botName === "string" && b.botName.trim() ? b.botName.trim().slice(0, 100) : DEFAULT_BOT_NAME);
    const chatMessage = typeof b.chatMessage === "string" && b.chatMessage.trim() ? b.chatMessage : null;

    // 同じ会議でまだ動いているボットがあれば、それを返す（再送で二重に呼ばない）。
    const active = this.db.prepare(
      "SELECT * FROM bots WHERE user_id = ? AND meeting_id = ? AND status NOT IN ('done','failed') ORDER BY created_at DESC LIMIT 1",
    ).get(userId, meetingId) as BotRow | undefined;
    if (active) return { bot: BotService.toBot(active), created: false };

    if (this.limit !== null && this.usage().botMinutes >= this.limit) {
      throw new HttpError(429, "monthly_limit_exceeded", "今月のボット利用時間が上限に達しました");
    }

    const id = randomUUID();
    const now = this.iso();
    this.db.prepare(
      `INSERT INTO bots (id, token_id, user_id, meeting_id, meeting_url, bot_name, status, events_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'preparing', ?, ?, ?)`,
    ).run(id, tokenId, userId, meetingId, meetingUrl, botName, JSON.stringify([{ status: "created", at: now }]), now, now);
    const r0 = this.row(id)!;
    for (const fn of this.listeners) fn(userId, BotService.toBot(r0));
    try {
      const { recallBotId } = await this.adapter.createBot({
        myrecBotId: id, meetingUrl, botName, chatMessage, waitingRoomTimeoutSec: Math.round(this.waitingTimeoutMs / 1000),
      });
      const r = this.row(id)!;
      return { bot: this.commit(r, { recall_bot_id: recallBotId }), created: true };
    } catch (e) {
      const r = this.row(id)!;
      return { bot: this.commit(r, { status: "failed", error: createErrorMessage(e), ended_at: this.iso() }), created: true };
    }
  }

  get(userId: string, id: string): Bot {
    const r = this.ownedRow(userId, id);
    // done を受けたのに音声 URL がまだ取れていなければ、ついでに取り直す。
    if (r.status === "ingesting" && r.recall_done_at && r.recall_bot_id) void this.resolveAudio(r.id, Infinity);
    return BotService.toBot(r);
  }

  async leave(userId: string, id: string): Promise<Bot> {
    const r = this.ownedRow(userId, id);
    if (TERMINAL.has(r.status) || r.status === "ingesting") return BotService.toBot(r);
    if (!r.recall_bot_id) {
      return this.commit(r, { status: "failed", error: "録音を始める前に退出しました", ended_at: this.iso() });
    }
    try {
      await this.adapter.leaveCall(r.recall_bot_id);
    } catch (e) {
      // 400 は「すでに退出済み」などのはず（未確認）。それ以外は呼び出し元に再試行してもらう。
      if (!(e instanceof RecallError && e.status === 400)) throw new HttpError(502, "recall_error", "Recall への退出の依頼に失敗しました");
      // 17.35 400（もういない・終わった）：Recall の状態と照らし合わせ、止まったままにしない
      await this.reconcile(r.id, true);
    }
    const r2 = this.row(id)!;
    return this.commit(r2, { events_json: this.withEvent(r2, "leave_requested", this.iso()) });
  }

  async fetchAudio(userId: string, id: string) {
    const r = this.ownedRow(userId, id);
    if (r.media_deleted_at) throw new HttpError(410, "media_deleted", "録音は削除済みです");
    if (r.audio_ready !== 1 || !r.recall_bot_id) throw new HttpError(409, "audio_not_ready", "録音はまだ用意できていません");
    let audio;
    try {
      audio = await this.adapter.fetchAudio(r.recall_bot_id);
    } catch {
      throw new HttpError(502, "recall_error", "Recall から録音を取得できませんでした");
    }
    if (!audio) throw new HttpError(409, "audio_not_ready", "録音はまだ用意できていません");
    return audio;
  }

  /** 録画を取る。録画がない（前のボット・模擬で未対応）なら null。作っている途中なら 409 video_not_ready */
  async fetchVideo(userId: string, id: string) {
    const r = this.ownedRow(userId, id);
    if (r.media_deleted_at) throw new HttpError(410, "media_deleted", "録画は削除済みです");
    if (r.audio_ready !== 1 || !r.recall_bot_id) throw new HttpError(409, "audio_not_ready", "録音はまだ用意できていません");
    if (!this.adapter.fetchVideo) return null;
    let v;
    try {
      v = await this.adapter.fetchVideo(r.recall_bot_id);
    } catch {
      throw new HttpError(502, "recall_error", "Recall から録画を取得できませんでした");
    }
    if (v === "pending") throw new HttpError(409, "video_not_ready", "録画はまだ用意できていません");
    return v;
  }

  async ackDownload(userId: string, id: string): Promise<{ ok: true }> {
    const r = this.ownedRow(userId, id);
    if (r.media_deleted_at) return { ok: true };
    if (r.status !== "done" || r.audio_ready !== 1 || !r.recall_bot_id) {
      throw new HttpError(409, "not_done", "録音の取り込みが終わっていません");
    }
    try {
      await this.adapter.deleteMedia(r.recall_bot_id);
    } catch {
      throw new HttpError(502, "recall_error", "Recall 側の録音を削除できませんでした。あとでもう一度送ってください");
    }
    const now = this.iso();
    const r2 = this.row(id)!;
    this.commit(r2, { media_deleted_at: now, events_json: this.withEvent(r2, "media_deleted", now) });
    return { ok: true };
  }

  /** 今月（UTC）に作ったボットの、入室から終了までの分数（ボットごとに切り上げ）の合計。全端末の合計。 */
  usage(): { month: string; botMinutes: number; limitMinutes: number | null } {
    const now = new Date(this.now());
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const rows = this.db.prepare(
      "SELECT status, in_call_at, ended_at, updated_at FROM bots WHERE created_at >= ? AND created_at < ? AND in_call_at IS NOT NULL",
    ).all(start.toISOString(), end.toISOString()) as { status: string; in_call_at: string; ended_at: string | null; updated_at: string }[];
    let total = 0;
    for (const r of rows) {
      const stop = r.ended_at ? ms(r.ended_at) : TERMINAL.has(r.status) || r.status === "ingesting" ? ms(r.updated_at) : this.now();
      const m = Math.max(0, Math.min(stop - ms(r.in_call_at), MAX_BOT_MS));
      total += Math.ceil(m / 60000);
    }
    return { month: start.toISOString().slice(0, 7), botMinutes: total, limitMinutes: this.limit };
  }

  // ------------------------------------------------------------ Webhook

  /** 受け取った Webhook をまず記録し、同じ ID は二度処理しない。 */
  handleWebhook(webhookId: string, rawBody: string): { duplicate: boolean } {
    let payload: any;
    try { payload = JSON.parse(rawBody); } catch { throw new HttpError(400, "bad_json", "JSON ではありません"); }
    const res = this.db.prepare("INSERT OR IGNORE INTO webhook_events (id, event, received_at, body) VALUES (?, ?, ?, ?)")
      .run(webhookId, typeof payload?.event === "string" ? payload.event : null, this.iso(), rawBody);
    if (res.changes === 0) return { duplicate: true };
    try {
      const parsed = parseRecallWebhook(payload);
      if (parsed.status) this.applyStatus(parsed.status);
      if (parsed.media) this.applyMedia(parsed.media);
      this.db.prepare("UPDATE webhook_events SET processed_at = ? WHERE id = ?").run(this.iso(), webhookId);
    } catch (e) {
      this.db.prepare("UPDATE webhook_events SET error = ? WHERE id = ?").run(String(e), webhookId);
      console.error("webhook の処理に失敗", webhookId, e);
    }
    return { duplicate: false };
  }

  private findForEvent(recallBotId: string | null, myrecBotId: string | null): BotRow | null {
    if (recallBotId) {
      const r = this.db.prepare("SELECT * FROM bots WHERE recall_bot_id = ?").get(recallBotId) as BotRow | undefined;
      if (r) return r;
    }
    if (myrecBotId) {
      const r = this.row(myrecBotId);
      if (r && (!r.recall_bot_id || r.recall_bot_id === recallBotId)) return r;
    }
    return null;
  }

  applyStatus(ev: RecallStatusEvent): void {
    const r = this.findForEvent(ev.recallBotId, ev.myrecBotId);
    if (!r) return; // 知らないボット（他環境など）は無視
    const at = normTime(ev.at, this.now());
    const f: Partial<BotRow> = { events_json: this.withEvent(r, ev.code, at) };
    if (!r.recall_bot_id && ev.recallBotId) f.recall_bot_id = ev.recallBotId;
    const mapped = mapRecallCode(ev.code);
    const st = r.status;
    const minTime = (cur: string | null) => (!cur || ms(at) < ms(cur) ? at : cur);

    if (st !== "failed") {
      // 録音開始時刻は、順番が前後しても最も早い in_call_recording を採る。
      if (mapped === "recording") f.recording_started_at = minTime(r.recording_started_at);
      if (mapped === "joined" || mapped === "recording") f.in_call_at = minTime(r.in_call_at);
    }

    if (!TERMINAL.has(st)) {
      if (mapped && (LIVE as string[]).includes(mapped)) {
        // 取り込み中に戻らない。前の状態より古い通知は記録だけ。
        if (st !== "ingesting" && (!r.last_live_event_at || ms(at) >= ms(r.last_live_event_at))) {
          f.status = mapped;
          f.last_live_event_at = at;
          if (mapped === "waiting" && st !== "waiting") f.waiting_since = this.iso();
        }
      } else if (mapped === "call_ended") {
        const recorded = !!(f.recording_started_at ?? r.recording_started_at);
        const failure = callEndedFailure(ev.subCode)
          ?? (ev.subCode === "bot_received_leave_call" ? "録音を始める前に退出しました" : null);
        if (failure && !recorded) {
          Object.assign(f, { status: "failed", error: failure, ended_at: r.ended_at ?? at });
        } else if (st !== "ingesting") {
          Object.assign(f, { status: "ingesting", ended_at: r.ended_at ?? at });
        }
      } else if (mapped === "recall_done") {
        f.recall_done_at = r.recall_done_at ?? this.iso();
        if (st !== "ingesting") { f.status = "ingesting"; f.ended_at = r.ended_at ?? at; }
      } else if (mapped === "fatal") {
        Object.assign(f, { status: "failed", error: fatalMessage(ev.subCode), ended_at: r.ended_at ?? at });
      }
    }
    this.commit(r, f);
    if (mapped === "recall_done" && !TERMINAL.has(st)) void this.resolveAudio(r.id, 0);
  }

  applyMedia(ev: RecallMediaEvent): void {
    const r = this.findForEvent(ev.recallBotId, ev.myrecBotId);
    if (r && r.status === "ingesting" && r.recall_done_at) void this.resolveAudio(r.id, Infinity);
  }

  /** done のあと、音声の URL が取れたら done + audioReady にする。取れなければ間隔をあけて取り直す。 */
  async resolveAudio(id: string, attempt: number): Promise<void> {
    if (this.inflightAudio.has(id)) return;
    const r = this.row(id);
    if (!r || r.status !== "ingesting" || !r.recall_bot_id) return;
    this.inflightAudio.add(id);
    let url: string | null = null;
    try {
      url = await this.adapter.getAudioUrl(r.recall_bot_id);
    } catch (e) {
      console.error("音声 URL の取得に失敗", id, e);
    } finally {
      this.inflightAudio.delete(id);
    }
    const r2 = this.row(id);
    if (!r2 || r2.status !== "ingesting") return;
    if (url) {
      this.commit(r2, { status: "done", audio_ready: 1 });
      return;
    }
    if (!r2.recording_started_at && attempt >= 1) {
      this.commit(r2, { status: "failed", error: "録音が始まる前に会議が終わったため、録音はありません" });
      return;
    }
    if (attempt === Infinity) return; // 単発の取り直し
    const delay = this.retryDelays[attempt];
    if (delay === undefined) return; // あきらめる（GET /v1/bots/:id でまた取り直す）
    const t = setTimeout(() => { this.timers.delete(t); void this.resolveAudio(id, attempt + 1); }, delay);
    this.timers.add(t);
  }

  // ------------------------------------------------------------ 定期処理

  /** 入室待ちが長すぎるボットを退出させ、失敗（待ち時間切れ）にする。 */
  async sweep(): Promise<void> {
    const cutoff = new Date(this.now() - this.waitingTimeoutMs).toISOString();
    const rows = this.db.prepare("SELECT * FROM bots WHERE status = 'waiting' AND waiting_since IS NOT NULL AND waiting_since <= ?")
      .all(cutoff) as unknown as BotRow[];
    for (const r of rows) {
      if (r.recall_bot_id) {
        try { await this.adapter.leaveCall(r.recall_bot_id); } catch (e) { console.error("待ち時間切れの退出に失敗", r.id, e); }
      }
      const r2 = this.row(r.id)!;
      if (r2.status !== "waiting") continue;
      const now = this.iso();
      this.commit(r2, { status: "failed", error: WAITING_TIMEOUT_MESSAGE, ended_at: now, events_json: this.withEvent(r2, "waiting_timeout", now) });
    }
    // 17.35 Webhook が届かず止まったボットを、Recall と照らし合わせて進める
    const staleCutoff = new Date(this.now() - STALE_MS).toISOString();
    const stale = this.db.prepare(
      "SELECT id FROM bots WHERE status IN ('preparing','joined','recording','ingesting') AND updated_at <= ?",
    ).all(staleCutoff) as { id: string }[];
    for (const { id } of stale) await this.reconcile(id, false);
  }

  private lastReconciled = new Map<string, number>();

  /**
   * 17.35 Recall が持っている状態の履歴を取り、まだ受けていないものを applyStatus に通す（Webhook の取りこぼしを埋める）。
   * Recall にボットがない・作るのに失敗したまま・長すぎるものは終える
   */
  async reconcile(id: string, force: boolean): Promise<void> {
    const now = this.now();
    if (!force && now - (this.lastReconciled.get(id) ?? 0) < RECONCILE_EVERY_MS) return;
    this.lastReconciled.set(id, now);
    let r = this.row(id);
    if (!r || TERMINAL.has(r.status)) { this.lastReconciled.delete(id); return; }
    if (!r.recall_bot_id) {
      // Recall にボットを作れないまま（作成の応答が来なかった）
      if (now - ms(r.created_at) >= STALE_MS) this.finishLost(r);
      return;
    }
    if (this.adapter.getStatusChanges) {
      try {
        const seen = new Set((JSON.parse(r.events_json || "[]") as { status?: string; at?: string }[]).map((e) => `${e.status}|${e.at}`));
        for (const ch of await this.adapter.getStatusChanges(r.recall_bot_id)) {
          const at = normTime(ch.at, now);
          if (seen.has(`${ch.code}|${at}`)) continue;
          this.applyStatus({ recallBotId: r.recall_bot_id, myrecBotId: r.id, code: ch.code, subCode: ch.subCode, at: ch.at });
        }
      } catch (e) {
        if (e instanceof RecallError && e.status === 404) {
          const cur = this.row(id);
          if (cur && !TERMINAL.has(cur.status)) this.finishLost(cur);
          return;
        }
        console.error("Recall との照合に失敗", id, e);
      }
    }
    r = this.row(id);
    if (!r || TERMINAL.has(r.status)) return;
    if (r.status === "ingesting" && r.recall_bot_id) void this.resolveAudio(r.id, Infinity);
    // 長すぎる：録音していれば取り込みへ、していなければ終える
    if (now - ms(r.created_at) >= MAX_BOT_MS && r.status !== "ingesting") {
      if (r.recording_started_at) {
        this.commit(r, { status: "ingesting", ended_at: r.ended_at ?? this.iso(), events_json: this.withEvent(r, "lost_to_ingesting", this.iso()) });
        void this.resolveAudio(r.id, Infinity);
      } else this.finishLost(r);
    }
  }

  private finishLost(r: BotRow): void {
    const now = this.iso();
    this.commit(r, { status: "failed", error: LOST_MESSAGE, ended_at: r.ended_at ?? now, events_json: this.withEvent(r, "lost", now) });
    this.lastReconciled.delete(r.id);
  }

  close() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
