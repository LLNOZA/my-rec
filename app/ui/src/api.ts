// 画面 ⇄ コア（CONTRACTS.md 3）。Tauri の中では invoke / listen、外ではダミー実装を使う。
import type { AskAllAnswer, StorageStatus, BookingLink, BookingSettings, DirCompany, DirEventLinks, DirEventRef, DirLogEntry, DirMeetingHead, DirMeetingLinks, DirOverview, DirPerson, CallPrompt, EventPrepData, GoogleAccount, MacCalendar, MacEvent, MeetingPrep, PrepFile, RepeatScope, SendUpdates,
  BotSession,
  CalendarItem,
  MediaRef,
  Permissions,
  BrowserApp,
  CalendarEvent,
  EngineId,
  EventMap,
  EventName,
  ExportFormat,
  FoundUrl,
  InputDevice,
  Meeting,
  MeetingDetail,
  MeetingSummary,
  Notice,
  ServerConfig,
  Settings,
  SpeechmaticsStatus,
  SyncStatus,
  TranscriptionRun,
  Usage,
  Utterance, SummaryData, UpdateState, Speaker, QaItem, IssuesState, MinutesDoc, CaptureItem, CaptureTarget, AssistMode, AssistComment } from "./types";
import { convertFileSrc, invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";

export type Unlisten = () => void;

export interface Backend {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  listen<K extends EventName>(event: K, handler: (payload: EventMap[K]) => void): Promise<Unlisten>;
  audioSrc(path: string): string | null;
}

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
/** ブラウザ版（vite build --mode web）。?web=1 でも試せる（開発用） */
export const isWeb =
  !isTauri && (import.meta.env.MODE === "web" || (typeof location !== "undefined" && new URLSearchParams(location.search).has("web")));

function tauriBackend(): Backend {
  return {
    invoke: <T,>(cmd: string, args?: Record<string, unknown>) => tauriInvoke<T>(cmd, args),
    listen: (event, handler) => tauriListen(event, (e) => handler(e.payload as never)),
    audioSrc: (path) => convertFileSrc(path),
  };
}

let backend: Backend | null = null;
let backendPromise: Promise<Backend> | null = null;

function getBackend(): Promise<Backend> {
  if (backend) return Promise.resolve(backend);
  if (!backendPromise) {
    backendPromise = (
      isTauri
        ? Promise.resolve(tauriBackend())
        : isWeb
          ? import("./web").then((m) => m.createWebBackend())
          : import("./mock").then((m) => m.createMockBackend())
    ).then(
      (b) => (backend = b),
    );
  }
  return backendPromise;
}

const base64 = (b: Blob) =>
  new Promise<string>((ok, ng) => {
    const r = new FileReader();
    r.onload = () => ok(String(r.result).split(",")[1] ?? "");
    r.onerror = () => ng(new Error("ファイルを読めませんでした"));
    r.readAsDataURL(b);
  });

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return (await getBackend()).invoke<T>(cmd, args);
}

/** list_inputs / list_browsers は「ヘルパーの結果そのまま」。配列でも {inputs:[…]} でも受ける */
function pickList<T>(v: unknown, key: string): T[] {
  if (Array.isArray(v)) return v as T[];
  if (v && typeof v === "object" && Array.isArray((v as Record<string, unknown>)[key])) {
    return (v as Record<string, T[]>)[key];
  }
  return [];
}

/**
 * 17.43 カレンダーは見ている期間と前後の期間を同時に読むので、全会議の一覧を 1 回だけ取って分け合う。
 * 2 秒たつか、会議が変わったら取り直す
 */
let calMeetings: { at: number; p: Promise<MeetingSummary[]> } | null = null;
let calWatch = false;
function allMeetingsForCalendar(): Promise<MeetingSummary[]> {
  if (!calWatch) {
    calWatch = true;
    on("meeting_changed", () => { calMeetings = null; });
  }
  // 会議が変われば meeting_changed で捨てるので、長めに使い回す（2 秒ごとに全会議を読み直していた）
  if (!calMeetings || Date.now() - calMeetings.at > 60_000) {
    const p = call<MeetingSummary[]>("list_meetings", {});
    calMeetings = { at: Date.now(), p };
    p.catch(() => { if (calMeetings?.p === p) calMeetings = null; });
  }
  return calMeetings.p;
}

const dirCall = <T>(method: string, path: string, body?: unknown) => call<T>("directory", { method, path, body });

export const api = {
  listMeetings: (query?: string) => call<MeetingSummary[]>("list_meetings", query ? { query } : {}),
  getMeeting: (id: string) => call<MeetingDetail>("get_meeting", { id }),
  createMeeting: (title?: string, meetingUrl?: string) =>
    call<Meeting>("create_meeting", { title: title || undefined, meetingUrl: meetingUrl || undefined }),
  startTranscription: (meetingId: string, engine?: EngineId) =>
    call<TranscriptionRun>("start_transcription", { meetingId, engine }),
  stopTranscription: (meetingId: string) => call<void>("stop_transcription", { meetingId }),
  speechmaticsStatus: () => call<SpeechmaticsStatus>("speechmatics_status"),
  setSpeechmaticsKey: (key: string | null) => call<void>("set_speechmatics_key", { key }),
  testSpeechmaticsKey: () => call<{ ok: boolean; message: string }>("test_speechmatics_key"),
  importSpeechmaticsKey: () => call<void>("import_speechmatics_key"),
  switchSpeechmatics: (meetingId: string, enabled: boolean, useExisting: boolean) =>
    call<void>("switch_speechmatics", { meetingId, enabled, useExisting }),
  callBot: (meetingId: string, meetingUrl: string) => call<BotSession>("call_bot", { meetingId, meetingUrl }),
  leaveBot: (meetingId: string) => call<void>("leave_bot", { meetingId }),
  /** 17.90 ほかの道具の文字起こしを、終わった会議として取り込む。会議の ID を返す */
  importTranscript: (title: string, startedAt: string, lines: { startMs: number; endMs: number; text: string; speaker: string | null; me: boolean }[]) =>
    call<string>("import_transcript", { title, startedAt, lines }),
  /** 17.90 録音のファイルを取り込んで文字にする。ブラウザ版は文字にし終えてから、Mac は受け取って並べたところで返る */
  importAudio: async (file: File, title: string, startedAt: string, onProgress: (label: string, rate: number) => void, signal: AbortSignal): Promise<string> => {
    const ext = /\.([a-z0-9]{1,5})$/i.exec(file.name)?.[1].toLowerCase() ?? "";
    if (!isTauri) return call<string>("import_audio", { file, ext, title, startedAt, onProgress, signal });
    const upload = crypto.randomUUID().replace(/-/g, "");
    const step = 3 * 1024 * 1024; // 3 の倍数（base64 の区切り）
    for (let offset = 0; offset < file.size; offset += step) {
      signal.throwIfAborted();
      onProgress("ファイルを読んでいます", offset / file.size);
      await call("import_audio_chunk", { upload, offset, data: await base64(file.slice(offset, offset + step)) });
    }
    signal.throwIfAborted();
    onProgress("音声を区切っています", 1);
    return call<string>("import_audio", { upload, ext, title, startedAt });
  },
  /** 17.33 ボットの録音を全部文字にし直す（Mac） */
  retranscribeFromBot: (meetingId: string) => call<number>("retranscribe_from_bot", { meetingId }),
  endMeeting: (meetingId: string) => call<void>("end_meeting", { meetingId }),
  renameMeeting: (meetingId: string, title: string) => call<void>("rename_meeting", { meetingId, title }),
  deleteMeeting: (meetingId: string) => call<void>("delete_meeting", { meetingId }),
  updateUtterance: (id: string, text: string) => call<Utterance>("update_utterance", { id, text }),
  exportMeeting: (meetingId: string, format: ExportFormat) => call<string>("export_meeting", { meetingId, format }),
  getSettings: () => call<Settings>("get_settings"),
  saveSettings: (settings: Settings) => call<Settings>("save_settings", { settings }),
  setOpenaiKey: (key: string | null) => call<void>("set_openai_key", { key }),
  testOpenai: () => call<{ ok: boolean; message: string }>("test_openai"),
  setServerToken: (token: string | null) => call<void>("set_server_token", { token }),
  listInputs: async () => pickList<InputDevice>(await call<unknown>("list_inputs"), "inputs"),
  listBrowsers: async () => pickList<BrowserApp>(await call<unknown>("list_browsers"), "browsers"),
  listNotices: () => call<Notice[]>("list_notices"),
  callPromptState: () => call<CallPrompt | null>("call_prompt_state"),
  callPromptAction: (id: string, action: string) => call<void>("call_prompt_action", { id, action }),
  noticeAction: (noticeId: string, actionId: string) => call<void>("notice_action", { noticeId, actionId }),
  // 6.2
  listUpcomingEvents: () => call<CalendarEvent[]>("list_upcoming_events"),
  findMeetingUrl: () => call<FoundUrl>("find_meeting_url"),
  /** event：画面が持っている予定（カレンダーの画面から。これから 12 時間の予定の控えになくても始められる） */
  startFromEvent: (eventId: string, transcribe: boolean, bot: boolean, event?: MacEvent, openedUrl = false) =>
    call<Meeting>("start_from_event", {
      eventId,
      openedUrl,
      transcribe,
      bot,
      event: event
        ? {
            id: event.id,
            title: event.title,
            start: event.start,
            end: event.end,
            url: event.url,
            calendar: null,
            calendarId: event.calendarId,
            uid: event.uid ?? null,
            attendees: event.attendees.filter((a) => !a.self).map((a) => ({ name: a.name || a.email || "", email: a.email })).filter((a) => a.name),
          }
        : null,
    }),
  getUsage: () => call<Usage | null>("get_usage"),
  // 6.4
  testServer: () => call<{ ok: boolean; message: string }>("test_server"),
  openDataDir: () => call<string>("open_data_dir"),
  getSyncStatus: () => call<SyncStatus>("get_sync_status"),
  syncNow: () => call<SyncStatus>("sync_now"),
  // 8.1（ブラウザ版）
  getServerConfig: () => call<ServerConfig>("get_server_config"),
  saveServerConfig: (input: { openaiApiKey?: string | null; anthropicApiKey?: string | null; recallApiKey?: string | null; recallWebhookSecret?: string | null; recallRegion?: string; googleClientId?: string | null; googleClientSecret?: string | null }) =>
    call<ServerConfig>("save_server_config", { input }),
  testRecall: () => call<{ ok: boolean; message: string }>("test_recall"),
  /** 9章：カレンダー（期間内の会議） */
  listCalendar: async (from: string, to: string): Promise<CalendarItem[]> => {
    const ms = await allMeetingsForCalendar();
    const f = Date.parse(from), t = Date.parse(to);
    const mine: CalendarItem[] = ms
      .filter((m) => {
        const x = Date.parse(m.startedAt);
        return x >= f && x < t;
      })
      .map((m) => ({
        id: m.id,
        source: "myrec",
        title: m.title,
        start: m.startedAt,
        end: null,
        durationMin: m.durationMin,
        meetingId: m.id,
        hasTranscript: m.hasTranscript,
        hasRecording: m.hasRecording,
        hasVideo: !!m.hasVideo,
        hasSummary: !!m.hasSummary,
        people: m.people ?? null,
        meetingUrl: m.meetingUrl ?? null,
        status: m.status,
        state: "ready",
        link: m.calendarEvent ?? null,
      }));
    return mine;
  },
  /** 9章：録画・音声の再生用 URL（なければ null） */
  mediaUrl: (meetingId: string, ref: MediaRef) => call<string | null>("media_url", { meetingId, media: ref }).catch(() => (ref.url ?? null)),
  /** 11章：Mac アプリのログイン（パスワード → この Mac 用の端末トークン） */
  login: (serverUrl: string | null, email: string | null, password: string) => call<Settings>("login", { serverUrl, email, password }),
  logout: () => call<Settings>("logout"),
  /** 10章：音声の確認 */
  permissions: () => call<Permissions>("permissions"),
  requestPermission: (kind: "mic" | "speech") => call<Permissions>("request_permission", { kind }),
  startAudioTest: () => call<void>("start_audio_test"),
  stopAudioTest: () => call<{ mic: number; browser: number }>("stop_audio_test"),
  audioTestTranscribe: () => call<{ text: string; engine: string }>("audio_test_transcribe"),
  /** 17.8：画面収録の許可（Mac）。request なら macOS に尋ねさせる */
  screenAccess: (request: boolean) => call<boolean>("screen_access", { request }),
  /** myrec を開き直す（Mac。記録中の会議は終わりにする） */
  relaunchApp: () => call<void>("relaunch_app"),
  openPrivacy: (pane: "mic" | "speech" | "audio" | "calendar") => call<void>("open_privacy", { pane }),
  /** 会議のメモ・印を保存する（同期で他の端末にも届く） */
  setMeetingExtra: (meetingId: string, key: "notes" | "highlights" | "participants" | "prep" | "calendarEvent" | "assistMode" | "summary" | "summaryData" | "minutes", value: unknown) => call<void>("set_meeting_extra", { meetingId, key, value }),
  /** 17.2：話者名を直す。from は今の話者名（名前のない発言なら null）、to が空なら名前を外す。直した発言の数を返す */
  renameSpeaker: (meetingId: string, speaker: Speaker, from: string | null, to: string) => call<number>("rename_speaker", { meetingId, speaker, from, to }),
  /** 15章：要約を作る（字幕を Claude に送る）。できた要約は会議に保存される */
  summarizeMeeting: (meetingId: string) => call<SummaryData>("summarize_meeting", { meetingId }),
  /** 17.5：字幕と参加者から AI で会議名を付け直す */
  nameMeeting: (meetingId: string) => call<string | null>("name_meeting", { meetingId }),
  /** 17.6：会議について Claude に質問する。答えは会議の extra.qa にも残る */
  askMeeting: (meetingId: string, question: string) => call<QaItem>("ask_meeting", { meetingId, question }),
  /** 17.88 字幕・要約をもとに、メモに入れる文（Markdown）を書かせる。質問の記録には残らない */
  draftMemo: (meetingId: string, instruction: string) => call<QaItem>("ask_meeting", { meetingId, question: instruction, memo: true }).then((r) => r.a),
  /** 17.12：すべての会議について Claude に質問する（クラウドに同期した会議から） */
  askAll: (question: string, history: { q: string; a: string }[]) => call<AskAllAnswer>("ask_all", { question, history }),
  /** 17.10：議事メモの共有リンク（ログインなしで読むだけ） */
  getShareLink: (meetingId: string) => call<string | null>("share_link", { meetingId, op: "get" }),
  createShareLink: (meetingId: string) => call<string | null>("share_link", { meetingId, op: "create" }),
  revokeShareLink: (meetingId: string) => call<string | null>("share_link", { meetingId, op: "revoke" }),
  /** 17.70：録画の保存先（Google ドライブのフォルダ）。サーバーにある。ログインが要る */
  storage: {
    status: () => dirCall<StorageStatus>("GET", "/v1/storage"),
    connect: (loginHint?: string) => dirCall<{ url: string }>("POST", "/v1/storage/connect", { loginHint: loginHint ?? null }),
    folders: (account: string, parent?: string) =>
      dirCall<{ parent: { id: string; name: string } | null; folders: { id: string; name: string; kind: "root" | "shared" | "folder" }[] }>(
        "GET",
        `/v1/storage/folders?account=${encodeURIComponent(account)}${parent ? `&parent=${encodeURIComponent(parent)}` : ""}`,
      ),
    setFolder: (accountId: string, folder: string) => dirCall<StorageStatus>("PUT", "/v1/storage/drive", { accountId, folder }),
    clear: () => dirCall<StorageStatus>("DELETE", "/v1/storage/drive"),
    move: (on: boolean) => dirCall<StorageStatus>("POST", "/v1/storage/move", { on }),
  },
  /** 17.69：会社・人のマスタと、会議とのひもづけ（サーバーにある。ログインが要る） */
  dir: {
    event: (event: DirEventRef) => dirCall<DirEventLinks>("POST", "/v1/dir/events/lookup", { event }),
    changeEvent: (event: DirEventRef, target: { personIds?: string[]; companyIds?: string[] }, remove: boolean) =>
      dirCall<DirEventLinks>(remove ? "DELETE" : "POST", "/v1/dir/events/links", { event, ...target }),
    overview: () => dirCall<DirOverview>("GET", "/v1/dir/overview"),
    counts: () => dirCall<{ companies: number; people: number; unlinked: number; meetings: number; pending: number }>("GET", "/v1/dir/counts"),
    searchCompanies: (q: string, limit = 20, offset = 0) => dirCall<{ total: number; companies: DirCompany[] }>("GET", `/v1/dir/companies?q=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}`),
    searchPeople: (q: string, limit = 20, offset = 0, noCompany = false) => dirCall<{ total: number; people: DirPerson[] }>("GET", `/v1/dir/people?q=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}${noCompany ? "&noCompany=1" : ""}`),
    suggestPeople: (emails: string[]) => dirCall<{ suggestions: { person: DirPerson; reason: string }[] }>("POST", "/v1/dir/person-suggestions", { emails }),
    suggestCompanies: (body: { personId?: string; emails?: string[] }) => dirCall<{ suggestions: { company: DirCompany; reason: string }[] }>("POST", "/v1/dir/company-suggestions", body),
    company: (id: string) => dirCall<{ company: DirCompany; people: DirPerson[]; meetings: DirMeetingHead[] }>("GET", `/v1/dir/companies/${encodeURIComponent(id)}`),
    createCompany: (body: { name: string; domains?: string[]; kind?: string; note?: string; profile?: Record<string, string> }) => dirCall<{ company: DirCompany }>("POST", "/v1/dir/companies", body),
    updateCompany: (id: string, body: Record<string, unknown>) => dirCall<{ company: DirCompany }>("PATCH", `/v1/dir/companies/${encodeURIComponent(id)}`, body),
    deleteCompany: (id: string) => dirCall<{ ok: boolean }>("DELETE", `/v1/dir/companies/${encodeURIComponent(id)}`),
    mergeCompanies: (keep: string, from: string[]) => dirCall<{ company: DirCompany }>("POST", `/v1/dir/companies/${encodeURIComponent(keep)}/merge`, { from }),
    person: (id: string) => dirCall<{ person: DirPerson; meetings: DirMeetingHead[] }>("GET", `/v1/dir/people/${encodeURIComponent(id)}`),
    createPerson: (body: { name: string; emails?: string[]; companyId?: string | null; title?: string; note?: string; profile?: Record<string, string> }) => dirCall<{ person: DirPerson }>("POST", "/v1/dir/people", body),
    updatePerson: (id: string, body: Record<string, unknown>) => dirCall<{ person: DirPerson }>("PATCH", `/v1/dir/people/${encodeURIComponent(id)}`, body),
    deletePerson: (id: string) => dirCall<{ ok: boolean }>("DELETE", `/v1/dir/people/${encodeURIComponent(id)}`),
    mergePeople: (keep: string, from: string[]) => dirCall<{ person: DirPerson }>("POST", `/v1/dir/people/${encodeURIComponent(keep)}/merge`, { from }),
    meeting: (id: string) => dirCall<DirMeetingLinks>("GET", `/v1/dir/meetings/${encodeURIComponent(id)}`),
    link: (meetingId: string, body: { personIds?: string[]; companyIds?: string[]; label?: string }) => dirCall<DirMeetingLinks>("POST", `/v1/dir/meetings/${encodeURIComponent(meetingId)}/links`, body),
    unlink: (meetingId: string, body: { personIds?: string[]; companyIds?: string[] }) => dirCall<DirMeetingLinks>("DELETE", `/v1/dir/meetings/${encodeURIComponent(meetingId)}/links`, body),
    setReviewed: (meetingId: string, reviewed: boolean) => dirCall<{ ok: boolean }>("POST", `/v1/dir/meetings/${encodeURIComponent(meetingId)}/reviewed`, { reviewed }),
    unlinked: () => dirCall<{ total: number; meetings: DirMeetingLinks[] }>("GET", "/v1/dir/unlinked?limit=100"),
    log: () => dirCall<{ log: DirLogEntry[] }>("GET", "/v1/dir/log?limit=200"),
    undo: (id: number) => dirCall<{ ok: boolean }>("POST", `/v1/dir/log/${id}/undo`, {}),
  },
  /** 17.65：日程調整リンク（外の人が空き枠から予約する） */
  getBookingLink: () => call<BookingLink | null>("booking_link", { op: "get" }),
  saveBookingLink: (settings: BookingSettings) => call<BookingLink | null>("booking_link", { op: "save", settings }),
  revokeBookingLink: () => call<BookingLink | null>("booking_link", { op: "revoke" }),
  /** 17.9：自分のマイクをミュートする・戻す（記録中の会議だけ） */
  setMicMuted: (meetingId: string, on: boolean) => call<void>("set_mic_muted", { meetingId, on }),
  micMuted: () => call<boolean>("mic_muted"),
  /** 17.8 キャプチャ：Mac は撮れるウィンドウの一覧から選ぶ。ブラウザ版は共有の選択画面で選ぶ（pickCaptureSurface） */
  listCaptureTargets: (meetingId: string) => call<{ targets: CaptureTarget[]; current: CaptureTarget | null }>("list_capture_targets", { meetingId }),
  setCaptureTarget: (meetingId: string, target: CaptureTarget | null) => call<void>("set_capture_target", { meetingId, target }),
  pickCaptureSurface: () => call<{ label: string }>("pick_capture_surface"),
  captureNow: (meetingId: string) => call<CaptureItem>("capture_now", { meetingId }),
  requestCalendarAccess: () => call<boolean>("request_calendar_access"),
  listCalendars: () => call<{ calendars: MacCalendar[]; hidden: string[]; primary?: string | null; accountOrder?: string[]; colors?: Record<string, string>; google?: { accounts: GoogleAccount[]; errors: { account: string; message: string }[]; configured: boolean }; macReason?: string | null }>("list_calendars"),
  listEventsRange: (start: string, end: string) => call<MacEvent[]>("list_events_range", { start, end }),
  saveEvent: (event: Partial<MacEvent>, sendUpdates?: SendUpdates, scope?: RepeatScope) => call<MacEvent>("save_event", { event, sendUpdates, scope }),
  deleteEvent: (eventId: string, sendUpdates?: SendUpdates, scope?: RepeatScope) => call<void>("delete_event", { eventId, sendUpdates, scope }),
  rsvpEvent: (eventId: string, response: "accepted" | "tentative" | "declined") => call<MacEvent>("rsvp_event", { eventId, response }),
  googleConnect: (loginHint?: string) => call<void>("google_connect", { loginHint }),
  googleDisconnect: (id: string) => call<void>("google_disconnect", { id }),
  setHiddenCalendars: (ids: string[]) => call<string[]>("set_hidden_calendars", { ids }),
  /** 色を変える（null で元の色に戻す）。返すのは変えた色のすべて */
  /** 17.53 Mac の予定の色（Google の予定は saveEvent の color） */
  setEventColor: (id: string, color: string | null) => call<void>("set_event_color", { id, color }),
  setCalendarColor: (id: string, color: string | null) => call<Record<string, string>>("set_calendar_color", { id, color }),
  setPrimaryCalendar: (id: string | null) => call<void>("set_primary_calendar", { id }),
  setAccountOrder: (ids: string[]) => call<void>("set_account_order", { ids }),
  // 17.37 予定の議題・前提と資料（keys は探す順。prepKeys で作る）
  eventPrep: (keys: string[], eventId: string) => call<EventPrepData>("event_prep", { keys, eventId }),
  setEventPrep: (key: string, eventId: string, prep: MeetingPrep, start?: string) => call<EventPrepData>("set_event_prep", { key, eventId, prep, start }),
  addPrepFile: (key: string, name: string, data: string, ai?: boolean) => call<{ prep: EventPrepData; file: PrepFile }>("prep_file_add", { key, name, data, ai }),
  /** 表示の直前にだけ取得する。本文や資料の情報に保存するのは ID のみ。 */
  prepImageSrc: async (fileId: string): Promise<string> => {
    if (typeof fileId !== "string" || !/^[A-Za-z0-9_-]{8,40}$/.test(fileId)) throw new Error("資料 ID が正しくありません");
    return call<string>("prep_file_url", { fileId });
  },
  setPrepFileAi: (key: string, fileId: string, ai: boolean) => call<EventPrepData>("prep_file_ai", { key, fileId, ai }),
  removePrepFile: (key: string, fileId: string) => call<EventPrepData>("prep_file_remove", { key, fileId }),
  openPrepFile: (fileId: string) => call<void>("prep_file_open", { fileId }),
  /** Mac アプリ：外のページをふだんのブラウザで開く */
  openExternal: (url: string) => call<void>("open_external", { url }),
  addTermInMeeting: (meetingId: string, term: string) => call<{ term: string; added: boolean; fixed: number; batch: string | null }>("add_term_in_meeting", { meetingId, term }),
  undoTermFixes: (meetingId: string, batch?: string) => call<number>("undo_term_fixes", { meetingId, batch }),
  addCaptureImage: (meetingId: string, data: string, width?: number, height?: number) => call<CaptureItem>("add_capture_image", { meetingId, data, width, height }),
  /** 画像の場所：Mac の手元なら path（audioSrc で表示）、なければ url */
  /** 17.91 画像を 1 枚消す（ほかの端末からも消える） */
  deleteCapture: (meetingId: string, captureId: string) => call<void>("delete_capture", { meetingId, captureId }),
  captureSrc: (meetingId: string, file: string) => call<{ path?: string; url?: string } | null>("capture_src", { meetingId, file }),
  /** Mac：取り込むブラウザを選ぶ（録音中ならその場で切り替える） */
  currentAudioTarget: () => call<string | null>("current_audio_target"),
  chooseCaptureBrowser: (name: string) => call<void>("choose_capture_browser", { name }),
  /** ブラウザ版：録音中に会議のタブを（あとから・選び直して）共有する。ボタンを押した直後に呼ぶ */
  shareTab: () => call<void>("share_tab"),
  /** 17.7：論点整理モード */
  setIssueMode: (meetingId: string, on: boolean) => call<void>("set_issue_mode", { meetingId, on }),
  refreshIssues: (meetingId: string) => call<IssuesState | null>("refresh_issues", { meetingId }),
  /** 17.50 カンペ・ブレスト：モードを変える（null で止める）・今のコメントを出してもらう */
  setAssistMode: (meetingId: string, mode: AssistMode | null) => call<void>("set_meeting_extra", { meetingId, key: "assistMode", value: mode }),
  runAssist: (meetingId: string, mode: AssistMode) => call<AssistComment[]>("run_assist", { meetingId, mode }),
  makeMinutes: (meetingId: string) => call<MinutesDoc>("make_minutes", { meetingId }),
  /** 15章：単語登録 */
  getVocabulary: () => call<string[]>("get_vocabulary"),
  saveVocabulary: (terms: string[]) => call<string[]>("save_vocabulary", { terms }),
  /** 単語登録の候補：同期した会議から Claude が挙げる */
  suggestVocabulary: () => call<{ terms: { term: string; reason: string }[]; meetings: number }>("suggest_vocabulary"),
  /** 16章：アプリの更新（Mac アプリだけ） */
  getUpdateState: () => call<UpdateState>("get_update_state"),
  checkUpdate: () => call<UpdateState>("check_update"),
  installUpdate: () => call<void>("install_update"),
  /** ブラウザ版：このタブで文字起こし中の会議 */
  webLiveMeeting: () => call<string | null>("web_live_meeting"),
  testServerOpenai: () => call<{ ok: boolean; message: string }>("test_server_openai"),
  testServerAnthropic: () => call<{ ok: boolean; message: string }>("test_server_anthropic"),
};

/** listen の薄い包み。戻り値の関数で解除する（React の effect から同期的に呼べる） */
export function on<K extends EventName>(event: K, handler: (payload: EventMap[K]) => void): Unlisten {
  let un: Unlisten | null = null;
  let cancelled = false;
  void getBackend()
    .then((b) => b.listen(event, handler))
    .then((u) => {
      if (cancelled) u();
      else un = u;
    });
  return () => {
    cancelled = true;
    un?.();
  };
}

/** 手元の録音ファイルのパスを <audio> の src にする。ダミーでは null（音は出ない） */
export function audioSrc(path: string | null): string | null {
  if (!path) return null;
  return backend ? backend.audioSrc(path) : null;
}

export function errorMessage(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** 先に通知を購読してから保留分を取得し、マウントとの隙間も同じ consume に通す。 */
export function onCaptureFailure(meetingId: string, handler: (message: string) => void): Unlisten {
  let cancelled = false;
  let un: Unlisten | undefined;
  const consume = async () => {
    if (cancelled) return;
    try {
      const message = await call<string | null>("consume_capture_failure", { meetingId });
      if (!cancelled && message) handler(message);
    } catch (e) { if (!cancelled) handler(errorMessage(e)); }
  };
  void getBackend().then(async (b) => {
    const off = await b.listen("capture_failed", (e) => {
      if (e.meetingId === meetingId) void consume();
    });
    if (cancelled) { off(); return; }
    un = off;
    await consume();
  }).catch((e) => { if (!cancelled) handler(errorMessage(e)); });
  return () => { cancelled = true; un?.(); };
}
