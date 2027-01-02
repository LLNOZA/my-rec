// CONTRACTS.md 3.1 と同じ型（Rust 側は serde の camelCase）

export type Speaker = "me" | "browser";
export type EngineId = "mac" | "openai";
export type RunState = "starting" | "running" | "degraded" | "reconnecting" | "stopping" | "stopped" | "failed";
export type BotState = "none" | "preparing" | "waiting" | "joined" | "recording" | "ingesting" | "done" | "failed";
export type MeetingStatus = "active" | "ended" | "interrupted";

export interface MeetingSummary {
  id: string;
  title: string;
  startedAt: string;
  durationMin: number | null;
  hasTranscript: boolean;
  hasRecording: boolean;
  /** 9章：録画（動画）がある */
  hasVideo?: boolean;
  hasSummary?: boolean;
  /** 17.89 撮った・貼った画像の枚数 */
  captureCount?: number;
  /** 9章：相手（参加者の名前） */
  people?: string | null;
  /** 参加者のメールアドレス（「、」区切り） */
  emails?: string | null;
  meetingUrl?: string | null;
  /** 一覧に出す要約の頭（要約の概要 ＞ 要約 ＞ 議事メモ。160 文字まで） */
  summaryText?: string | null;
  status: MeetingStatus;
  /** 17.18 結び付けた予定（予定から始めた・あとから紐付けた）。detached は「時刻だけで結び付けない」 */
  calendarEvent?: CalendarLink | null;
}
/** 17.18 記録と予定の結び付け */
export interface CalendarLink {
  id?: string;
  uid?: string | null;
  calendarId?: string | null;
  title?: string;
  start?: string;
  end?: string;
  detached?: boolean;
}

export interface Utterance {
  id: string;
  meetingId: string;
  speaker: Speaker;
  speakerName?: string | null;
  startMs: number;
  endMs: number;
  text: string;
  engine: string;
  finalizedAt: string;
  revision: number;
  hidden: boolean;
}

export interface Track {
  kind: "mic" | "browser";
  state: "running" | "failed" | "stopped";
  device: string | null;
  /** 録音の場所（Mac アプリは手元のファイル、ブラウザ版は期限つき URL）。なければ再生できない */
  audioPath?: string | null;
}

export interface TranscriptionRun {
  id: string;
  engine: EngineId;
  state: RunState;
  startedMs: number;
  stoppedMs: number | null;
  tracks: Track[];
}

export interface BotSession {
  state: BotState;
  botId: string | null;
  recordingStartedAt: string | null;
  recordingOffsetMs: number | null;
  audioPath: string | null;
  error: string | null;
}

export interface Meeting {
  id: string;
  title: string;
  meetingUrl: string | null;
  startedAt: string;
  endedAt: string | null;
  status: MeetingStatus;
}

/** 6.5：スリープなどで記録が途切れた区間（会議内の ms） */
export interface Gap {
  startMs: number;
  endMs: number;
}

export interface MeetingDetail {
  meeting: Meeting;
  utterances: Utterance[];
  runs: TranscriptionRun[];
  bot: BotSession;
  gaps?: Gap[];
  /** 9章：会議の追加情報（CRM などが同期で足したもの） */
  extra?: MeetingExtra;
  /** 9章：発言 ID → 話者名 */
  speakerNames?: Record<string, string>;
}

/** 録画・音声ファイルの参照（myrec の置き場のファイル名、または期限つき URL） */
export interface MediaRef {
  file?: string | null;
  url?: string | null;
  status?: "ready" | "processing" | "expired" | null;
  expiresAt?: string | null;
}

/** 17.7：論点整理モードの論点 */
export type IssueStatus = "decided" | "discussing" | "pending";
export interface Issue {
  id: string;
  title: string;
  status: IssueStatus;
  summary: string;
  todos: { text: string; owner: string }[];
  open: string;
  /** 話し始めた時刻（"13:28"） */
  at: string;
  edited?: boolean;
}
export interface IssuesState {
  purpose: string;
  current: string;
  issues: Issue[];
  updatedAt?: string;
  count?: number;
}
/** 17.7：会議を終えたときの議事メモ */
export interface MinutesData {
  purpose: string;
  decisions: { text: string; at: string }[];
  todos: { text: string; owner: string; due: string; done?: boolean; touched?: boolean }[];
  topics: { title: string; status: IssueStatus; body: string }[];
  pending: string[];
  next: string;
}
export interface MinutesDoc {
  data: MinutesData;
  text: string;
  generatedAt: string;
  model?: string | null;
  /** 17.85 利用者が文を直した（作り直す前に確かめる） */
  edited?: boolean;
}

/** 17.8：会議中に撮った画面（字幕の流れの中に挟む） */
export interface CaptureItem {
  id: string;
  /** 会議の開始からの ms */
  ms: number;
  /** 置き場のファイル名（cap-<id>.jpg） */
  file: string;
  width?: number;
  height?: number;
  /** 何を撮ったか（「zoom.us：ミーティング」など） */
  source?: string;
  uploaded?: boolean;
}
/** 17.8：撮る対象（Mac） */
export interface CaptureTarget {
  kind: "window" | "display";
  id: number;
  app: string;
  bundleId?: string;
  title: string;
  width: number;
  height: number;
  onScreen?: boolean;
}

/** 17.6：会議について Claude に聞いた質問と答え */
export interface QaItem {
  id: string;
  q: string;
  a: string;
  at: string;
  model?: string | null;
}

/** 17.12：すべての会議への質問の答え */
export interface AskAllSource {
  n: number;
  meetingId: string;
  title: string;
  startedAt: string;
}
export interface AskAllAnswer {
  answer: string;
  sources: AskAllSource[];
  /** 目録に入った会議の数 */
  meetings: number;
  model?: string | null;
}

/** 17.50 カンペ（お客さまとの打ち合わせ）・ブレスト（社内の話し合い） */
export type AssistMode = "cue" | "brainstorm";
export type AssistKind = "answer" | "check" | "caution" | "propose" | "idea" | "angle" | "question" | "organize";
export interface AssistComment {
  id: string;
  /** 反応した字幕の時刻（会議の開始からの ms） */
  ms: number;
  mode: AssistMode;
  kind: AssistKind;
  text: string;
  detail: string;
}
export interface AssistDoc {
  comments: AssistComment[];
  updatedAt: string;
}

/** 17.15 前提・議題（利用者が myrec の AI に伝えること） */
export interface MeetingPrep {
  agenda: string;
  premises: string;
}

export interface MeetingExtra {
  /** 17.15 前提・議題 */
  prep?: MeetingPrep;
  /** 17.90 ほかの道具から取り込んだもの */
  imported?: { at: string; kind: "text" | "audio" };
  /** 17.18 結び付けた予定 */
  calendarEvent?: CalendarLink;
  /** 会議名を付けたのは誰か（17.5）："ai"＝AI、"user"＝自分で直した。なければ予定の題名か既定の名前 */
  titleSource?: "ai" | "user";
  /** 17.6：この会議について Claude に聞いた質問と答え（古い順） */
  qa?: QaItem[];
  /** 17.8：会議中に撮った画面 */
  captures?: CaptureItem[];
  /** 17.7：論点整理モード（会議ごとに明示的にオン）・論点・議事メモ */
  issueMode?: boolean;
  issues?: IssuesState | null;
  /** 17.50 カンペモード・ブレストモード（会議ごと）と、出たコメント（古い順） */
  assistMode?: AssistMode | null;
  assist?: AssistDoc | null;
  minutes?: MinutesDoc | null;
  organizer?: { name: string; email?: string | null } | null;
  participants?: { name: string; email?: string | null }[];
  summary?: string | null;
  /** 15章：myrec が作った要約（決まったこと・課題・次にやること。各項目に根拠の時刻） */
  summaryData?: SummaryData | null;
  video?: MediaRef | null;
  audio?: MediaRef | null;
  crm?: { eventId?: string | null; recordingId?: string | null } | null;
  /** 自分のメモ（会議中・会議後に書く） */
  notes?: string | null;
  /** 印（会議の開始からの ms と、その時の発言） */
  highlights?: Highlight[];
}

export interface SummaryItem {
  text: string;
  /** 根拠の発言の時刻（会議の開始からの ms）。なければ null */
  ms: number | null;
  /** 決まったこと・次にやること：はっきり合意されていない（要確認） */
  tentative?: boolean;
}
export interface SummaryData {
  v: number;
  overview: string;
  decisions: SummaryItem[];
  issues: SummaryItem[];
  todos: (SummaryItem & { owner: string | null; due: string | null; done?: boolean; touched?: boolean })[];
  generatedAt: string;
  model: string;
  edited?: boolean;
  /** 17.85 AI の要約はまだで、次にやることだけを自分で書いた */
  manual?: boolean;
  truncated?: boolean;
}

export interface Highlight {
  ms: number;
  text?: string | null;
}

export interface Settings {
  micDeviceUid: string | null;
  browser: string;
  voiceProcessing: boolean;
  defaultEngine: EngineId;
  fallbackToOpenai: boolean;
  language: "ja-JP" | "en-US";
  openaiKeySet: boolean;
  /** この Mac にキーがなく、サーバー（ブラウザ版で入れたキー）を使っている */
  openaiKeyFromServer?: boolean;
  botName: string;
  botChatMessage: boolean;
  serverUrl: string;
  serverTokenSet: boolean;
  keepLocalAudioDays: number | null;
  /** 6.2：既定 false。ON で予定を読み、開始1分前に通知 */
  calendarEnabled: boolean;
  /** 6.2：既定 true。⌃⌥R 文字起こしの開始・停止、⌃⌥B ボットを呼ぶ画面へ */
  shortcutsEnabled: boolean;
  /** 既定 false。Mac にログインしたとき自動で起動する（Mac アプリだけ） */
  launchAtLogin: boolean;
  /** 15章：既定 false。会議を終えたら自動で要約を作る（字幕を OpenAI に送る。Mac アプリだけ） */
  autoSummary?: boolean;
  /** 17.5：会議を終えたら AI で会議名を付ける（既定オン） */
  autoTitle?: boolean;
  /** 16章：既定 true。起動時と 6 時間ごとに新しい版を確かめる（Mac アプリだけ） */
  autoUpdateCheck?: boolean;
  /** 7章：既定 false。会議と字幕の控えをクラウド（ボット用サーバー）に置き、ほかの Mac と同期 */
  cloudSync: boolean;
  /** 7章：既定 false。音声ファイルもクラウドに置く（サーバーに R2 が要る） */
  cloudSyncAudio: boolean;
  /** クラウド同期のオン・オフをユーザーが決めたか（コアが管理） */
  cloudSyncDecided?: boolean;
  /** 13章 ログイン中のユーザー（表示用） */
  accountUserId?: string;
  accountEmail?: string;
  accountName?: string;
  accountRole?: string;
  /** 17.13：ほかのアプリがマイクを使い始めたら、記録するか尋ねる（既定オン。Mac アプリだけ） */
  detectEnabled?: boolean;
  /** 17.13：アプリごと（zoom・teams・browser・slack・other など）の "off" | "notify" | "auto" */
  detectModes?: Record<string, DetectMode>;
  /** 17.13：会議が終わったようなとき */
  detectEnd?: "ask" | "auto" | "off";
  /** 17.16 カレンダーの画面で隠したカレンダー（ID） */
  hiddenCalendars?: string[];
  /** カレンダーの色を変えたもの（ID → "#rrggbb"。"myrec" は myrec の記録） */
  calendarColors?: Record<string, string>;
}
export type DetectMode = "off" | "notify" | "auto";

/** 17.13 右上の知らせ */
export interface CallPrompt {
  id: string;
  type: "start" | "end" | "error" | "join";
  title: string;
  body: string;
  app?: string;
  key?: string;
  bundle?: string;
  url?: string | null;
  event?: { id: string; title: string; start: string; end: string } | null;
  auto?: boolean;
  /** 秒。start+auto なら記録を始めるまで、end なら止めるまで */
  countdown?: number;
  /** 秒。始まりの知らせを出しておく時間 */
  showFor?: number;
  meetingId?: string;
}

/** 7.5 クラウド同期の状態 */
export interface SyncStatus {
  state: "off" | "idle" | "syncing" | "error";
  lastSyncedAt: string | null;
  message: string | null;
  pending: number;
  filesAvailable: boolean | null;
}

// 6.2 カレンダーと利用量
export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  url: string | null;
  calendar: string | null;
  /** 17.16 カレンダーの ID（17.40 参加のアカウントを引く） */
  calendarId?: string | null;
  attendees?: { name: string; email: string | null }[];
  /** 17.18 予定の共通 ID（Google の iCalUID・Mac の外部 ID）。17.37 議題・前提の鍵にも使う */
  uid?: string | null;
  /** 繰り返しの予定の 1 回か（17.37 鍵を回ごとにする） */
  recurring?: boolean;
}
/** 17.37 予定・会議に付けた資料 */
export interface PrepFile {
  id: string;
  /** 予定からの引き継ぎと区別し、会議に直接追加した分だけ会議用の登録も外す */
  meetingUpload?: boolean;
  name: string;
  type: string;
  size: number;
  /** AI に渡すか */
  ai: boolean;
  /** 文字を取り出せた（Word・Excel・PowerPoint・テキスト） */
  text?: boolean;
  addedAt?: string;
}
/** 17.37 予定の議題・前提と資料（サーバーに置き、全端末で同じ） */
export interface EventPrepData {
  key?: string;
  agenda: string;
  premises: string;
  files: PrepFile[];
  updatedAt?: string | null;
}
export interface Usage {
  /** "2026-11" */
  month: string;
  botMinutes: number;
  limitMinutes: number | null;
}
/** find_meeting_url の戻り値 */
export interface FoundUrl {
  browser?: string;
  url: string | null;
  title: string | null;
  reason?: string;
}

export type NoticeKind =
  | "permission"
  | "track_failed"
  | "reconnecting"
  | "echo"
  | "bot_waiting"
  | "bot_failed"
  | "ingesting"
  | "recovered"
  | "engine_unavailable"
  | "openai_key"
  | "upcoming"
  | "upload"
  /** 17.1：録音中にマイクの音がまったく来ない／どの音も小さいまま */
  | "silence_mic"
  | "silence_all"
  | "browser_no_audio"
  | "browser_silent_after_change"
  /** 選んだブラウザが鳴らず、別のブラウザが鳴っていたので取り込み先を切り替えた（または切り替えられなかった） */
  | "browser_switched"
  /** AI の会議名を付けられなかった（17.5） */
  | "title_failed"
  /** これまでの会議から単語登録を自動で作った */
  | "vocab_seeded"
  /** 議事メモを作れなかった（17.7） */
  | "minutes_failed"
  /** 消えた知らせ（コアが dismiss したときに送る形） */
  | "dismissed";

export interface Notice {
  id: string;
  kind: NoticeKind;
  meetingId: string | null;
  title: string;
  body: string;
  actions: { id: string; label: string }[];
}

export type ExportFormat = "txt" | "md" | "srt" | "vtt";

/** ヘルパーの list_inputs の要素 */
export interface InputDevice {
  uid: string;
  name: string;
  default: boolean;
}
/** ヘルパーの list_browsers の要素 */
export interface BrowserApp {
  name: string;
  bundle_prefixes: string[];
  running: boolean;
}

// 3.3 事件
export interface SpeechmaticsKeyInfo {
  configured: boolean;
  updatedAt: string | null;
  verified: boolean | null;
}
export interface SpeechmaticsStatus extends SpeechmaticsKeyInfo {
  scope: "account" | "local";
  hasLocal: boolean;
  syncError: string | null;
  hasExisting: boolean;
  meetingId: string | null;
  active: boolean;
}

export interface EventMap {
  /** 起動直後にキーチェーンを読み終えたときなど、設定の一部が変わった */
  settings_changed: Record<string, never>;
  utterance: Utterance;
  speechmatics_state: { meetingId: string; active: boolean; error?: string | null };
  speechmatics_partial: Pick<Utterance, "meetingId" | "speaker" | "speakerName" | "text">;
  speaking: { meetingId: string; speaker: Speaker; active: boolean };
  levels: { meetingId: string; mic: number; browser: number };
  run_state: { meetingId: string; run: TranscriptionRun };
  bot_state: { meetingId: string; bot: BotSession };
  queue: { meetingId: string; pending: number };
  notice: Notice;
  meeting_changed: { meetingId: string };
  /** 15章：全体ショートカット（⌃⌥M）で印が付いた */
  highlights_changed: { meetingId: string; highlights: Highlight[] };
  /** 16章：新しい版の確認・入れ替えの状態 */
  update_state: UpdateState;
  /** 6.2：コアがショートカットや通知から画面を移す */
  navigate: { route: string; focus?: "bot" | "url"; fromStart?: boolean };
  call_prompt: CallPrompt | null;
  calendar_changed: Record<string, never>;
  terms_fixed: { meetingId: string; batch: string; count: number; pairs: { from: string; to: string }[] };
  /** 6.5：記録の中断 */
  gap: { meetingId: string; gap: Gap };
  /** 7.5：クラウド同期の状態が変わった */
  sync_state: SyncStatus;
  /** 10章：音声の確認の音量（0〜1） */
  audio_target_changed: { target: string | null };
  audio_test: { mic: number; browser: number };
  /** 10章：音声の確認で、取り込みの状態が変わった */
  audio_test_track: { track: "mic" | "browser"; state: "running" | "failed" | "stopped"; detail: string | null };
  /** 10章：音声の確認で文字になった（ブラウザ版は話すたびに届く） */
  audio_test_text: { text: string; track: "mic" | "browser" };
  /** 17.11：会議の追加情報が変わった（_remote：ほかの端末から届いた） */
  /** fromEvent：予定の議題・前提を会議に写した（value は会議に書いてあった分と合わせた中身、fromEvent は予定の分だけ） */
  extra_changed: { meetingId: string; key: string; value: unknown; _remote?: boolean; fromEvent?: Partial<MeetingPrep & { files?: PrepFile[] }> };
  /** 17.9：マイクのミュートが変わった */
  mic_muted: { meetingId: string; muted: boolean };
  /** 17.8：キャプチャが増えた */
  /** removed：消した画像の ID（17.91） */
  captures_changed: { meetingId: string; captures: CaptureItem[]; removed?: string };
  /** 17.8：⌃⌥S で撮れなかった（対象が未選択など） */
  capture_failed: { meetingId: string; message: string };
  /** 17.7：論点が更新された */
  issues_changed: { meetingId: string; issues: IssuesState };
  /** 17.7：論点の更新中・議事メモを作っている・失敗した */
  issues_state: { meetingId: string; state: "updating" | "minutes" | "error"; message?: string };
  /** 17.50：カンペ・ブレストのコメントが増えた */
  assist_changed: { meetingId: string; assist: AssistDoc };
  /** 17.50：コメントを考えている・考え終えた・失敗した */
  assist_state: { meetingId: string; state: "thinking" | "idle" | "error"; message?: string };
}
export type EventName = keyof EventMap;

/** 8.1 サーバーの設定（値は返らない。入っているかだけ） */
export interface ServerConfig {
  openaiKeySet: boolean;
  /** 15章：Claude（Anthropic）の API キー（要約で使う）が入っているか */
  anthropicKeySet?: boolean;
  recallKeySet: boolean;
  webhookSecretSet: boolean;
  region: string;
  fixedByEnv: ("recallApiKey" | "recallWebhookSecret" | "recallRegion")[];
  webhookUrl: string;
  mode: "live" | "mock";
  /** キーを変えられるか（管理者だけ）。古いサーバーでは無い */
  canEdit?: boolean;
  /** 17.17 Google カレンダーと直接つなぐ設定 */
  googleConfigured?: boolean;
  googleClientId?: string | null;
  googleRedirectUri?: string;
}

/** 13章 ユーザー */
export interface AccountUser {
  id: string;
  email: string;
  name: string;
  role: "admin" | "member";
  createdAt: string;
  disabled: boolean;
}

/** 9章 カレンダーの1件（myrec の会議、または CRM の予定） */
/** 17.16 Mac の「カレンダー」のカレンダー（Google などのアカウントごと） */
/** 17.65 日程調整リンクの設定（サーバーに 1 人 1 つ） */
export interface BookingSettings {
  title: string;
  durationMin: number;
  bufferMin: number;
  meet: boolean;
  /** 予約を入れる Google のカレンダー */
  calendarId: string;
  /** 明日から何日ぶん */
  days: number;
  dayStart: string;
  dayEnd: string;
  skipWeekend: boolean;
  skipHoliday: boolean;
  tzOffsetMin: number;
}
export interface BookingLink extends BookingSettings {
  url: string;
  /** 今は相手が予約できないときの理由（サーバーが確かめる）。保存したあとは null */
  problem?: string | null;
}

export interface MacCalendar {
  id: string;
  title: string;
  color: string;
  /** アカウント（Google ならメールアドレス） */
  account: string;
  accountId: string;
  kind: string;
  writable: boolean;
  default: boolean;
  /** 17.17 Google と直接つないだアカウントのカレンダーなら "google" */
  source?: "mac" | "google";
  /** 色を変えたときの元の色（画面だけ） */
  baseColor?: string;
}
/** 17.17 Google と直接つないだアカウント */
export interface GoogleAccount {
  id: string;
  email: string;
  /** "reconnect"：許可が切れた（つなぎ直す） */
  broken: string | null;
}
/** 17.16 Mac の「カレンダー」の予定（17.17 Google と直接つないだ予定も同じ形） */
export interface MacEvent {
  id: string;
  calendarId: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  notes: string;
  url: string | null;
  attendees: { name: string; email: string | null; response?: string; self?: boolean; organizer?: boolean }[];
  organizerIsSelf: boolean;
  recurring: boolean;
  writable: boolean;
  /** 17.17 Google と直接つないだ予定なら "google"（招待を送るか選べる・参加者を足せる・Meet・出欠） */
  source?: "mac" | "google";
  htmlLink?: string;
  meet?: string | null;
  /** 自分の出欠（招かれた予定）：accepted・tentative・declined・needsAction */
  myResponse?: string | null;
  /** 保存のとき Google Meet を付ける */
  addMeet?: boolean;
  /** 予定の共通の ID（Google の iCalUID・Mac の外部 ID）。同じ予定をまとめるのに使う */
  uid?: string | null;
  /** まとめた同じ予定が、ほかに入っているカレンダー（画面だけ） */
  alsoIn?: string[];
  /** 17.23 予定あり（false なら空き） */
  busy?: boolean;
  /** 17.23 リマインダー（何分前）。null はカレンダーの既定（Google）、-1 はなし */
  reminder?: number | null;
  /** 17.53 予定の色（"#rrggbb"）。null・なしはカレンダーの色。Google は Google に、Mac はこの Mac に置く */
  color?: string | null;
}
export type SendUpdates = "all" | "externalOnly" | "none";
/** 17.20 繰り返しの予定：この予定・これ以降・すべて */
export type RepeatScope = "this" | "following" | "all";

export interface CalendarItem {
  id: string;
  source: "myrec" | "crm" | "mac";
  /** 17.16 Mac の予定のとき：予定そのものと、カレンダーの色 */
  event?: MacEvent;
  color?: string;
  /** 17.53 予定の色を変えたときの、カレンダーの色（題名の前の丸に出す） */
  calColor?: string;
  title: string;
  start: string;
  end: string | null;
  durationMin: number | null;
  /** 開く会議（myrec に記録がある、または取り込み済みの CRM の予定） */
  meetingId: string | null;
  hasTranscript: boolean;
  hasRecording: boolean;
  hasVideo: boolean;
  status: MeetingStatus | null;
  /** 記録の状態（CRM）：ready / processing / expired / none */
  state: "ready" | "processing" | "expired" | "none";
  /** 相手（参加者の名前をつないだもの） */
  people?: string | null;
  hasSummary?: boolean;
  /** 「参加」で開く会議の URL */
  meetingUrl?: string | null;
  /** 17.18 記録（myrec の会議）が結び付けた予定 */
  link?: CalendarLink | null;
}

/** 10章：許可の状態 */
export type PermState = "granted" | "denied" | "restricted" | "undetermined" | "not_needed" | "test" | "unknown" | "prompt";
export interface Permissions {
  mic?: PermState;
  speech?: PermState;
  calendar?: PermState;
  systemAudio?: PermState;
  error?: string;
}

/** 16章：アプリの更新 */
export interface UpdateState {
  /** idle：確かめていない／最新、available：新しい版がある、downloading：入れ替え中、error */
  state: "idle" | "checking" | "available" | "downloading" | "error";
  current: string;
  version: string | null;
  notes: string | null;
  message: string | null;
  checkedAt: string | null;
}

// ---- 17.69 会社・人のマスタと、会議とのひもづけ ----
export interface DirProfileData {
  profile?: Record<string, string>;
  profileMeta?: Record<string, { source: "user" | "ai"; meetingId: string | null; updatedAt: string; locked: boolean }>;
}
export interface DirCompany extends DirProfileData {
  id: string;
  name: string;
  kind: "external" | "internal";
  domains: string[];
  note: string;
  /** 利用者が名前を決めた（AI は変えられない） */
  nameLocked: boolean;
  createdBy: "auto" | "user" | "ai";
  people: number;
  meetings: number;
  lastMeetingAt: string | null;
  updatedAt: string;
}
export interface DirPerson extends DirProfileData {
  id: string;
  name: string;
  emails: string[];
  companyId: string | null;
  companyName: string | null;
  title: string;
  note: string;
  nameLocked: boolean;
  companyLocked: boolean;
  createdBy: "auto" | "user" | "ai";
  /** ログインしている本人 */
  self: boolean;
  meetings: number;
  lastMeetingAt: string | null;
  updatedAt: string;
}
export interface DirMeetingHead {
  id: string;
  title: string;
  startedAt: string;
}
export type DirEventRef = Pick<MacEvent, "id" | "uid" | "calendarId" | "start">;
export type DirEventLinks = { people: DirPerson[]; companies: DirCompany[] };
export interface DirMeetingLinks extends DirMeetingHead {
  people: (DirPerson & { label: string; source: "auto" | "user" | "ai" })[];
  /** source が derived のものは、人の所属から出ている */
  companies: (DirCompany & { source: "derived" | "user" | "ai" })[];
  /** メールアドレスがなく、まだだれにもつないでいない名前 */
  unresolved: { name: string; kind: "organizer" | "participant" | "speaker" }[];
  noCompany: { id: string; name: string; emails: string[] }[];
  reviewed: boolean;
  needs: boolean;
}
export interface DirOverview {
  companies: DirCompany[];
  people: DirPerson[];
  /** まだ整理していない会議の数 */
  unlinked: number;
  meetings: number;
  /** これまでの会議のうち、まだ読み込んでいない数（0 になるまで読み直す） */
  pending?: number;
}
export interface DirLogEntry {
  id: number;
  at: string;
  actor: "user" | "ai";
  /** 「自分」か、AI の URL に付けた名前 */
  by: string;
  op: string;
  summary: string;
  undoneAt: string | null;
  canUndo: boolean;
}

/** 17.70 録画の保存先（サーバーの /v1/storage） */
export interface StorageStatus {
  drive: {
    accountId: string;
    folderId: string;
    folderName: string;
    url: string;
    moving: boolean;
    movedFiles: number;
    movedBytes: number;
    lastError: string | null;
  } | null;
  /** 元の置き場（Cloudflare の R2）に残っている、この人の会議のファイル */
  left: { files: number; bytes: number };
  inDrive: { files: number; bytes: number };
  failed: { key: string; message: string }[];
  accounts: { id: string; email: string; broken: string | null }[];
  googleConfigured: boolean;
}
