// CONTRACTS.md 3.1 / 4 の型。
export type BotState = "none" | "preparing" | "waiting" | "joined" | "recording" | "ingesting" | "done" | "failed";

export interface Bot {
  id: string;
  meetingId: string;
  status: BotState;
  recallBotId: string | null;
  recordingStartedAt: string | null;
  audioReady: boolean;
  error: string | null;
  events: { status: string; at: string }[];
}

/** Recall（または模擬）から届いた状態変化を、正規化したもの。 */
export interface RecallStatusEvent {
  recallBotId: string | null;
  /** 作成時に metadata に入れた myrec 側のボット ID（Webhook が作成応答より先に届いたとき用）。 */
  myrecBotId: string | null;
  /** Recall の状態コード（例: "in_call_recording"）。 */
  code: string;
  subCode: string | null;
  /** RFC 3339。 */
  at: string;
}

/** Webhook のうち、状態変化以外（録音・音声の準備完了など）。 */
export interface RecallMediaEvent {
  recallBotId: string | null;
  myrecBotId: string | null;
  event: string;
}

export interface CreateBotOptions {
  myrecBotId: string;
  meetingUrl: string;
  botName: string;
  chatMessage: string | null;
  waitingRoomTimeoutSec: number;
}

/** Recall とのやり取りはすべてこの形に閉じ込める（src/recall.ts が本物、src/mock.ts が模擬）。 */
export interface RecallAdapter {
  createBot(opts: CreateBotOptions): Promise<{ recallBotId: string }>;
  leaveCall(recallBotId: string): Promise<void>;
  /** 音声のダウンロード URL。まだ用意できていなければ null。 */
  getAudioUrl(recallBotId: string): Promise<string | null>;
  /** 音声を取得する（本物は署名付き URL を fetch、模擬は生成した WAV）。 */
  fetchAudio(recallBotId: string): Promise<{ body: ReadableStream<Uint8Array> | Uint8Array; contentType: string; contentLength: number | null } | null>;
  /** 録画を取得する。作っている途中なら "pending"、録画がない（頼んでいない）なら null。 */
  fetchVideo?(recallBotId: string): Promise<{ body: ReadableStream<Uint8Array> | Uint8Array; contentType: string; contentLength: number | null } | "pending" | null>;
  deleteMedia(recallBotId: string): Promise<void>;
  /** 17.35 Recall が持っているボットの状態の履歴（Webhook が届かなかったときの照合用）。ボットがなければ RecallError(404) */
  getStatusChanges?(recallBotId: string): Promise<{ code: string; subCode: string | null; at: string }[]>;
  /** 模擬モードでは、状態変化をここから流す。本物は Webhook 経由なので使わない。 */
  onStatus?(handler: (ev: RecallStatusEvent) => void): void;
  close?(): void;
}

export class RecallError extends Error {
  status: number;
  body: string;
  constructor(message: string, status: number, body: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}
