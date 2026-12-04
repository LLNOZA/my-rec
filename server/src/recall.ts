// Recall.ai との接点をすべてここに集める。ドキュメントが曖昧な箇所には「未確認」と書いた。
// 参照（2026-11-28 時点）:
//   ボット作成       https://docs.recall.ai/reference/bot_create
//   音声ミックス     https://docs.recall.ai/docs/how-to-get-mixed-audio-async
//   退出             https://docs.recall.ai/reference/bot_leave_call_create
//   メディア削除     https://docs.recall.ai/reference/bot_delete_media_create
//   状態の Webhook   https://docs.recall.ai/docs/bot-status-change-events
//   サブコード       https://docs.recall.ai/docs/sub-codes
//   自動退出         https://docs.recall.ai/docs/automatic-leaving-behavior
//   チャット         https://docs.recall.ai/docs/sending-chat-messages
//   リージョン       https://docs.recall.ai/docs/regions
//   認証             https://docs.recall.ai/docs/authentication
import type { BotState, CreateBotOptions, RecallAdapter, RecallMediaEvent, RecallStatusEvent } from "./types.ts";
import { RecallError } from "./types.ts";

export function recallBaseUrl(region: string): string {
  return `https://${region}.recall.ai`;
}

/** 本物の Recall を呼ぶアダプター。実キーでの動作は未確認。 */
export class LiveRecallAdapter implements RecallAdapter {
  private base: string;
  private apiKey: string;
  private fetchImpl: typeof fetch;

  constructor(opts: { region: string; apiKey: string; fetchImpl?: typeof fetch }) {
    this.base = recallBaseUrl(opts.region);
    this.apiKey = opts.apiKey;
    // Workers では fetch を this なしで呼ぶと Illegal invocation になるので、包んで持つ
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await this.fetchImpl(this.base + path, {
      method,
      headers: {
        // 認証ドキュメントでは "Token " 接頭辞は省略可。付けても通る形にしておく。
        Authorization: `Token ${this.apiKey}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    if (!res.ok) throw new RecallError(`Recall ${method} ${path} → ${res.status}`, res.status, text);
    return text ? JSON.parse(text) : null;
  }

  /** キーが使えるか確かめる（ボットの一覧を1件だけ読む） */
  async check(): Promise<void> {
    await this.call("GET", "/api/v1/bot/?page_size=1");
  }

  async createBot(opts: CreateBotOptions): Promise<{ recallBotId: string }> {
    const body: Record<string, unknown> = {
      meeting_url: opts.meetingUrl,
      bot_name: opts.botName,
      // 録音と録画：音声ミックス（MP3）と、画面のミックス（MP4、音声入り）。transcript を付けないので文字起こしは走らない想定
      // （ドキュメントの例が transcript を省いている。「省けば課金されない」と明記はされていない＝未確認）。
      // 保持期間：Recall 側の録音は7日で消える（2025-06-12 以降のアカウントは、指定しないと無期限に残る）。
      // ふだんは置き場へ移したあとすぐ消してもらうが、消し損ねても7日（無料の保存期間内）で消える
      recording_config: { video_mixed_mp4: {}, audio_mixed_mp3: {}, retention: { type: "timed", hours: 168 } },
      automatic_leave: { waiting_room_timeout: opts.waitingRoomTimeoutSec },
      metadata: { myrec_bot_id: opts.myrecBotId },
    };
    if (opts.chatMessage) {
      body.chat = { on_bot_join: { send_to: "everyone", message: opts.chatMessage } };
    }
    const bot = await this.call("POST", "/api/v1/bot/", body);
    return { recallBotId: String(bot.id) };
  }

  async leaveCall(recallBotId: string): Promise<void> {
    await this.call("POST", `/api/v1/bot/${encodeURIComponent(recallBotId)}/leave_call/`);
  }

  /** 17.35 GET /api/v1/bot/{id}/ の status_changes（Webhook が届かなかったときの照合用） */
  async getStatusChanges(recallBotId: string): Promise<{ code: string; subCode: string | null; at: string }[]> {
    const bot = await this.call("GET", `/api/v1/bot/${encodeURIComponent(recallBotId)}/`);
    const list: any[] = Array.isArray(bot?.status_changes) ? bot.status_changes : [];
    return list
      .filter((x) => typeof x?.code === "string")
      .map((x) => ({ code: x.code, subCode: typeof x.sub_code === "string" ? x.sub_code : null, at: typeof x.created_at === "string" ? x.created_at : new Date().toISOString() }));
  }

  async getAudioUrl(recallBotId: string): Promise<string | null> {
    const bot = await this.call("GET", `/api/v1/bot/${encodeURIComponent(recallBotId)}/`);
    const recordings: any[] = Array.isArray(bot?.recordings) ? bot.recordings : [];
    for (const rec of recordings) {
      // 近道：recordings[].media_shortcuts.audio_mixed.data.download_url（形はドキュメントで未確認）
      const short = rec?.media_shortcuts?.audio_mixed;
      const url = short?.data?.download_url;
      if (typeof url === "string" && url) return url;
    }
    for (const rec of recordings) {
      if (!rec?.id) continue;
      // ドキュメントに明記された方法：GET /api/v1/audio_mixed/?recording_id=... → results[].data.download_url
      const list = await this.call("GET", `/api/v1/audio_mixed/?recording_id=${encodeURIComponent(rec.id)}`);
      const results: any[] = Array.isArray(list?.results) ? list.results : Array.isArray(list) ? list : [];
      for (const r of results) {
        const url = r?.data?.download_url;
        if (typeof url === "string" && url) return url;
      }
    }
    return null;
  }

  /** 録画（video_mixed）の URL。作っている途中なら "pending"、頼んでいない（前のボット）なら null */
  async getVideoUrl(recallBotId: string): Promise<string | "pending" | null> {
    const bot = await this.call("GET", `/api/v1/bot/${encodeURIComponent(recallBotId)}/`);
    const recordings: any[] = Array.isArray(bot?.recordings) ? bot.recordings : [];
    let asked = false;
    for (const rec of recordings) {
      const short = rec?.media_shortcuts?.video_mixed;
      if (short) asked = true;
      const url = short?.data?.download_url;
      if (typeof url === "string" && url) return url;
    }
    for (const rec of recordings) {
      if (!rec?.id) continue;
      const list = await this.call("GET", `/api/v1/video_mixed/?recording_id=${encodeURIComponent(rec.id)}`);
      const results: any[] = Array.isArray(list?.results) ? list.results : Array.isArray(list) ? list : [];
      for (const r of results) {
        asked = true;
        const url = r?.data?.download_url;
        if (typeof url === "string" && url) return url;
      }
    }
    return asked ? "pending" : null;
  }

  async fetchVideo(recallBotId: string) {
    const url = await this.getVideoUrl(recallBotId);
    if (url === null || url === "pending") return url;
    const res = await this.fetchImpl(url);
    if (!res.ok || !res.body) throw new RecallError(`録画の取得に失敗 → ${res.status}`, res.status, "");
    const len = res.headers.get("content-length");
    return { body: res.body as ReadableStream<Uint8Array>, contentType: res.headers.get("content-type") || "video/mp4", contentLength: len ? Number(len) : null };
  }

  async fetchAudio(recallBotId: string) {
    const url = await this.getAudioUrl(recallBotId);
    if (!url) return null;
    // download_url は署名付き（期限あり）なので、毎回取り直してから取得する。Authorization は付けない。
    const res = await this.fetchImpl(url);
    if (!res.ok || !res.body) throw new RecallError(`音声の取得に失敗 → ${res.status}`, res.status, "");
    const len = res.headers.get("content-length");
    return {
      body: res.body as ReadableStream<Uint8Array>,
      contentType: res.headers.get("content-type") || "audio/mpeg",
      contentLength: len ? Number(len) : null,
    };
  }

  async deleteMedia(recallBotId: string): Promise<void> {
    try {
      await this.call("POST", `/api/v1/bot/${encodeURIComponent(recallBotId)}/delete_media/`);
    } catch (e) {
      // 409 = 削除処理がすでに進行中。成功とみなす。
      if (e instanceof RecallError && e.status === 409) return;
      throw e;
    }
  }
}

// ---------------------------------------------------------------- Webhook の解釈

/**
 * Recall の Webhook 本文を解釈する。
 * 形（bot-status-change-events）: { event: "bot.<code>", data: { data: { code, sub_code, updated_at }, bot: { id, metadata } } }
 */
export function parseRecallWebhook(payload: any): { status?: RecallStatusEvent; media?: RecallMediaEvent } {
  const event = typeof payload?.event === "string" ? payload.event : "";
  const data = payload?.data ?? {};
  const botObj = data.bot ?? {};
  const recallBotId = typeof botObj.id === "string" ? botObj.id : null;
  const myrecBotId = typeof botObj.metadata?.myrec_bot_id === "string" ? botObj.metadata.myrec_bot_id : null;
  if (event.startsWith("bot.")) {
    const inner = data.data ?? {};
    const code = typeof inner.code === "string" ? inner.code : event.slice(4);
    return {
      status: {
        recallBotId,
        myrecBotId,
        code,
        subCode: typeof inner.sub_code === "string" ? inner.sub_code : null,
        at: typeof inner.updated_at === "string" ? inner.updated_at : new Date().toISOString(),
      },
    };
  }
  // recording.done / audio_mixed.done など（名前と形は未確認）。ボットが分かれば音声の取り直しのきっかけに使う。
  if (event) return { media: { recallBotId, myrecBotId, event } };
  return {};
}

// ---------------------------------------------------------------- 状態と文言

/** Recall の状態コード → myrec の状態。null は状態を変えない（記録だけ）。 */
export function mapRecallCode(code: string): BotState | "call_ended" | "recall_done" | "fatal" | null {
  switch (code) {
    case "ready": // 旧 API の作成直後
    case "joining_call":
      return "preparing";
    case "in_waiting_room":
      return "waiting";
    case "in_call_not_recording":
    case "recording_permission_denied": // 入室済みだが録音できていない
      return "joined";
    case "in_call_recording":
      return "recording";
    case "call_ended":
      return "call_ended";
    case "done":
      return "recall_done";
    case "fatal":
      return "fatal";
    default:
      return null; // recording_permission_allowed, breakout_room_* など
  }
}

export const WAITING_TIMEOUT_MESSAGE = "待ち時間切れ：主催者が15分以内に入室を許可しませんでした";

/** call_ended のうち「録音に至らなかった」ことが確実なサブコード → 失敗の文言。 */
export function callEndedFailure(subCode: string | null): string | null {
  switch (subCode) {
    case "bot_kicked_from_waiting_room":
      return "入室拒否：主催者が入室を許可しませんでした";
    case "timeout_exceeded_waiting_room":
    case "call_ended_by_platform_waiting_room_timeout":
      return WAITING_TIMEOUT_MESSAGE;
    case "meeting_not_started":
      return "会議がまだ始まっていません";
    case "timeout_exceeded_noone_joined":
      return "誰も参加しなかったため退出しました";
    case "timeout_exceeded_recording_permission_denied":
      return "録音の許可が出ませんでした：主催者に、Zoom の設定で参加者のローカル録画を許可してもらってください。Mac の文字起こし（ボットなし）なら録れます";
    default:
      return null;
  }
}

/** fatal のサブコード → 人が読める日本語。 */
export function fatalMessage(subCode: string | null): string {
  const s = subCode ?? "";
  const table: Record<string, string> = {
    meeting_not_found: "URL無効：この URL の会議が見つかりません",
    meeting_link_invalid: "URL無効：会議の URL が正しくありません",
    meeting_link_expired: "URL無効：会議の URL の期限が切れています",
    webex_join_meeting_error: "URL無効：会議の URL が正しくありません",
    meeting_not_accessible: "会議に入れませんでした",
    zoom_meeting_not_accessible: "会議に入れませんでした",
    meeting_password_incorrect: "会議のパスワードが違います",
    webex_password_required: "会議のパスワードが必要です",
    webex_pin_required: "会議の PIN が必要です",
    meeting_requires_registration: "事前登録が必要な会議のため入れませんでした",
    zoom_registration_required: "事前登録が必要な会議のため入れませんでした",
    meeting_requires_sign_in: "サインインした人だけが入れる会議のため入れませんでした。Mac の文字起こし（ボットなし）なら録れます",
    zoom_sso_login_required: "サインインした人だけが入れる会議のため入れませんでした。Mac の文字起こし（ボットなし）なら録れます",
    zoom_email_required: "メールアドレスの入力が必要な会議のため入れませんでした",
    microsoft_teams_sign_in_credentials_missing: "サインインした人だけが入れる会議のため入れませんでした。Mac の文字起こし（ボットなし）なら録れます",
    google_meet_organisation_restricted: "組織内の人だけが入れる会議のため入れませんでした。主催者に外部の参加を許可してもらうか、Mac の文字起こし（ボットなし）で録ってください",
    zoom_authorized_participants_only: "許可された人だけが入れる会議のため入れませんでした",
    meeting_locked: "会議がロックされています",
    meeting_full: "会議が満員です",
    meeting_ended: "会議はすでに終了しています",
    meeting_not_started: "会議がまだ始まっていません",
    google_meet_bot_blocked: "入室拒否：会議の設定でボットの参加が禁止されています。Mac の文字起こし（ボットなし）なら録れます",
    zoom_bot_blocked: "入室拒否：会議の設定でボットの参加が禁止されています。Mac の文字起こし（ボットなし）なら録れます",
    google_meet_knocking_disabled: "入室拒否：参加リクエストが無効になっている会議です。主催者に参加リクエストを有効にしてもらうか、Mac の文字起こし（ボットなし）で録ってください",
    zoom_web_disallowed: "入室拒否：主催者がブラウザからの参加を禁止しています",
    google_meet_permission_denied_breakout: "入室拒否：ブレイクアウトルームに入れませんでした",
    failed_to_launch_in_time: "ボットの起動が間に合いませんでした（Recall 側の障害）",
    // 対処が分かるもの：主催者に何を頼むか、またはボットなしで録る
    zoom_obf_or_zak_missing_or_invalid: "社外の Zoom 会議に入れませんでした：Zoom の決まりで、ボットはサインインが必要になりました。Mac の文字起こし（ボットなし）なら録れます",
    zoom_anonymous_join_not_allowed: "社外の Zoom 会議に入れませんでした：Zoom の決まりで、ボットはサインインが必要になりました。Mac の文字起こし（ボットなし）なら録れます",
    zoom_obf_user_not_in_meeting: "Zoom に入れませんでした：ボットを呼んだ人が会議にいません。先に会議に入ってから呼んでください",
    google_meet_sign_in_missing_login_credentials: "Google アカウントでのサインインが必要な会議のため入れませんでした。Mac の文字起こし（ボットなし）なら録れます",
    google_meet_watermark_kicked: "会議の途中で透かし（録画の制限）が有効になり、ボットが退出させられました。Mac の文字起こし（ボットなし）なら録れます",
    microsoft_teams_sign_in_failed: "Teams へのサインインに失敗したため入れませんでした。Mac の文字起こし（ボットなし）なら録れます",
  };
  if (table[s]) return table[s];
  if (s.startsWith("zoom_")) return `Zoom への参加に失敗しました（${s}）`;
  if (s.startsWith("google_meet_")) return `Google Meet への参加に失敗しました（${s}）`;
  if (s.startsWith("microsoft_teams_")) return `Teams への参加に失敗しました（${s}）`;
  return s ? `ボットでエラーが起きました（${s}）` : "ボットでエラーが起きました";
}

/** ボット作成時に Recall が返したエラー → 文言。 */
export function createErrorMessage(e: unknown): string {
  if (e instanceof RecallError) {
    if (e.status === 400 && /meeting_url/i.test(e.body)) return "URL無効：Recall が会議の URL を受け付けませんでした";
    if (e.status === 401 || e.status === 403) return "サーバーの Recall 設定に誤りがあります（API キー）";
    if (e.status === 429) return "Recall が混み合っています。少し待ってからもう一度呼んでください";
    return `ボットを作成できませんでした（Recall ${e.status}）`;
  }
  return "ボットを作成できませんでした（Recall に接続できません）";
}
