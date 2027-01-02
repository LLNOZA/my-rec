// ダミーのコア。ブラウザで開いたとき（Tauri の外）に使う。
// 進行中の会議を1つ持ち、数秒ごとに発言が届く・話し中・音量・ボットの状態が進む様子を再現する。
import type { Backend, Unlisten } from "./api";
import type {
  MacCalendar,
  MacEvent,
  BotSession,
  BrowserApp,
  CalendarEvent,
  EngineId,
  EventMap,
  EventName,
  ExportFormat,
  InputDevice,
  Meeting,
  MeetingDetail,
  MeetingSummary,
  Notice,
  Settings,
  SyncStatus,
  Speaker,
  TranscriptionRun,
  Usage,
  Utterance, MeetingExtra, SummaryData, UpdateState, QaItem, IssuesState, MinutesData, MinutesDoc, CaptureItem, CaptureTarget, AssistMode, AssistDoc, AssistComment } from "./types";
import { clock, hm, speakerLabel, srtTime, vttTime, fmtDateTime, summarySnippet } from "./format";
import { mergePrep, prepKeys } from "./eventPrepSave";
import { norm, terms } from "./searchText";

type Handler = (p: unknown) => void;

interface MeetingRec {
  meeting: Meeting;
  utterances: Utterance[];
  runs: TranscriptionRun[];
  bot: BotSession;
}

/** 記録の中断（6.5）の見本：11/27 の会議で、14:22:45〜14:30:10 にスリープした想定 */
const MOCK_GAPS: Record<string, { startMs: number; endMs: number }[]> = {
  "m-1127": [{ startMs: (20 * 60 + 45) * 1000, endMs: (28 * 60 + 10) * 1000 }],
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const iso = (d: Date) => d.toISOString();
const at = (y: number, mo: number, d: number, h: number, mi: number, s = 0) => new Date(y, mo - 1, d, h, mi, s);

let seq = 1000;
const newId = (p: string) => `${p}-${(seq++).toString(36)}`;

function noBot(): BotSession {
  return { state: "none", botId: null, recordingStartedAt: null, recordingOffsetMs: null, audioPath: null, error: null };
}

/** [時刻 "HH:MM:SS", 話者, 本文, 非表示?] から発言を作る */
function buildUtterances(
  meetingId: string,
  start: Date,
  rows: [string, "m" | "b", string, boolean?][],
  engine = "mac-legacy",
): Utterance[] {
  return rows.map(([t, s, text, hidden], i) => {
    const [h, m, sec] = t.split(":").map(Number);
    const d = new Date(start);
    d.setHours(h, m, sec, 0);
    const startMs = d.getTime() - start.getTime();
    const endMs = startMs + Math.max(1500, text.length * 170);
    return {
      id: `${meetingId}-u${i + 1}`,
      meetingId,
      speaker: s === "m" ? "me" : "browser",
      startMs,
      endMs,
      text,
      engine,
      finalizedAt: iso(new Date(start.getTime() + endMs + 600)),
      revision: 1,
      hidden: !!hidden,
    };
  });
}

const CORPUS: [Speaker, string][] = [
  ["browser", "では始めましょうか。今日の議題は3つです。"],
  ["me", "お願いします。最初に前回の宿題から確認させてください。"],
  ["browser", "資料は昨日の夜に共有フォルダへ入れておきました。"],
  ["me", "ありがとうございます。見ました。2ページ目の数字は最新ですか。"],
  ["browser", "はい、先週の金曜時点の数字です。"],
  ["me", "わかりました。スケジュールの方はどうでしょう。"],
  ["browser", "少し押していますが、月末には間に合う見込みです。"],
  ["me", "了解です。リスクがあれば早めに教えてください。"],
  ["browser", "承知しました。次回までに洗い出しておきます。"],
  ["me", "では今日はここまでにしましょう。ありがとうございました。"],
];

function corpusUtterances(meetingId: string, start: Date, minutes: number, engine = "mac-legacy"): Utterance[] {
  const out: Utterance[] = [];
  const total = minutes * 60_000;
  let t = 25_000;
  let i = 0;
  while (t < total - 20_000) {
    const [speaker, text] = CORPUS[i % CORPUS.length];
    const dur = Math.max(1800, text.length * 160);
    out.push({
      id: `${meetingId}-u${i + 1}`,
      meetingId,
      speaker,
      startMs: t,
      endMs: t + dur,
      text,
      engine,
      finalizedAt: iso(new Date(start.getTime() + t + dur + 600)),
      revision: 1,
      hidden: false,
    });
    t += dur + Math.round(total / 24);
    i++;
  }
  return out;
}

function seed(): MeetingRec[] {
  const recs: MeetingRec[] = [];

  // 11/27 週次定例（字幕・録音あり。会議の詳細のワイヤーと同じ内容）
  {
    const id = "m-1127";
    const start = at(2026, 11, 27, 14, 2, 0);
    const end = at(2026, 11, 27, 14, 58, 0);
    const offset = 120_000; // 14:04:00 から録音
    recs.push({
      meeting: { id, title: "週次定例", meetingUrl: "https://meet.google.com/abc-defg-hij", startedAt: iso(start), endedAt: iso(end), status: "ended" },
      utterances: buildUtterances(id, start, [
        ["14:02:40", "m", "始めます。今日は進捗とリリース日の確認です。"],
        ["14:03:15", "b", "よろしくお願いします。"],
        ["14:03:16", "m", "よろしくお願いします。", true],
        ["14:04:22", "b", "先に共有です。テスト環境の更新は昨日終わりました。"],
        ["14:05:10", "m", "ありがとうございます。不具合の件数はどうでしたか。"],
        ["14:05:31", "b", "残りは3件で、どれも表示まわりです。今週中に直せる見込みです。"],
        ["14:06:02", "m", "わかりました。リリース日は予定どおりで進めましょう。"],
        ["14:08:44", "b", "一点だけ、通知の文言をもう一度見てもらえますか。"],
        ["14:09:03", "m", "はい、今日中に見ておきます。"],
        ["14:12:30", "b", "デザインの方から、色の調整が少し入る予定です。"],
        ["14:12:31", "m", "デザインの方から、色の調整が少し入る予定です。", true],
        ["14:13:05", "m", "了解です。影響範囲は画面だけですね。"],
        ["14:16:48", "b", "はい、画面だけです。"],
        ["14:21:58", "b", "では今週の進捗から順番にお願いします。"],
        ["14:22:06", "m", "先週お話しした見積もりの件ですが、金曜までに先方へ送る予定です。"],
        ["14:22:31", "b", "了解です。金額の確認は誰が見ますか。"],
        ["14:22:40", "m", "私が一度見て、水曜に共有します。"],
        ["14:23:01", "b", "助かります。先方の担当者が変わったので、宛先だけ注意してください。"],
        ["14:23:12", "b", "ありがとうございます。次はデザインの方お願いします。"],
        ["14:24:05", "b", "デザインは一覧画面の見直しが終わりました。"],
        ["14:25:40", "m", "ありがとうございます。あとで触ってみます。"],
        ["14:31:12", "b", "検索の反応が少し遅い件は、来週調べます。"],
        ["14:38:20", "m", "お願いします。急ぎではないので大丈夫です。"],
        ["14:45:02", "b", "最後に、来月の予定を共有します。"],
        ["14:47:15", "m", "祝日があるので、定例は一回休みにしましょう。"],
        ["14:52:40", "b", "わかりました。カレンダーを直しておきます。"],
        ["14:57:10", "m", "では今日はここまでです。ありがとうございました。"],
      ]),
      runs: [
        {
          id: "r-1127",
          engine: "mac",
          state: "stopped",
          startedMs: 0,
          stoppedMs: end.getTime() - start.getTime(),
          tracks: [
            { kind: "mic", state: "stopped", device: "MacBook Pro のマイク" },
            { kind: "browser", state: "stopped", device: "Google Chrome" },
          ],
        },
      ],
      bot: {
        state: "done",
        botId: "bot-1127",
        recordingStartedAt: iso(new Date(start.getTime() + offset)),
        recordingOffsetMs: offset,
        audioPath: "mock://m-1127.m4a",
        error: null,
      },
    });
  }

  // 11/26 顧客打ち合わせ（録音だけ）
  {
    const id = "m-1126";
    const start = at(2026, 11, 26, 10, 30);
    const end = at(2026, 11, 26, 11, 12);
    recs.push({
      meeting: { id, title: "顧客打ち合わせ", meetingUrl: "https://zoom.us/j/81234567890", startedAt: iso(start), endedAt: iso(end), status: "ended" },
      utterances: [],
      runs: [],
      bot: {
        state: "done",
        botId: "bot-1126",
        recordingStartedAt: iso(new Date(start.getTime() + 45_000)),
        recordingOffsetMs: 45_000,
        audioPath: "mock://m-1126.m4a",
        error: null,
      },
    });
  }

  const transcriptOnly = (id: string, title: string, start: Date, minutes: number, withBot = false) => {
    const end = new Date(start.getTime() + minutes * 60_000);
    recs.push({
      meeting: { id, title, meetingUrl: null, startedAt: iso(start), endedAt: iso(end), status: "ended" },
      utterances: corpusUtterances(id, start, minutes),
      runs: [
        {
          id: `r-${id}`,
          engine: "mac",
          state: "stopped",
          startedMs: 0,
          stoppedMs: minutes * 60_000,
          tracks: [
            { kind: "mic", state: "stopped", device: "MacBook Pro のマイク" },
            { kind: "browser", state: "stopped", device: "Google Chrome" },
          ],
        },
      ],
      bot: withBot
        ? {
            state: "done",
            botId: `bot-${id}`,
            recordingStartedAt: iso(new Date(start.getTime() + 60_000)),
            recordingOffsetMs: 60_000,
            audioPath: `mock://${id}.m4a`,
            error: null,
          }
        : noBot(),
    });
  };
  transcriptOnly("m-1125", "1on1", at(2026, 11, 25, 16, 0), 28);
  transcriptOnly("m-1121", "企画レビュー", at(2026, 11, 21, 13, 0), 61, true);
  transcriptOnly("m-1120w", "週次定例", at(2026, 11, 20, 14, 0), 52);
  transcriptOnly("m-1120", "朝会", at(2026, 11, 20, 9, 30), 14);

  return recs;
}

// 進行中の会議（会議中のワイヤーと同じ発言から始める）
const LIVE_OPENING: [number, "m" | "b", string][] = [
  [-262, "b", "皆さん揃ったので始めましょうか。"],
  [-254, "m", "お願いします。今日は進捗とリリース日の確認です。"],
  [-220, "b", "先に共有です。テスト環境の更新は昨日終わりました。"],
  [-192, "m", "ありがとうございます。不具合の件数はどうでしたか。"],
  [-174, "b", "残りは3件で、どれも表示まわりです。今週中に直せる見込みです。"],
  [-139, "m", "わかりました。リリース日は予定どおりで進めましょう。"],
  [-86, "b", "では今週の進捗から順番にお願いします。"],
  [-78, "m", "先週お話しした見積もりの件ですが、金曜までに先方へ送る予定です。"],
  [-53, "b", "了解です。金額の確認は誰が見ますか。"],
  [-44, "m", "私が一度見て、水曜に共有します。"],
  [-23, "b", "助かります。先方の担当者が変わったので、宛先だけ注意してください。"],
  [-12, "b", "ありがとうございます。次はデザインの方お願いします。"],
];

const LIVE_SCRIPT: [Speaker, string][] = [
  ["browser", "デザインからは、一覧画面の見直しが終わったところです。"],
  ["me", "ありがとうございます。あとで触ってみます。"],
  ["browser", "検索欄を上に移して、履歴を見やすくしました。"],
  ["me", "いいですね。字幕と録音の有無もひと目でわかりますか。"],
  ["browser", "はい、行ごとに小さなラベルで出しています。"],
  ["browser", "色はほぼ白黒で、選んだ行だけミントにしています。"],
  ["me", "了解です。暗い画面の方も確認しておきます。"],
  ["browser", "お願いします。気になる点があればチャットで送ってください。"],
  ["me", "では次に、来週のリリース手順を確認させてください。"],
  ["browser", "手順書は更新済みです。前回から変わったのは署名の部分だけです。"],
  ["me", "わかりました。当日は私が配布の確認をします。"],
  ["browser", "ありがとうございます。何かあればすぐ連絡します。"],
];

const ALL_NOTICES: Omit<Notice, "id">[] = [
  {
    kind: "permission",
    meetingId: null,
    title: "音声を取るには許可が必要です",
    body: "マイク、「画面とシステムオーディオ収録」、Mac 内蔵を使う場合は「音声認識」を許可してください。ブラウザの音だけを取り込み、画面は保存しません。",
    actions: [
      { id: "open_system_settings", label: "システム設定を開く" },
      { id: "later", label: "あとで" },
    ],
  },
  {
    kind: "engine_unavailable",
    meetingId: "m-live",
    title: "Mac 内蔵の音声認識が使えません",
    body: "日本語の音声モデルが入っていないか、音声認識が許可されていません。OpenAI に切り替えて続けられます。",
    actions: [
      { id: "use_openai", label: "OpenAI で続ける" },
      { id: "open_settings", label: "設定を開く" },
    ],
  },
  {
    kind: "track_failed",
    meetingId: "m-live",
    title: "ブラウザ音声を取得できません",
    body: "Google Chrome の音を取り込めませんでした。自分のマイクだけで文字起こしを続けています。",
    actions: [
      { id: "retry", label: "再試行" },
      { id: "open_settings", label: "入力を設定" },
    ],
  },
  {
    kind: "reconnecting",
    meetingId: "m-live",
    title: "再接続しています",
    body: "文字起こしの接続が切れました。確定した字幕は保存済みです。再接続後に重複なく続きを表示します。",
    actions: [{ id: "retry", label: "今すぐ再試行" }],
  },
  {
    kind: "echo",
    meetingId: "m-live",
    title: "相手の声がマイクに入っています",
    body: "スピーカーの音がマイクに回り込んでいる可能性があります。イヤホンを使うと字幕の重複を防げます。",
    actions: [{ id: "dismiss", label: "閉じる" }],
  },
  {
    kind: "bot_waiting",
    meetingId: "m-live",
    title: "主催者の許可を待っています",
    body: "待合室にいます。会議の主催者が「myrec 録音」を入室させると録音が始まります。",
    actions: [{ id: "cancel_bot", label: "ボットを取り消す" }],
  },
  {
    kind: "bot_failed",
    meetingId: "m-live",
    title: "ボットが入室できませんでした",
    body: "入室が拒否されたか、会議URLが無効です。URLを確かめてもう一度呼んでください。",
    actions: [
      { id: "fix_url", label: "URLを直す" },
      { id: "retry_bot", label: "もう一度呼ぶ" },
    ],
  },
  {
    kind: "ingesting",
    meetingId: "m-1127",
    title: "録音を取り込んでいます",
    body: "ボットの録音ができ次第、この会議に追加します。文字起こしは行いません。",
    actions: [],
  },
  {
    kind: "recovered",
    meetingId: "m-1125",
    title: "前回の会議を復旧しました",
    body: "11/25「1on1」が途中で終了しました。確定済みの字幕 38件を保存しています。",
    actions: [
      { id: "open_meeting", label: "会議を開く" },
      { id: "dismiss", label: "閉じる" },
    ],
  },
];

export function createMockBackend(): Backend {
  const params = new URLSearchParams(location.search);
  const listeners = new Map<string, Set<Handler>>();
  const emit = <K extends EventName>(event: K, payload: EventMap[K]) => {
    listeners.get(event)?.forEach((h) => h(payload));
  };

  let mockTestTimer = 0;
  const recs = new Map<string, MeetingRec>();
  for (const r of seed()) recs.set(r.meeting.id, r);

  const mockExtra: Record<string, MeetingExtra> = {};
  // 画面の確認用：?video=<URL> で、1127 の会議に録画を付ける
  // 参加者（予定の出席者・CRM から来る）
  mockExtra["m-1127"] = { participants: [{ name: "佐藤 花子", email: "hanako.sato@example.co.jp" }, { name: "田中 一郎", email: "ichiro.tanaka@example.co.jp" }, { name: "鈴木 美咲", email: "misaki@partner.example.com" }] };
  mockExtra["m-1125"] = { participants: [{ name: "山本 健", email: "ken.yamamoto@example.co.jp" }] };
  mockExtra["m-1127"].captures = [
    { id: "cap1", ms: 330_000, file: "cap-mock.jpg", width: 1600, height: 900, source: "Google Chrome（進捗表）" },
    { id: "cap2", ms: 700_000, file: "cap-mock.jpg", width: 1600, height: 900, source: "Keynote（デザイン案）" },
    { id: "cap3", ms: 1_900_000, file: "cap-mock.jpg", width: 1600, height: 900 },
  ];
  mockExtra["m-1120w"] = {
    participants: mockExtra["m-1127"].participants,
    summary: "進捗とリリース日を確認しました。",
    summaryData: {
      v: 1,
      overview: "進捗とリリース日を確認しました。",
      decisions: [{ text: "リリースは 12/8 に行う", ms: 600_000 }, { text: "テスト環境は今週中に更新する", ms: 900_000 }],
      issues: [],
      todos: [
        { text: "テスト環境を更新する", owner: "田中 一郎", due: "今週中", ms: 900_000, done: true, touched: true },
        { text: "リリースの案内文を書く", owner: "佐藤 花子", due: "11/27", ms: 1_200_000 },
        { text: "不具合の一覧を共有する", owner: "自分", due: null, ms: 1_500_000 },
      ],
      generatedAt: iso(at(2026, 11, 20, 14, 55)),
      model: "mock",
    },
  };
  if (params.get("video")) mockExtra["m-1127"] = { ...mockExtra["m-1127"], video: { url: params.get("video"), status: "ready" } };
  // 予定と結び付いた会議（17.105）：会議中の「予定」と、会議後の「参加者・予定」
  for (const [mid, d, h, id, uid, title] of [["m-live", 3, 11, "g:g1|primary|ge1", null, "Google 直結の打ち合わせ"], ["m-1127", 1, 13, "e2", "uid-e2", "定例MTG"]] as const) {
    const b = new Date();
    const s = new Date(b.getFullYear(), b.getMonth(), b.getDate() - ((b.getDay() + 6) % 7) + d, h);
    mockExtra[mid] = { ...(mockExtra[mid] ?? {}), calendarEvent: { id, uid, title, start: iso(s), end: iso(new Date(s.getTime() + 3600_000)) } };
  }
  mockExtra["m-live"].prep = { agenda: "- 先週の宿題の確認\n- リリース日の決定\n- 問い合わせ対応の分担", premises: "" };
  // 発言 ID → 話者名（話者名を直したもの）
  const mockNames: Record<string, string> = {};
  let vocabulary: string[] = ["myrec", "ミライ工房"];
  const mockEventLinks = new Map<string, Set<string>>();
  const mockPreps: Record<string, import("./types").EventPrepData> = {};
  // 本文の画像はこの模擬セッションで付けた分だけ。資料や会議のデータに URL は入れない。
  const mockPrepImages = new Map<string, string>();
  const mockCals: MacCalendar[] = [
    { id: "c1", title: "you@example-a.jp", color: "#7c5cff", account: "you@example-a.jp", accountId: "a", kind: "caldav", writable: true, default: true },
    { id: "c2", title: "日本の祝日", color: "#34a853", account: "you@example-a.jp", accountId: "a", kind: "caldav", writable: false, default: false },
    { id: "c3", title: "you@example-b.jp", color: "#4a90d9", account: "you@example-b.jp", accountId: "b", kind: "caldav", writable: true, default: false },
    { id: "c4", title: "営業チーム", color: "#f2a33a", account: "you@example-b.jp", accountId: "b", kind: "caldav", writable: true, default: false },
    { id: "c5", title: "ファミリー", color: "#e0533d", account: "me@gmail.example", accountId: "c", kind: "caldav", writable: true, default: false },
    { id: "g:g1|primary", title: "me@google.example", color: "#1a73e8", account: "me@google.example", accountId: "google:g1", kind: "google", writable: true, default: true, source: "google" },
  ];
  let mockHidden = new Set<string>(["c5"]);
  const mockColors: Record<string, string> = {};
  let mockPrimary: string | null = null;
  let mockOrder: string[] = [];
  const mockEventEdits = new Map<string, MacEvent>();
  const mockDeleted = new Set<string>();
  const mockEvents = (): MacEvent[] => {
    const base = new Date();
    const mon = new Date(base.getFullYear(), base.getMonth(), base.getDate() - ((base.getDay() + 6) % 7));
    const at = (d: number, h: number, m = 0) => new Date(mon.getFullYear(), mon.getMonth(), mon.getDate() + d, h, m).toISOString();
    const mk = (id: string, cal: string, title: string, d: number, h: number, len: number, extra: Partial<MacEvent> = {}): MacEvent => ({
      id, calendarId: cal, title, start: at(d, h), end: new Date(new Date(at(d, h)).getTime() + len * 60000).toISOString(), allDay: false, location: "", notes: "", url: null, attendees: [], organizerIsSelf: true, recurring: false, writable: cal !== "c2", ...extra,
    });
    const list: MacEvent[] = [
      mk("e1", "c1", "ABC商事 山田様｜新サービスのご提案", 0, 10, 60, { uid: "uid-e1", url: "https://meet.google.com/abc-defg-hij", attendees: [{ name: "山田 太郎", email: "yamada@abc.example" }] }),
      mk("e2", "c3", "定例MTG", 1, 13, 60, { recurring: true, uid: "uid-e2", reminder: 10, location: "本社 3F 会議室" }),
      // 17.23 繰り返しの前・次の回
      mk("e2p", "c3", "定例MTG", -6, 13, 60, { recurring: true, uid: "uid-e2", reminder: 10 }),
      mk("e2n", "c3", "定例MTG", 8, 13, 60, { recurring: true, uid: "uid-e2", reminder: 10 }),
      // 同じ予定が別のカレンダーにも（参加者として）入っている：1 つにまとめて出す
      mk("e1b", "c3", "ABC商事 山田様｜新サービスのご提案", 0, 10, 60, { uid: "uid-e1", organizerIsSelf: false, writable: false }),
      mk("e8", "c1", "長い仮押さえ", 2, 9, 300),
      mk("e9", "c3", "途中から入る打ち合わせ", 2, 11, 60),
      mk("e10", "c4", "同時に始まる会議", 2, 9, 60),
      mk("e3", "c4", "営業 週次", 2, 9, 30),
      mk("e4", "c1", "Weegent PJ 古田さん", 2, 12, 60, { attendees: [{ name: "古田", email: "furuta@example.jp" }], organizerIsSelf: false }),
      mk("e5", "c3", "セミナー準備", 3, 15, 120),
      mk("e6", "c5", "家族の予定", 4, 19, 120),
      { ...mk("e7", "c2", "祝日（模擬）", 4, 0, 1440), allDay: true },
      mk("g:g1|primary|ge1", "g:g1|primary", "Google 直結の打ち合わせ", 3, 11, 60, { source: "google", meet: null, attendees: [{ name: "自分", email: "me@google.example", self: true, organizer: true, response: "accepted" }, { name: "佐藤", email: "sato@other.example", response: "needsAction" }] }),
      mk("g:g1|primary|ge2", "g:g1|primary", "招かれた会議", 1, 16, 60, { source: "google", organizerIsSelf: false, writable: false, myResponse: "needsAction", meet: "https://meet.google.com/aaa-bbbb-ccc", url: "https://meet.google.com/aaa-bbbb-ccc", attendees: [{ name: "主催者", email: "boss@other.example", organizer: true, response: "accepted" }, { name: "自分", email: "me@google.example", self: true, response: "needsAction" }] }),
    ];
    return list.filter((x) => !mockDeleted.has(x.id)).map((x) => mockEventEdits.get(x.id) ?? x).concat([...mockEventEdits.values()].filter((x) => !list.some((y) => y.id === x.id) && !mockDeleted.has(x.id)));
  };
  let update: UpdateState = { state: "idle", current: "0.1.1", version: null, notes: null, message: null, checkedAt: null };
  let settings: Settings = {
    micDeviceUid: null,
    browser: "Google Chrome",
    voiceProcessing: false,
    accountName: "あなた",
    accountEmail: "you@example.com",
    accountRole: "admin",
    defaultEngine: "mac",
    fallbackToOpenai: false,
    language: "ja-JP",
    openaiKeySet: true,
    botName: "myrec 録音",
    botChatMessage: true,
    serverUrl: "https://myrec-bot.example.com",
    serverTokenSet: true,
    keepLocalAudioDays: 30,
    calendarEnabled: params.get("calendar") !== "off",
    shortcutsEnabled: true,
    launchAtLogin: false,
    autoSummary: false,
    autoTitle: true,
    autoUpdateCheck: true,
    cloudSync: params.get("sync") !== "off",
    cloudSyncAudio: false,
    detectEnabled: true,
    detectModes: {},
    detectEnd: "ask",
  };
  // ----- 7章：クラウド同期（?sync=error で失敗を再現）-----
  let sync: SyncStatus = settings.cloudSync
    ? { state: "idle", lastSyncedAt: new Date(Date.now() - 4 * 60_000).toISOString(), message: null, pending: 0, filesAvailable: false }
    : { state: "off", lastSyncedAt: null, message: null, pending: 0, filesAvailable: null };

  // ----- カレンダー（6.2）：1つ目は約1分後に始まる Meet の予定、ほかは後の時間 -----
  const minute = 60_000;
  const nextMin = Math.floor((Date.now() + 90_000) / minute) * minute; // 1〜2分後の00秒
  const events: CalendarEvent[] = [
    {
      id: "ev-design",
      title: "デザインレビュー",
      start: iso(new Date(nextMin)),
      end: iso(new Date(nextMin + 30 * minute)),
      url: "https://meet.google.com/abc-defg-hij",
      calendar: "仕事",
      calendarId: "c3",
    },
    {
      id: "ev-1on1",
      title: "1on1（佐藤さん）",
      start: iso(new Date(nextMin + 150 * minute)),
      end: iso(new Date(nextMin + 180 * minute)),
      url: null,
      calendar: "仕事",
    },
    {
      id: "ev-vendor",
      title: "見積もりの打ち合わせ（A社）",
      start: iso(new Date(nextMin + 270 * minute)),
      end: iso(new Date(nextMin + 330 * minute)),
      url: "https://us02web.zoom.us/j/81234567890",
      calendar: "共有：営業",
    },
  ];
  const upcomingNotice = (e: CalendarEvent): Notice => ({
    id: `upcoming:${e.id}`,
    kind: "upcoming",
    meetingId: null,
    title: "まもなく会議が始まります",
    body: `${e.title}（${hm(e.start)}–${hm(e.end)}）`,
    actions: [
      { id: "start_transcription", label: "文字起こしを開始" },
      ...(e.url ? [{ id: "call_bot", label: "ボットを呼ぶ" }] : []),
      { id: "dismiss", label: "閉じる" },
    ],
  });

  let notices: Notice[] =
    params.get("notices") === "all"
      ? [...ALL_NOTICES.map((n, i) => ({ ...n, id: `n-all-${i}` })), upcomingNotice(events[0])]
      : params.get("notices") === "none"
        ? []
        : [
            ...(settings.calendarEnabled ? [upcomingNotice(events[0])] : []),
            { ...ALL_NOTICES[8], id: "n-recovered" },
          ];

  const pushNotice = (n: Omit<Notice, "id">, id = newId("n")) => {
    const notice = { ...n, id };
    notices = [...notices.filter((x) => x.id !== id), notice];
    emit("notice", notice);
    return notice;
  };
  const dropNotice = (pred: (n: Notice) => boolean) => {
    const before = notices.length;
    notices = notices.filter((n) => !pred(n));
    if (notices.length !== before) emit("meeting_changed", { meetingId: "" });
  };

  // ----- 進行中の会議のシミュレーション -----
  interface Sim {
    timers: number[];
    stopped: boolean;
    speaking: Speaker | null;
    scriptIdx: number;
  }
  const sims = new Map<string, Sim>();
  // ?speechmatics=configured / fail / fallback / remote で切り替え動作を確認。キーの内容は保持しない。
  const speechMode = params.get("speechmatics");
  let speechConfigured = ["configured", "fail", "fallback"].includes(speechMode ?? "");
  let speechVerified: boolean | null = null;
  let localMeeting: string | null = speechMode === "remote" ? null : "m-live";
  let speechSession: { meetingId: string } | null = null;
  function stopSpeechmatics(meetingId: string, error?: string) {
    if (speechSession?.meetingId !== meetingId) return;
    speechSession = null;
    emit("speechmatics_state", { meetingId, active: false, error });
  }
  const t0 = (r: MeetingRec) => new Date(r.meeting.startedAt).getTime();
  const nowMs = (r: MeetingRec) => Date.now() - t0(r);

  function startSim(r: MeetingRec, engine: EngineId) {
    stopSim(r.meeting.id);
    if (speechMode !== "remote") localMeeting = r.meeting.id;
    const sim: Sim = { timers: [], stopped: false, speaking: null, scriptIdx: 0 };
    sims.set(r.meeting.id, sim);
    const mid = r.meeting.id;

    const levelTimer = window.setInterval(() => {
      const run = r.runs[r.runs.length - 1];
      const browserOk = run?.tracks.find((t) => t.kind === "browser")?.state === "running";
      const lv = (sp: Speaker) => (sim.speaking === sp ? rand(0.45, 0.95) : rand(0.02, 0.09));
      emit("levels", { meetingId: mid, mic: lv("me"), browser: browserOk ? lv("browser") : 0 });
    }, 100);
    sim.timers.push(levelTimer);

    const loop = async () => {
      await sleep(rand(1200, 2200));
      while (!sim.stopped) {
        const [speaker, text] = LIVE_SCRIPT[sim.scriptIdx % LIVE_SCRIPT.length];
        sim.scriptIdx++;
        const dur = Math.min(5200, Math.max(1600, text.length * 130));
        const startMs = nowMs(r);
        sim.speaking = speaker;
        emit("speaking", { meetingId: mid, speaker, active: true });
        const session = speechSession?.meetingId === mid ? speechSession : null;
        const speakerName = session && speaker === "browser" ? "話者 1" : null;
        if (session) {
          for (let i = 1; i <= 4; i++) {
            if (sim.stopped) break;
            if (session === speechSession) {
              emit("speechmatics_partial", { meetingId: mid, speaker, speakerName, text: text.slice(0, Math.ceil(text.length * i / 4)) });
            }
            await sleep(dur / 4);
          }
          if (session === speechSession) emit("speechmatics_partial", { meetingId: mid, speaker, text: "" });
        } else {
          await sleep(dur);
        }
        if (sim.stopped) break;
        sim.speaking = null;
        emit("speaking", { meetingId: mid, speaker, active: false });
        if (!session && engine === "openai") {
          emit("queue", { meetingId: mid, pending: 1 });
          await sleep(rand(500, 900));
          if (sim.stopped) break;
          emit("queue", { meetingId: mid, pending: 0 });
        } else {
          await sleep(rand(250, 500));
        }
        const u: Utterance = {
          id: newId(`${mid}-u`),
          meetingId: mid,
          speaker,
          startMs,
          endMs: startMs + dur,
          text,
          engine: session ? "speechmatics" : engine === "openai" ? "openai" : "mac-legacy",
          finalizedAt: iso(new Date()),
          revision: 1,
          hidden: false,
        };
        if (speakerName) mockNames[u.id] = speakerName;
        r.utterances.push(u);
        emit("utterance", { ...u, speakerName });
        await sleep(rand(900, 2400));
      }
    };
    void loop();

    // 少し経ったら回り込みの知らせを1回出す
    if (params.get("notices") !== "none") {
      sim.timers.push(
        window.setTimeout(() => {
          if (!sim.stopped && !notices.some((n) => n.kind === "echo")) {
            pushNotice({ ...ALL_NOTICES[4], meetingId: mid });
          }
        }, 9000),
      );
    }
  }

  function stopSim(id: string) {
    stopSpeechmatics(id);
    if (localMeeting === id) localMeeting = null;
    const sim = sims.get(id);
    if (!sim) return;
    sim.stopped = true;
    sim.timers.forEach((t) => {
      clearInterval(t);
      clearTimeout(t);
    });
    if (sim.speaking) emit("speaking", { meetingId: id, speaker: sim.speaking, active: false });
    emit("levels", { meetingId: id, mic: 0, browser: 0 });
    sims.delete(id);
  }

  function setRun(r: MeetingRec, run: TranscriptionRun) {
    const i = r.runs.findIndex((x) => x.id === run.id);
    if (i >= 0) r.runs[i] = run;
    else r.runs.push(run);
    emit("run_state", { meetingId: r.meeting.id, run });
  }

  function setBot(r: MeetingRec, bot: Partial<BotSession>) {
    r.bot = { ...r.bot, ...bot };
    emit("bot_state", { meetingId: r.meeting.id, bot: r.bot });
  }

  const botTimers = new Map<string, number[]>();
  function clearBotTimers(id: string) {
    botTimers.get(id)?.forEach((t) => clearTimeout(t));
    botTimers.delete(id);
  }
  function botAfter(id: string, ms: number, fn: () => void) {
    const t = window.setTimeout(fn, ms);
    botTimers.set(id, [...(botTimers.get(id) ?? []), t]);
  }

  function callBot(r: MeetingRec, url: string): BotSession {
    const id = r.meeting.id;
    clearBotTimers(id);
    dropNotice((n) => n.meetingId === id && (n.kind === "bot_failed" || n.kind === "bot_waiting"));
    r.meeting.meetingUrl = url;
    setBot(r, { ...noBot(), state: "preparing", botId: newId("bot") });
    if (!/^https:\/\/(meet\.google\.com|[\w.-]*zoom\.us|teams\.microsoft\.com|teams\.live\.com)\//.test(url)) {
      botAfter(id, 2500, () => {
        setBot(r, { state: "failed", error: "会議URLが無効です" });
        pushNotice({ ...ALL_NOTICES[6], meetingId: id });
      });
      return r.bot;
    }
    botAfter(id, 2500, () => {
      setBot(r, { state: "waiting" });
      pushNotice({ ...ALL_NOTICES[5], meetingId: id }, `n-wait-${id}`);
    });
    botAfter(id, 7500, () => {
      dropNotice((n) => n.id === `n-wait-${id}`);
      setBot(r, { state: "joined" });
    });
    botAfter(id, 10000, () => {
      const now = Date.now();
      setBot(r, { state: "recording", recordingStartedAt: iso(new Date(now)), recordingOffsetMs: now - t0(r) });
    });
    return r.bot;
  }

  function leaveBot(r: MeetingRec) {
    const id = r.meeting.id;
    clearBotTimers(id);
    dropNotice((n) => n.meetingId === id && (n.kind === "bot_waiting" || n.kind === "bot_failed"));
    if (r.bot.state === "recording" || r.bot.state === "joined") {
      const hadRecording = r.bot.state === "recording";
      setBot(r, { state: "ingesting" });
      pushNotice({ ...ALL_NOTICES[7], meetingId: id }, `n-ing-${id}`);
      botAfter(id, 5000, () => {
        dropNotice((n) => n.id === `n-ing-${id}`);
        setBot(r, { state: "done", audioPath: hadRecording ? `mock://${id}.m4a` : null });
        emit("meeting_changed", { meetingId: id });
      });
    } else {
      setBot(r, noBot());
    }
  }

  function startRun(r: MeetingRec, engine: EngineId): TranscriptionRun {
    const run: TranscriptionRun = {
      id: newId("r"),
      engine,
      state: "starting",
      startedMs: nowMs(r),
      stoppedMs: null,
      tracks: [
        { kind: "mic", state: "running", device: "MacBook Pro のマイク" },
        { kind: "browser", state: "running", device: settings.browser },
      ],
    };
    setRun(r, run);
    window.setTimeout(() => {
      if (run.state === "starting") setRun(r, { ...run, state: "running" });
    }, 800);
    startSim(r, engine);
    return run;
  }

  // 進行中の会議を1つ用意する（23分41秒前に開始、ボットは録音中）
  {
    const id = "m-live";
    const start = new Date(Date.now() - (23 * 60 + 41) * 1000);
    const nowRel = Date.now() - start.getTime();
    const r: MeetingRec = {
      meeting: { id, title: "週次定例", meetingUrl: "https://meet.google.com/xyz-uvwx-rst", startedAt: iso(start), endedAt: null, status: "active" },
      utterances: LIVE_OPENING.map(([sec, s, text], i) => {
        const startMs = nowRel + sec * 1000;
        return {
          id: `${id}-o${i}`,
          meetingId: id,
          speaker: s === "m" ? "me" : "browser",
          startMs,
          endMs: startMs + text.length * 150,
          text,
          engine: "mac-legacy",
          finalizedAt: iso(new Date(start.getTime() + startMs + text.length * 150 + 500)),
          revision: 1,
          hidden: false,
        } satisfies Utterance;
      }),
      runs: [],
      bot: {
        state: "recording",
        botId: "bot-live",
        recordingStartedAt: iso(new Date(start.getTime() + 2 * 60_000 + 31_000)),
        recordingOffsetMs: 2 * 60_000 + 31_000,
        audioPath: null,
        error: null,
      },
    };
    r.runs.push({
      id: "r-live",
      engine: "mac",
      state: "running",
      startedMs: 4_000,
      stoppedMs: null,
      tracks: [
        { kind: "mic", state: "running", device: "MacBook Pro のマイク" },
        { kind: "browser", state: "running", device: "Google Chrome" },
      ],
    });
    recs.set(id, r);
    if (params.get("live") !== "off") startSim(r, "mac");
  }

  const summary = (r: MeetingRec): MeetingSummary => {
    const end = r.meeting.endedAt ? new Date(r.meeting.endedAt).getTime() : null;
    return {
      id: r.meeting.id,
      title: r.meeting.title,
      startedAt: r.meeting.startedAt,
      durationMin: end ? Math.round((end - t0(r)) / 60_000) : null,
      hasTranscript: r.utterances.length > 0,
      hasRecording: !!r.bot.audioPath || r.bot.state === "recording",
      hasVideo: !!mockExtra[r.meeting.id]?.video,
      hasSummary: !!mockExtra[r.meeting.id]?.summaryData,
      summaryText: summarySnippet(mockExtra[r.meeting.id] as never),
      calendarEvent: (mockExtra[r.meeting.id]?.calendarEvent as never) ?? null,
      captureCount: mockExtra[r.meeting.id]?.captures?.length ?? 0,
      people: (mockExtra[r.meeting.id]?.participants ?? []).map((p) => p.name).join("、") || [...new Set(r.utterances.map((u) => mockNames[u.id]).filter(Boolean))].join("、") || null,
      emails: (mockExtra[r.meeting.id]?.participants ?? []).map((p) => p.email).filter(Boolean).join("、") || null,
      status: r.meeting.status,
    };
  };

  const get = (id: string) => {
    const r = recs.get(id);
    if (!r) throw new Error(`会議が見つかりません（${id}）`);
    return r;
  };

  function exportText(r: MeetingRec, format: ExportFormat): string {
    const start = new Date(r.meeting.startedAt);
    const list = r.utterances.filter((u) => !u.hidden).sort((a, b) => a.startMs - b.startMs);
    const offset = r.bot.recordingOffsetMs ?? 0;
    switch (format) {
      case "txt":
        return list.map((u) => `[${clock(start, u.startMs)}] ${speakerLabel(u.speaker)}：${u.text}`).join("\n") + "\n";
      case "md": {
        const kinds = [r.runs.length ? "字幕（Mac 内蔵）" : null, r.bot.audioPath ? "録音ボット" : null].filter(Boolean).join("・");
        return [
          `# ${r.meeting.title}`,
          "",
          `- 日時：${fmtDateTime(r.meeting.startedAt)}${r.meeting.endedAt ? "–" + clock(new Date(r.meeting.endedAt), 0).slice(0, 5) : ""}`,
          `- 参加の種類：${kinds || "なし"}`,
          "",
          "## 発言",
          "",
          ...list.map((u) => `- **${clock(start, u.startMs)} ${speakerLabel(u.speaker)}**：${u.text}`),
          "",
        ].join("\n");
      }
      case "srt":
        return (
          list
            .filter((u) => u.startMs - offset >= 0)
            .map((u, i) => `${i + 1}\n${srtTime(u.startMs - offset)} --> ${srtTime(u.endMs - offset)}\n${speakerLabel(u.speaker)}：${u.text}\n`)
            .join("\n")
        );
      case "vtt":
        return (
          "WEBVTT\n\n" +
          list
            .filter((u) => u.startMs - offset >= 0)
            .map((u) => `${vttTime(u.startMs - offset)} --> ${vttTime(u.endMs - offset)}\n<v ${speakerLabel(u.speaker)}>${u.text}\n`)
            .join("\n")
        );
    }
  }

  const inputs: InputDevice[] = [
    { uid: "BuiltInMicrophoneDevice", name: "MacBook Pro のマイク", default: true },
    { uid: "AppleUSBAudioEngine:Shure:MV7", name: "Shure MV7", default: false },
    { uid: "AirPodsPro-1234", name: "AirPods Pro", default: false },
  ];
  const browsers: BrowserApp[] = [
    { name: "Zoom", bundle_prefixes: ["us.zoom.xos"], running: false },
    { name: "Microsoft Teams", bundle_prefixes: ["com.microsoft.teams2", "com.microsoft.teams"], running: false },
    { name: "Google Chrome", bundle_prefixes: ["com.google.Chrome"], running: true },
    { name: "Safari", bundle_prefixes: ["com.apple.Safari", "com.apple.WebKit"], running: true },
    { name: "Microsoft Edge", bundle_prefixes: ["com.microsoft.edgemac"], running: false },
    { name: "Arc", bundle_prefixes: ["company.thebrowser.Browser"], running: false },
    { name: "Brave", bundle_prefixes: ["com.brave.Browser"], running: false },
    { name: "Firefox", bundle_prefixes: ["org.mozilla.firefox"], running: false },
  ];

  /** start_from_event と通知 upcoming の共通処理。会議を作って開始し、navigate を出す */
  function startFromEvent(eventId: string, transcribe: boolean, bot: boolean, given?: CalendarEvent): Meeting {
    const e = given ?? events.find((x) => x.id === eventId);
    if (!e) throw new Error(`予定が見つかりません（${eventId}）`);
    if (bot && !e.url) throw new Error("この予定には会議URLがありません");
    const m = handlers.create_meeting({ title: e.title, meetingUrl: e.url ?? undefined }) as Meeting;
    const r = get(m.id);
    window.setTimeout(() => emit("navigate", { route: `#/meeting/${encodeURIComponent(m.id)}` }), 0);
    if (transcribe) startRun(r, settings.defaultEngine);
    if (bot && e.url) callBot(r, e.url);
    dropNotice((n) => n.id === `upcoming:${e.id}`);
    mockExtra[m.id] = { ...(mockExtra[m.id] ?? {}), calendarEvent: { id: e.id, uid: e.uid ?? null, calendarId: e.calendarId ?? null, title: e.title, start: e.start, end: e.end }, participants: (e.attendees ?? []).map((a) => ({ name: a.name, email: a.email ?? null })) };
    localMeeting = m.id;
    // 議題・前提は、録音を始めたあとに遅れて入る
    window.setTimeout(() => {
      const k = prepKeys(e).read.find((x) => mockPreps[x]);
      if (!k) return;
      const value = mergePrep(mockExtra[m.id]?.prep, mockPreps[k]);
      mockExtra[m.id] = { ...mockExtra[m.id], prep: value };
      emit("extra_changed", { meetingId: m.id, key: "prep", value, fromEvent: mockPreps[k] });
    }, 1200);
    return structuredClone(r.meeting);
  }

  let mockCapTarget: CaptureTarget | null = null;
  let mockCapMeeting = "";
  const scopeCapture = (meetingId: unknown) => {
    if (mockCapMeeting !== String(meetingId)) {
      mockCapMeeting = String(meetingId);
      mockCapTarget = null;
    }
  };
  let mockMuted = false;
  const mockShares: Record<string, string> = {};
  // ?booking=broken：Google をつなぎ直して、リンクのカレンダーの ID が古くなった（画面の確認用）
  let mockBooking: Record<string, unknown> | null =
    params.get("booking") === "broken"
      ? { url: "https://myrec.example/b/mockBookingToken000000", title: "打ち合わせ", durationMin: 30, bufferMin: 0, meet: true, calendarId: "g:oldAccount|me%40example.com", days: 14, dayStart: "10:00", dayEnd: "18:00", skipWeekend: true, skipHoliday: true, tzOffsetMin: 540, problem: "予約を入れるカレンダーが見つかりません。設定でカレンダーを選び直して保存してください" }
      : null;
  // 画面確認用の「スライド」の画像（SVG）
  const MOCK_CAPTURE_IMG = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900"><rect width="1600" height="900" fill="#f3f5f4"/><rect x="80" y="80" width="1440" height="740" rx="24" fill="#fff" stroke="#dfe3e1"/><text x="140" y="220" font-size="72" font-family="sans-serif" font-weight="700" fill="#0b0c0c">展示会の運営体制</text><text x="140" y="340" font-size="44" font-family="sans-serif" fill="#3c4441">・設営 4名（前日17時〜）</text><text x="140" y="420" font-size="44" font-family="sans-serif" fill="#3c4441">・宿泊は先方手配</text><text x="140" y="500" font-size="44" font-family="sans-serif" fill="#3c4441">・延長料金 → なし</text></svg>');
  const handlers: Record<string, (a: Record<string, unknown>) => unknown> = {
    list_meetings: ({ query }) => {
      const ts = terms(String(query ?? ""));
      return [...recs.values()]
        .filter((r) => {
          if (!ts.length) return true;
          const x = (mockExtra[r.meeting.id] ?? {}) as Record<string, unknown> & { participants?: { name: string; email?: string | null }[]; notes?: string };
          const summary = JSON.stringify([x.summary ?? "", x.summaryData ?? "", x.minutes ?? ""]);
          const hay = norm([r.meeting.title, ...(x.participants ?? []).flatMap((p) => [p.name, p.email ?? ""]), x.notes ?? "", summary, ...r.utterances.map((u) => mockNames[u.id] ?? ""), ...r.utterances.map((u) => u.text)].join("\n"));
          return ts.every((t) => hay.includes(t));
        })
        .sort((a, b) => (a.meeting.startedAt < b.meeting.startedAt ? 1 : -1))
        .map(summary);
    },
    get_meeting: ({ id }) => {
      const r = get(String(id));
      return structuredClone({ meeting: r.meeting, utterances: r.utterances, runs: r.runs, bot: r.bot, gaps: MOCK_GAPS[r.meeting.id] ?? [], extra: mockExtra[r.meeting.id], speakerNames: Object.fromEntries(r.utterances.filter((u) => mockNames[u.id]).map((u) => [u.id, mockNames[u.id]])) }) as MeetingDetail;
    },
    create_meeting: ({ title, meetingUrl }) => {
      const now = new Date();
      const id = newId("m");
      const t = String(title ?? "").trim() || `会議 ${now.getMonth() + 1}/${now.getDate()} ${clock(now, 0).slice(0, 5)}`;
      const r: MeetingRec = {
        meeting: { id, title: t, meetingUrl: (meetingUrl as string) || null, startedAt: iso(now), endedAt: null, status: "active" },
        utterances: [],
        runs: [],
        bot: noBot(),
      };
      recs.set(id, r);
      emit("meeting_changed", { meetingId: id });
      return structuredClone(r.meeting);
    },
    import_transcript: ({ title, startedAt, lines }) => {
      const id = newId("m");
      const ls = lines as { startMs: number; endMs: number; text: string; speaker: string | null; me: boolean }[];
      const t0 = Date.parse(String(startedAt));
      recs.set(id, {
        meeting: { id, title: String(title), meetingUrl: null, startedAt: iso(new Date(t0)), endedAt: iso(new Date(t0 + Math.max(...ls.map((l) => l.endMs)))), status: "ended" },
        utterances: ls.map((l, i) => ({ id: `${id}-${i}`, meetingId: id, speaker: l.me ? "me" : "browser", startMs: l.startMs, endMs: l.endMs, text: l.text, engine: "import", finalizedAt: iso(new Date()), revision: 0, hidden: false }) as Utterance),
        runs: [],
        bot: noBot(),
      });
      ls.forEach((l, i) => l.speaker && !l.me && (mockNames[`${id}-${i}`] = l.speaker));
      emit("meeting_changed", { meetingId: id });
      return id;
    },
    import_audio: async ({ title, startedAt, onProgress }) => {
      for (let i = 1; i <= 4; i++) {
        (onProgress as (l: string, r: number) => void)(`文字にしています（${i} / 4）`, i / 4);
        await new Promise((ok) => setTimeout(ok, 200));
      }
      return handlers.import_transcript({ title, startedAt, lines: [{ startMs: 0, endMs: 2000, text: "録音から起こした見本の字幕です。", speaker: null, me: false }] });
    },
    start_transcription: ({ meetingId, engine }) => {
      const r = get(String(meetingId));
      return startRun(r, (engine as EngineId) ?? settings.defaultEngine);
    },
    stop_transcription: ({ meetingId }) => {
      if (mockCapMeeting === String(meetingId)) mockCapTarget = null;
      const r = get(String(meetingId));
      stopSim(r.meeting.id);
      const run = r.runs[r.runs.length - 1];
      if (run && run.state !== "stopped") {
        setRun(r, { ...run, state: "stopping" });
        window.setTimeout(
          () => setRun(r, { ...run, state: "stopped", stoppedMs: nowMs(r), tracks: run.tracks.map((t) => ({ ...t, state: "stopped" })) }),
          600,
        );
      }
      emit("queue", { meetingId: r.meeting.id, pending: 0 });
    },
    call_bot: ({ meetingId, meetingUrl }) => callBot(get(String(meetingId)), String(meetingUrl ?? "")),
    leave_bot: ({ meetingId }) => leaveBot(get(String(meetingId))),
    retranscribe_from_bot: () => 12,
    end_meeting: ({ meetingId }) => {
      const r = get(String(meetingId));
      handlers.stop_transcription({ meetingId });
      if (r.bot.state !== "none" && r.bot.state !== "done" && r.bot.state !== "failed") leaveBot(r);
      r.meeting.status = "ended";
      r.meeting.endedAt = iso(new Date());
      dropNotice((n) => n.meetingId === r.meeting.id && (n.kind === "echo" || n.kind === "reconnecting" || n.kind === "track_failed"));
      emit("meeting_changed", { meetingId: r.meeting.id });
      if (mockExtra[r.meeting.id]?.issueMode) void handlers.make_minutes({ meetingId: r.meeting.id });
    },
    rename_meeting: ({ meetingId, title }) => {
      get(String(meetingId)).meeting.title = String(title);
      mockExtra[String(meetingId)] = { ...(mockExtra[String(meetingId)] ?? {}), titleSource: "user" };
      emit("meeting_changed", { meetingId: String(meetingId) });
    },
    delete_meeting: ({ meetingId }) => {
      stopSim(String(meetingId));
      clearBotTimers(String(meetingId));
      recs.delete(String(meetingId));
      notices = notices.filter((n) => n.meetingId !== meetingId);
      emit("meeting_changed", { meetingId: String(meetingId) });
    },
    update_utterance: ({ id, text }) => {
      for (const r of recs.values()) {
        const u = r.utterances.find((x) => x.id === id);
        if (u) {
          u.text = String(text);
          u.revision += 1;
          u.finalizedAt = iso(new Date());
          emit("utterance", { ...u });
          return { ...u };
        }
      }
      throw new Error("発言が見つかりません");
    },
    export_meeting: ({ meetingId, format }) => exportText(get(String(meetingId)), format as ExportFormat),
    get_settings: () => ({ ...settings }),
    refresh_live: () => undefined,
    web_live_meeting: () => localMeeting,
    speechmatics_status: () => ({ meetingId: localMeeting, active: !!speechSession, configured: speechConfigured, hasExisting: true,
      scope: "local", hasLocal: speechConfigured, verified: speechVerified, updatedAt: null, syncError: null }),
    set_speechmatics_key: ({ key }) => { speechConfigured = !!key; speechVerified = null; },
    test_speechmatics_key: () => {
      speechVerified = speechConfigured && speechMode !== "fail";
      return { ok: speechVerified, message: "" };
    },
    switch_speechmatics: async ({ meetingId, enabled, useExisting }) => {
      await sleep(450);
      if (typeof meetingId !== "string" || meetingId !== localMeeting) throw new Error("この Mac で文字起こし中の会議ではありません。");
      if (!enabled) return stopSpeechmatics(meetingId);
      if (!useExisting && !speechConfigured) throw new Error("キーを登録してください。");
      if (speechMode === "fail") throw new Error("Speechmatics に接続できませんでした。元のエンジンで続けています。");
      const session = { meetingId };
      speechSession = session;
      emit("speechmatics_state", { meetingId, active: true });
      if (speechMode === "fallback") window.setTimeout(() => {
        if (speechSession === session) stopSpeechmatics(meetingId, "Speechmatics との接続が切れたため、元のエンジンに戻しました。");
      }, 8000);
    },
    share_link: async ({ meetingId, op }) => {
      await sleep(300);
      const id = String(meetingId);
      if (op === "create") mockShares[id] = `https://myrec.example/s/mock${id}`;
      if (op === "revoke") delete mockShares[id];
      return mockShares[id] ?? null;
    },
    // 17.69 会社・人（モックは読むだけ）
    directory: async ({ method, path, body }) => {
      await sleep(150);
      const p = String(path).split("?")[0];
      // 17.70 録画の保存先（?storage=drive で、Drive を選んで移している途中から）
      if (p.startsWith("/v1/storage")) return mockStorageCall(String(method), String(path), body as Record<string, unknown> | undefined);
      const company = { id: "c_1", name: "株式会社ABC商事", kind: "external", domains: ["abc.example"], note: "商談の補足メモ", profile: { industry: "卸売", business: "法人向け商材の販売" }, profileMeta: { industry: { source: "ai", meetingId: "m-1", updatedAt: new Date().toISOString(), locked: false } }, nameLocked: false, createdBy: "ai", people: 1, meetings: 1, lastMeetingAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      const person = { id: "p_1", name: "山田 太郎", emails: ["yamada@abc.example"], companyId: "c_1", companyName: company.name, title: "部長", note: "連絡はメールで", profile: { department: "営業部", hobbies: "散歩" }, profileMeta: { hobbies: { source: "user", meetingId: null, updatedAt: company.updatedAt, locked: true } }, nameLocked: false, companyLocked: false, createdBy: "auto", self: false, meetings: 1, lastMeetingAt: company.lastMeetingAt, updatedAt: company.updatedAt };
      if (p.startsWith("/v1/dir/events/")) {
        const { event, personIds, companyIds } = body as { event: MacEvent; personIds?: string[]; companyIds?: string[] };
        const key = JSON.stringify([event.uid || [event.calendarId, event.id], Date.parse(event.start)]);
        // ?links=many で、長いメールアドレス・会社なし・別の会社の人を最初から紐づける（表示の確かめ用）
        const many = location.search.includes("links=many");
        const extra = many ? [
          { ...person, id: "p_2", name: "長い名前の人がいる場合 佐々木 一郎", companyName: company.name },
          { ...person, id: "p_3", name: "岩村", companyId: null, companyName: null },
          { ...person, id: "p_4", name: "yamato.kaneda.long-address@abc-trading.example", companyName: company.name },
          { ...person, id: "p_5", name: "鈴木 花子", companyId: "c_2", companyName: "別会社ホールディングス株式会社" },
        ] : [];
        const links = mockEventLinks.get(key) ?? new Set<string>(many ? [person.id, company.id, ...extra.map((x) => x.id)] : []);
        for (const id of [...(personIds ?? []), ...(companyIds ?? [])]) method === "DELETE" ? links.delete(id) : links.add(id);
        mockEventLinks.set(key, links);
        return { people: [person, ...extra].filter((x) => links.has(x.id)), companies: links.has(company.id) ? [company] : [] };
      }
      const q = new URLSearchParams(String(path).split("?")[1] ?? "").get("q")?.trim().toLowerCase() ?? "";
      const hit = (...v: string[]) => !q || q.split(/\s+/).every((w) => v.join("\n").toLowerCase().includes(w));
      if (p === "/v1/dir/company-suggestions") return { suggestions: [{ company, reason: "メールのドメイン（abc.example）" }] };
      if (p === "/v1/dir/person-suggestions") return { suggestions: [] };
      if (method !== "GET") throw new Error("モックでは、会社・人は変えられません");
      if (p === "/v1/dir/counts") return { companies: 1, people: 1, unlinked: 0, meetings: 1, pending: 0 };
      if (p === "/v1/dir/companies") { const list = hit(company.name, ...company.domains) ? [company] : []; return { total: list.length, companies: list }; }
      if (p === "/v1/dir/people") { const list = hit(person.name, ...person.emails, person.companyName) ? [person] : []; return { total: list.length, people: list }; }
      if (p === "/v1/dir/overview") return { companies: [company], people: [person], unlinked: 0, meetings: 1 };
      if (p.startsWith("/v1/dir/companies/")) return { company, people: [person], meetings: [] };
      if (p.startsWith("/v1/dir/people/")) return { person, meetings: [] };
      if (p.startsWith("/v1/dir/meetings/")) return { id: p.split("/").pop(), title: "商談", startedAt: company.updatedAt, people: [{ ...person, label: "", source: "auto" }], companies: [{ ...company, source: "derived" }], unresolved: [], noCompany: [], reviewed: true, needs: false };
      if (p === "/v1/dir/unlinked") return { total: 0, meetings: [] };
      if (p === "/v1/dir/log") return { log: [] };
      throw new Error("見つかりません");
    },
    booking_link: async ({ op, settings }) => {
      await sleep(300);
      if (op === "save") mockBooking = { url: mockBooking?.url ?? "https://myrec.example/b/mockBookingToken000000", ...(settings as object), problem: null };
      if (op === "revoke") mockBooking = null;
      return mockBooking;
    },
    set_mic_muted: ({ meetingId, on }) => {
      mockMuted = !!on;
      emit("mic_muted", { meetingId: String(meetingId), muted: mockMuted });
    },
    mic_muted: () => mockMuted,
    consume_capture_failure: () => null,
    list_capture_targets: async ({ meetingId }) => {
      scopeCapture(meetingId);
      await sleep(300);
      return {
        current: mockCapTarget,
        targets: [
          { kind: "window", id: 11, app: "zoom.us", title: "Zoom ミーティング", width: 1440, height: 900, onScreen: true },
          { kind: "window", id: 12, app: "Google Chrome", title: "Meet - 週次定例", width: 1280, height: 800, onScreen: true },
          { kind: "window", id: 13, app: "Keynote", title: "展示会の運営体制.key", width: 1200, height: 760, onScreen: false },
          { kind: "display", id: 1, app: "画面全体", title: "画面全体", width: 1728, height: 1117, onScreen: true },
        ],
      };
    },
    set_capture_target: ({ meetingId, target }) => {
      scopeCapture(meetingId);
      mockCapTarget = (target as CaptureTarget | null) ?? null;
    },
    capture_now: async ({ meetingId }) => {
      scopeCapture(meetingId);
      const id = String(meetingId);
      if (!mockCapTarget) throw new Error("no_target: 撮る対象（ウィンドウ）を選んでください");
      await sleep(400);
      const r = get(id);
      const item: CaptureItem = { id: `cap${Date.now()}`, ms: Math.max(0, Date.now() - new Date(r.meeting.startedAt).getTime()), file: "cap-mock.jpg", width: 1600, height: 900, source: `${mockCapTarget.app}：${mockCapTarget.title}`, uploaded: true };
      const list = [...(((mockExtra[id]?.captures as CaptureItem[] | undefined) ?? [])), item];
      mockExtra[id] = { ...(mockExtra[id] ?? {}), captures: list };
      emit("captures_changed", { meetingId: id, captures: list });
      return item;
    },
    // 17.16：模擬のカレンダー（ドメインのちがう 3 つのアカウント）
    request_calendar_access: () => true,
    set_account_order: ({ ids }) => {
      mockOrder = (ids as string[]) ?? [];
    },
    set_primary_calendar: ({ id }) => {
      mockPrimary = (id as string | null) ?? null;
    },
    list_calendars: () => ({ calendars: mockCals, hidden: [...mockHidden], primary: mockPrimary, accountOrder: mockOrder, colors: { ...mockColors }, google: { accounts: [{ id: "g1", email: "me@google.example", broken: null }], errors: [], configured: true }, macReason: null }),
    rsvp_event: ({ eventId, response }) => {
      const cur = mockEvents().find((x) => x.id === eventId)!;
      const next = { ...cur, myResponse: String(response) };
      mockEventEdits.set(cur.id, next);
      emit("calendar_changed", {} as Record<string, never>);
      return next;
    },
    google_connect: () => undefined,
    google_disconnect: () => undefined,
    list_events_range: ({ start, end }) => {
      const s = new Date(String(start)).getTime();
      const e = new Date(String(end)).getTime();
      return mockEvents().filter((x) => new Date(x.end).getTime() > s && new Date(x.start).getTime() < e);
    },
    save_event: ({ event }) => {
      const ev = event as Partial<MacEvent>;
      const cur = mockEventEdits.get(ev.id ?? "") ?? mockEvents().find((x) => x.id === ev.id);
      const id = ev.id || `mev${Date.now()}`;
      const next: MacEvent = { ...(cur ?? { id, calendarId: mockCals[0].id, title: "", start: "", end: "", allDay: false, location: "", notes: "", url: null, attendees: [], organizerIsSelf: true, recurring: false, writable: true }), ...ev, id } as MacEvent;
      mockEventEdits.set(id, next);
      mockDeleted.delete(id);
      emit("calendar_changed", {} as Record<string, never>);
      return next;
    },
    delete_event: ({ eventId }) => {
      mockDeleted.add(String(eventId));
      emit("calendar_changed", {} as Record<string, never>);
    },
    set_event_color: ({ id, color }) => {
      const cur = mockEventEdits.get(String(id));
      const base = cur ?? mockEvents().find((x) => x.id === String(id));
      if (base) mockEventEdits.set(String(id), { ...base, color: color ? String(color).toLowerCase() : null });
      emit("calendar_changed", {} as Record<string, never>);
    },
    set_calendar_color: ({ id, color }) => {
      if (color) mockColors[String(id)] = String(color).toLowerCase();
      else delete mockColors[String(id)];
      return { ...mockColors };
    },
    set_hidden_calendars: ({ ids }) => {
      mockHidden = new Set(ids as string[]);
      return [...mockHidden];
    },
    // 17.37 模擬：先に見つかった鍵の資料を返す
    event_prep: ({ keys }) => {
      const k = (keys as string[]).find((x) => mockPreps[x]) ?? (keys as string[])[0];
      return mockPreps[k] ?? { key: k, agenda: "", premises: "", files: [], updatedAt: null };
    },
    set_event_prep: ({ key, prep }) => {
      const cur = mockPreps[String(key)] ?? { key: String(key), agenda: "", premises: "", files: [], updatedAt: null };
      mockPreps[String(key)] = { ...cur, ...(prep as { agenda: string; premises: string }), updatedAt: new Date().toISOString() };
      return mockPreps[String(key)];
    },
    prep_file_add: async ({ key, name, data, ai }) => {
      await sleep(500);
      const cur = mockPreps[String(key)] ?? { key: String(key), agenda: "", premises: "", files: [], updatedAt: null };
      const ext = /\.(png|jpe?g|gif|webp)$/i.exec(String(name))?.[1].toLowerCase();
      const type = ext ? `image/${ext === "jpg" ? "jpeg" : ext}` : /\.pdf$/i.test(String(name)) ? "application/pdf" : "application/octet-stream";
      const file = { id: newId("prep-file"), name: String(name), type, size: atob(String(data)).length,
        ai: ai !== false, text: /\.(docx|xlsx|pptx|txt|md|csv)$/i.test(String(name)), addedAt: new Date().toISOString() };
      if (ext) mockPrepImages.set(file.id, `data:${type};base64,${data}`);
      mockPreps[String(key)] = { ...cur, files: [...cur.files, file], updatedAt: new Date().toISOString() };
      return { prep: mockPreps[String(key)], file };
    },
    prep_file_url: ({ fileId }) => {
      const src = mockPrepImages.get(String(fileId));
      if (!src) throw new Error("画像がありません");
      return src;
    },
    prep_file_ai: ({ key, fileId, ai }) => {
      const cur = mockPreps[String(key)];
      cur.files = cur.files.map((f) => (f.id === fileId ? { ...f, ai: !!ai } : f));
      return cur;
    },
    prep_file_remove: ({ key, fileId }) => {
      const cur = mockPreps[String(key)];
      cur.files = cur.files.filter((f) => f.id !== fileId);
      return cur;
    },
    prep_file_open: () => {
      window.alert("（模擬）資料を開きます");
    },
    open_external: ({ url }) => {
      (window as unknown as { __opened?: string[] }).__opened = [...((window as unknown as { __opened?: string[] }).__opened ?? []), String(url)];
    },
    // 17.14：模擬。登録した言葉のカタカナをひらがなにしたものを聞き間違いとみなす
    add_term_in_meeting: async ({ meetingId, term }) => {
      await sleep(900);
      const id = String(meetingId);
      const t = String(term).trim();
      const added = !vocabulary.includes(t);
      if (added) vocabulary = [...vocabulary, t];
      const hira = t.replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
      const r = get(id);
      let count = 0;
      if (hira !== t) {
        for (const u of r.utterances) {
          if (u.text.includes(hira)) {
            u.text = u.text.split(hira).join(t);
            u.revision += 1;
            count += 1;
            emit("utterance", { ...u });
          }
        }
      }
      const batch = `b${Date.now()}`;
      if (count) emit("terms_fixed", { meetingId: id, batch, count, pairs: [{ from: hira, to: t }] });
      return { term: t, added, fixed: count, batch: count ? batch : null };
    },
    undo_term_fixes: () => 0,
    add_capture_image: async ({ meetingId, width, height }) => {
      const id = String(meetingId);
      const r = get(id);
      const end = r.meeting.endedAt ? new Date(r.meeting.endedAt).getTime() : Date.now();
      const item: CaptureItem = { id: `cap${Date.now()}`, ms: Math.max(0, Math.min(Date.now(), end) - new Date(r.meeting.startedAt).getTime()), file: "cap-paste.png", width: Number(width) || 1600, height: Number(height) || 900, source: "貼り付け", uploaded: true };
      const list = [...(((mockExtra[id]?.captures as CaptureItem[] | undefined) ?? [])), item];
      mockExtra[id] = { ...(mockExtra[id] ?? {}), captures: list };
      emit("captures_changed", { meetingId: id, captures: list });
      return item;
    },
    delete_capture: ({ meetingId, captureId }) => {
      const id = String(meetingId);
      const list = ((mockExtra[id]?.captures as CaptureItem[] | undefined) ?? []).filter((c) => c.id !== captureId);
      mockExtra[id] = { ...(mockExtra[id] ?? {}), captures: list };
      emit("captures_changed", { meetingId: id, captures: list, removed: String(captureId) });
    },
    capture_src: () => ({ url: MOCK_CAPTURE_IMG }),
    current_audio_target: () => {
      const run = [...recs.values()].flatMap((r) => r.runs).find((r) => r.state === "running" || r.state === "starting");
      return run?.tracks.find((t) => t.kind === "browser")?.device ?? null;
    },
    choose_capture_browser: async ({ name }) => {
      await sleep(300);
      const run = [...recs.values()].flatMap((r) => r.runs).find((r) => r.state === "running" || r.state === "starting");
      if (run) {
        const track = run.tracks.find((t) => t.kind === "browser");
        if (!track?.device || run.state !== "running") throw new Error("録音対象が確定してから選んでください");
        track.device = String(name);
        emit("audio_target_changed", { target: String(name) });
      } else {
        throw new Error("録音対象が確定してから選んでください");
      }
    },
    save_settings: ({ settings: s }) => {
      settings = { ...(s as Settings), openaiKeySet: settings.openaiKeySet, serverTokenSet: settings.serverTokenSet };
      return { ...settings };
    },
    set_openai_key: ({ key }) => {
      settings.openaiKeySet = !!key;
    },
    test_openai: () =>
      settings.openaiKeySet
        ? { ok: true, message: "接続できました（gpt-transcribe）" }
        : { ok: false, message: "API キーが設定されていません" },
    set_server_token: ({ token }) => {
      settings.serverTokenSet = !!token;
    },
    list_inputs: () => ({ inputs }),
    list_browsers: () => ({ browsers }),
    list_notices: () => [...notices],
    // ----- 6.2 -----
    list_upcoming_events: () => (settings.calendarEnabled ? events.filter((e) => new Date(e.end).getTime() > Date.now()) : []),
    find_meeting_url: () => {
      // ?find=none|notrunning|denied で失敗の表示を確かめる
      switch (params.get("find")) {
        case "none":
          return { url: null, title: null, reason: "not_found" };
        case "notrunning":
          return { url: null, title: null, reason: "not_running" };
        case "denied":
          return { url: null, title: null, reason: "not_authorized" };
      }
      return { url: "https://meet.google.com/abc-defg-hij", title: "Meet - デザインレビュー" };
    },
    start_from_event: ({ eventId, transcribe, bot, event }) => startFromEvent(String(eventId), !!transcribe, !!bot, (event as CalendarEvent | null) ?? undefined),
    get_usage: (): Usage | null =>
      settings.serverUrl && settings.serverTokenSet
        ? { month: iso(new Date()).slice(0, 7), botMinutes: params.get("usage") === "high" ? 571 : 12, limitMinutes: params.get("usage") === "nolimit" ? null : 600 }
        : null,
    // ----- 6.4 -----
    test_server: () =>
      !settings.serverUrl
        ? { ok: false, message: "サーバーの URL が設定されていません" }
        : !settings.serverTokenSet
          ? { ok: false, message: "端末トークンが設定されていません" }
          : { ok: true, message: "接続できました（今月の録音ボット 12 分）" },
    open_data_dir: () => "~/Library/Application Support/jp.myrec.desktop",
    get_sync_status: () => ({ ...sync }),
    rename_speaker: ({ meetingId, speaker, from, to }) => {
      const r = get(String(meetingId));
      const f = (from as string | null) || null;
      const t = String(to ?? "").trim();
      let n = 0;
      for (const u of r.utterances) {
        if (u.speaker !== speaker || (mockNames[u.id] ?? null) !== f) continue;
        if (t) mockNames[u.id] = t;
        else delete mockNames[u.id];
        n++;
      }
      emit("meeting_changed", { meetingId: r.meeting.id });
      return n;
    },
    set_meeting_extra: ({ meetingId, key, value }) => {
      const id = String(meetingId);
      mockExtra[id] = { ...(mockExtra[id] ?? {}), [String(key)]: value };
      if (key === "calendarEvent") emit("meeting_changed", { meetingId: id });
    },
    name_meeting: async ({ meetingId }) => {
      const id = String(meetingId);
      const r = get(id);
      if (r.utterances.filter((u) => !u.hidden).reduce((n, u) => n + u.text.length, 0) < 120) throw new Error("字幕が短いため、会議名を付けられません");
      await sleep(700);
      const who = (mockExtra[id]?.participants as { name: string }[] | undefined)?.[0]?.name;
      const t = `${who ? `${who}｜` : ""}導入の進め方と見積もりの相談`;
      r.meeting.title = t;
      mockExtra[id] = { ...(mockExtra[id] ?? {}), titleSource: "ai" };
      emit("meeting_changed", { meetingId: id });
      return t;
    },
    run_assist: async ({ meetingId, mode: asked }) => {
      const id = String(meetingId);
      const mode = (asked ?? mockExtra[id]?.assistMode) as AssistMode | undefined;
      if (mode !== "cue" && mode !== "brainstorm") return [];
      emit("assist_state", { meetingId: id, state: "thinking" });
      await sleep(900);
      const r = get(id);
      const last = r.utterances.filter((u) => !u.hidden).slice(-1)[0];
      const old = ((mockExtra[id]?.assist as AssistDoc | undefined)?.comments ?? []);
      const pool: Omit<AssistComment, "id" | "ms" | "mode">[] =
        mode === "cue"
          ? [
              { kind: "answer", text: "延長料金は休憩調整費と二重なので、なしで出し直すと伝える", detail: "見積もり規定 3 条（前提と議題の資料）" },
              { kind: "check", text: "搬入の開始時刻と、当日の責任者の名前を確認", detail: "" },
              { kind: "caution", text: "追加の人員は「確約」ではなく「手配を試みる」と言う", detail: "人員は前日に確定（前提）" },
              { kind: "propose", text: "前回の展示会の写真つき報告書を送ると提案", detail: "" },
            ]
          : [
              { kind: "idea", text: "設営を2班に分け、前日夕方に半分を先に組む", detail: "" },
              { kind: "angle", text: "来場者の動線から見ると、受付の位置を先に決めたい", detail: "" },
              { kind: "question", text: "「人が足りない」は何時台の話か？", detail: "" },
              { kind: "organize", text: "決まった：人数・ホテル／未定：延長料金・ノベルティ", detail: "" },
            ];
      const fresh = pool.filter((c) => !old.some((o) => o.text === c.text)).slice(0, 1).map((c, i) => ({ ...c, id: `a${last?.startMs ?? 0}-${i}-${old.length}`, ms: last?.startMs ?? 0, mode }));
      const assist: AssistDoc = { comments: [...old, ...fresh], updatedAt: new Date().toISOString() };
      mockExtra[id] = { ...(mockExtra[id] ?? {}), assist };
      emit("assist_state", { meetingId: id, state: "idle" });
      emit("assist_changed", { meetingId: id, assist });
      return fresh;
    },
    set_issue_mode: ({ meetingId, on }) => {
      const id = String(meetingId);
      mockExtra[id] = { ...(mockExtra[id] ?? {}), issueMode: !!on };
      emit("meeting_changed", { meetingId: id });
      if (on) void handlers.refresh_issues({ meetingId: id });
    },
    refresh_issues: async ({ meetingId }) => {
      const id = String(meetingId);
      emit("issues_state", { meetingId: id, state: "updating" });
      await sleep(1200);
      const issues: IssuesState = {
        purpose: "12月の展示会の運営体制を決める",
        current: "i3",
        updatedAt: new Date().toISOString(),
        count: get(id).utterances.length,
        issues: [
          { id: "i1", title: "設営の人数", status: "decided", summary: "こちらから4人。足りなければ当日朝に2人追加。搬入は前日17時から。", todos: [], open: "", at: "13:27" },
          { id: "i2", title: "ホテルと領収書", status: "decided", summary: "ホテルは先方がまとめて手配。領収書は共有フォルダへ。", todos: [{ text: "共有フォルダを作る", owner: "佐藤さん" }], open: "", at: "13:28" },
          { id: "i3", title: "延長料金の扱い", status: "decided", summary: "休憩調整費と二重のため、延長料金はなしで計算し直す。", todos: [{ text: "12/6・12/17 の見積もりを出し直す", owner: "自分" }], open: "", at: "13:29" },
          { id: "i4", title: "当日の運営マニュアル", status: "discussing", summary: "受付の流れを1枚にまとめる方向。", todos: [], open: "誰がいつまでに作るか", at: "13:12" },
          { id: "i5", title: "ノベルティの数", status: "pending", summary: "来場見込みが出てから決める（来週）。", todos: [], open: "", at: "13:06" },
        ],
      };
      mockExtra[id] = { ...(mockExtra[id] ?? {}), issues };
      emit("issues_changed", { meetingId: id, issues });
      return issues;
    },
    make_minutes: async ({ meetingId }) => {
      const id = String(meetingId);
      emit("issues_state", { meetingId: id, state: "minutes" });
      await sleep(1500);
      const data: MinutesData = {
        purpose: "12月の展示会の運営体制（設営・宿泊・費用）を決める。",
        decisions: [
          { text: "設営はこちらから4人。足りなければ当日朝に2人追加する。", at: "13:28" },
          { text: "ホテルは先方がまとめて手配。領収書は共有フォルダに入れる。", at: "13:28" },
          { text: "延長料金は休憩調整費と二重になるため、なしで計算し直す。", at: "13:29" },
        ],
        todos: [
          { text: "12/6 の見積もりを延長料金なしで出し直して送る", owner: "自分", due: "今日中" },
          { text: "12/17 の見積もりも同じく出し直す", owner: "自分", due: "" },
          { text: "領収書を入れる共有フォルダを作る", owner: "佐藤さん", due: "" },
        ],
        topics: [
          { title: "設営の人数", status: "decided", body: "搬入は前日17時から。人数を先に決めたいと話があり、こちらから4人出すことにした。" },
          { title: "当日の運営マニュアル", status: "discussing", body: "受付の流れを1枚にまとめる方向。担当と期限は決まらなかった。" },
          { title: "延長料金の扱い", status: "decided", body: "休憩調整費があるため延長料金と二重になっていた。延長料金はなしにする。" },
        ],
        pending: ["ノベルティの数（来週）", "運営マニュアルの担当と期限"],
        next: "",
      };
      const m: MinutesDoc = { data, text: "# 議事メモ（模擬）", generatedAt: new Date().toISOString(), model: "mock" };
      mockExtra[id] = { ...(mockExtra[id] ?? {}), minutes: m };
      emit("meeting_changed", { meetingId: id });
      return m;
    },
    ask_all: async ({ question }) => {
      const q = String(question ?? "").trim();
      if (!q) throw new Error("質問を入れてください");
      await sleep(1200);
      const all = [...recs.values()].filter((r) => r.meeting.status === "ended").sort((a, b) => b.meeting.startedAt.localeCompare(a.meeting.startedAt));
      const picked = all.slice(0, 2);
      const sources = picked.map((r, i) => ({ n: i + 1, meetingId: r.meeting.id, title: r.meeting.title, startedAt: r.meeting.startedAt }));
      const at = (r: MeetingRec) => hm(new Date(new Date(r.meeting.startedAt).getTime() + (r.utterances[0]?.startMs ?? 0)).toISOString());
      return {
        answer: `（模擬の答え）「${q}」について：\n- ${picked[0]?.meeting.title ?? "会議"}で、見積もりを来週送ると話していました [#1 ${picked[0] ? at(picked[0]) : "10:00"}]\n- ${picked[1]?.meeting.title ?? "会議"}では費用の確認が残っています [#2]`,
        sources,
        meetings: all.length,
        model: "mock",
      };
    },
    ask_meeting: async ({ meetingId, question, memo }) => {
      const id = String(meetingId);
      const q = String(question ?? "").trim();
      if (!q) throw new Error("質問を入れてください");
      await sleep(900);
      const last = get(id).utterances.filter((u) => !u.hidden).slice(-1)[0];
      if (memo) return { id: "memo", q, a: `## 決まったこと\n- リリースは **予定どおり** 進める\n\n## 次にやること\n- [ ] 通知の文言を見直す（自分・今日中）\n- [ ] デザインの色を直す（佐藤 花子）`, at: new Date().toISOString() };
      const item = { id: `qa-${Date.now()}`, q, a: `（模擬の答え）「${q}」について：\n- 最後の発言は「${last?.text ?? "まだありません"}」です。\n- 見積もりは来週送る、と話していました。`, at: new Date().toISOString(), model: "mock" };
      const prev = (mockExtra[id]?.qa as QaItem[] | undefined) ?? [];
      mockExtra[id] = { ...(mockExtra[id] ?? {}), qa: [...prev, item] };
      emit("meeting_changed", { meetingId: id });
      return item;
    },
    summarize_meeting: async ({ meetingId }) => {
      const id = String(meetingId);
      const r = get(id);
      const vis = r.utterances.filter((u) => !u.hidden);
      if (!vis.length) throw new Error("字幕がないため、要約を作れません");
      await sleep(1200);
      const pick = (i: number) => vis[Math.min(vis.length - 1, Math.floor((vis.length * i) / 4))];
      const data: SummaryData = {
        v: 1,
        overview: "見本の要約です。導入の進め方と費用について話し、次回までに見積もりを用意することになりました。",
        decisions: [{ text: "まず 1 チームで 2 週間試す", ms: pick(1).startMs }],
        issues: [{ text: "既存の議事録との置き換え方が決まっていない", ms: pick(2).startMs }],
        todos: [{ text: "見積もりを送る", owner: "自分", due: "来週の金曜", ms: pick(3).startMs }],
        generatedAt: new Date().toISOString(),
        model: "mock",
      };
      const kept = (mockExtra[id]?.summaryData?.todos ?? []).filter((t) => t.touched);
      data.todos = [...kept, ...data.todos.filter((t) => !kept.some((k) => k.text === t.text))];
      mockExtra[id] = { ...(mockExtra[id] ?? {}), summary: data.overview, summaryData: data };
      return structuredClone(data);
    },
    get_vocabulary: () => [...vocabulary],
    suggest_vocabulary: async () => {
      await sleep(900);
      const all = [{ term: "ミライ工房", reason: "メールのドメイン・字幕で「未来幸房」と誤変換" }, { term: "佐藤 花子", reason: "参加者・3つの会議" }, { term: "ABC商事", reason: "会議名・参加者" }, { term: "高速拘束時間", reason: "字幕で何度も出る用語" }];
      return { terms: all.filter((t) => !vocabulary.includes(t.term)), meetings: 12 };
    },
    save_vocabulary: ({ terms }) => {
      vocabulary = [...new Set((terms as string[]).map((t) => t.trim()).filter(Boolean))];
      return [...vocabulary];
    },
    test_server_anthropic: () => ({ ok: true, message: "Claude につながりました（要約のモデル：Claude Opus 5.5）" }),
    get_update_state: () => ({ ...update }),
    check_update: async () => {
      await sleep(600);
      update = params.get("update") === "on" ? { ...update, state: "available", version: "0.1.2", notes: "要約・単語登録・自動更新", checkedAt: new Date().toISOString() } : { ...update, state: "idle", checkedAt: new Date().toISOString() };
      return { ...update };
    },
    install_update: async () => {
      await sleep(800);
    },
    login: ({ password, email }) => {
      if (password !== "test-pass") throw new Error("メールアドレスかパスワードが違います");
      const e = (email as string | null) || "admin";
      settings = { ...settings, serverUrl: "https://myrec.example.workers.dev", serverTokenSet: true, accountEmail: e, accountName: e === "admin" ? "管理者" : e.split("@")[0], accountRole: e === "admin" ? "admin" : "member" };
      return { ...settings };
    },
    logout: () => {
      settings = { ...settings, serverTokenSet: false, accountEmail: "", accountName: "", accountRole: "" };
      return { ...settings };
    },
    permissions: () => ({ mic: "granted", speech: "not_needed", calendar: "undetermined", systemAudio: "test" }),
    request_permission: () => ({ mic: "granted", speech: "not_needed", calendar: "undetermined", systemAudio: "test" }),
    start_audio_test: () => {
      let n = 0;
      mockTestTimer = window.setInterval(() => {
        n++;
        emit("audio_test", { mic: 0.2 + 0.5 * Math.abs(Math.sin(n / 3)), browser: n % 20 < 10 ? 0.4 * Math.abs(Math.sin(n / 2)) : 0 });
      }, 100);
    },
    stop_audio_test: () => {
      clearInterval(mockTestTimer);
      return { mic: 0.7, browser: 0.4 };
    },
    audio_test_transcribe: () => ({ text: "マイクのテストです。聞こえていますか。", engine: "mac" }),
    open_privacy: () => undefined,
    screen_access: () => false,
    relaunch_app: () => undefined,
    sync_now: async () => {
      if (!settings.cloudSync) return { ...sync, state: "off" };
      sync = { ...sync, state: "syncing" };
      emit("sync_state", { ...sync });
      await new Promise((r) => setTimeout(r, 700));
      sync =
        params.get("sync") === "error"
          ? { ...sync, state: "error", message: "同期できませんでした：サーバーにつながりません" }
          : {
              ...sync,
              state: "idle",
              lastSyncedAt: new Date().toISOString(),
              filesAvailable: false,
              message: settings.cloudSyncAudio ? "サーバーに音声の置き場（R2）がないため、音声は同期していません。" : null,
            };
      emit("sync_state", { ...sync });
      return { ...sync };
    },
    // 17.13 会議の見張り：?call=start|auto|end|error で知らせを試す
    call_prompt_state: () => {
      const k = params.get("call");
      if (!k && k !== "") return null;
      const start = new Date(Date.now() - 60_000).toISOString();
      const end = new Date(Date.now() + 29 * 60_000).toISOString();
      if (k === "end") return { id: "cp1", type: "end", title: "会議が終わったようです", body: "Zoom がマイクを使い終えました。記録を止めますか？", app: "Zoom", bundle: "us.zoom.xos", countdown: 20 };
      if (k === "join") return { id: "cp1", type: "join", title: "まもなく会議が始まります", body: `${new Date(Date.now() + 180_000).getHours()}:${String(new Date(Date.now() + 180_000).getMinutes()).padStart(2, "0")}「ABC商事 山田様｜新サービスのご提案」（あと 3 分）`, url: "https://meet.google.com/abc-defg-hij", showFor: 240 };
      if (k === "error") return { id: "cp1", type: "error", title: "記録を始められませんでした", body: "音声ヘルパーが起動していないため、音声を取得できません" };
      return {
        id: "cp1", type: "start", title: "会議が始まったようです",
        body: k === "meet" ? "Google Chrome で Google Meet に参加しています" : "Zoom がマイクを使っています",
        app: k === "meet" ? "Google Chrome" : "Zoom", key: k === "meet" ? "browser" : "zoom", bundle: "us.zoom.xos",
        url: null, event: { id: "e1", title: "ABC商事 山田様｜新サービスのご提案", start, end },
        auto: k === "auto", countdown: k === "auto" ? 5 : 0, showFor: 15,
      };
    },
    call_prompt_action: ({ action }) => {
      emit("call_prompt", null);
      if (action === "mute_app" || action === "auto_app") settings = { ...settings, detectModes: { ...(settings.detectModes ?? {}), zoom: action === "mute_app" ? "off" : "auto" } };
    },
    notice_action: ({ noticeId, actionId }) => {
      const n = notices.find((x) => x.id === noticeId);
      notices = notices.filter((x) => x.id !== noticeId);
      if (!n) return;
      if (n.kind === "upcoming") {
        const eventId = n.id.replace(/^upcoming:/, "");
        if (actionId === "start_transcription") startFromEvent(eventId, true, false);
        if (actionId === "call_bot") startFromEvent(eventId, false, true);
        return;
      }
      const r = n.meetingId ? recs.get(n.meetingId) : undefined;
      if (r && actionId === "cancel_bot") leaveBot(r);
      if (r && actionId === "retry_bot" && r.meeting.meetingUrl) callBot(r, r.meeting.meetingUrl);
    },
  };

  // ショートカットの真似（本物はコアのグローバルショートカット）。⌘⇧B / ⌘⇧R（Ctrl でも可）
  window.addEventListener("keydown", (e) => {
    if (!settings.shortcutsEnabled || !(e.metaKey || e.ctrlKey) || !e.shiftKey) return;
    const k = e.key.toLowerCase();
    if (k === "b") {
      e.preventDefault();
      emit("navigate", { route: "#/", focus: "bot" });
    } else if (k === "r") {
      e.preventDefault();
      const live = [...recs.values()].find(
        (r) => r.meeting.status === "active" && r.runs.some((x) => x.state === "running" || x.state === "starting"),
      );
      if (live) {
        handlers.stop_transcription({ meetingId: live.meeting.id });
        emit("navigate", { route: `#/meeting/${live.meeting.id}` });
      } else {
        const m = handlers.create_meeting({}) as Meeting;
        startRun(get(m.id), settings.defaultEngine);
        emit("navigate", { route: `#/meeting/${m.id}` });
      }
    }
  });

  return {
    async invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
      await sleep(rand(60, 180));
      const h = handlers[cmd];
      if (!h) throw new Error(`ダミーに未実装の命令です：${cmd}`);
      return h(args) as T;
    },
    async listen(event, handler): Promise<Unlisten> {
      const set = listeners.get(event) ?? new Set<Handler>();
      set.add(handler as Handler);
      listeners.set(event, set);
      return () => set.delete(handler as Handler);
    },
    audioSrc: () => null,
  };
}


// ---- 17.70 録画の保存先（モック） ----
const mockStorage = {
  drive: new URLSearchParams(location.search).get("storage") === "drive"
    ? { accountId: "ga1", folderId: "fold-rec", folderName: "myrec 録画", url: "https://drive.google.com/drive/folders/fold-rec", moving: true, movedFiles: 12, movedBytes: 3.2 * 1024 ** 3, lastError: null as string | null }
    : null,
  left: { files: 41, bytes: 17.4 * 1024 ** 3 },
  inDrive: { files: 0, bytes: 0 },
  failed: [] as { key: string; message: string }[],
  accounts: [{ id: "ga1", email: "me@example.com", broken: null }],
  googleConfigured: true,
};
const mockDriveTree: Record<string, { id: string; name: string; kind: "root" | "shared" | "folder" }[]> = {
  "": [{ id: "root", name: "マイドライブ", kind: "root" }, { id: "sd1", name: "営業チーム", kind: "shared" }],
  root: [{ id: "fold-rec", name: "myrec 録画", kind: "folder" }, { id: "fold-docs", name: "資料", kind: "folder" }],
  sd1: [{ id: "fold-team", name: "会議の録画", kind: "folder" }],
};
async function mockStorageCall(method: string, path: string, body?: Record<string, unknown>) {
  const u = new URL(path, "http://x");
  if (u.pathname === "/v1/storage/folders") return { parent: null, folders: mockDriveTree[u.searchParams.get("parent") ?? ""] ?? [] };
  if (u.pathname === "/v1/storage/connect") return { url: "https://accounts.google.com/o/oauth2/v2/auth?mock=1" };
  if (u.pathname === "/v1/storage/drive" && method === "PUT") {
    const id = String(body?.folder ?? "");
    const name = Object.values(mockDriveTree).flat().find((f) => f.id === id)?.name ?? "貼ったフォルダ";
    mockStorage.drive = { accountId: "ga1", folderId: id, folderName: name, url: `https://drive.google.com/drive/folders/${id}`, moving: true, movedFiles: 0, movedBytes: 0, lastError: null };
  }
  if (u.pathname === "/v1/storage/drive" && method === "DELETE") mockStorage.drive = null;
  if (u.pathname === "/v1/storage/move" && mockStorage.drive) mockStorage.drive.moving = body?.on !== false;
  // 移している途中なら、読むたびに 1 件進める
  if (mockStorage.drive?.moving && mockStorage.left.files > 0) {
    const b = mockStorage.left.bytes / mockStorage.left.files;
    mockStorage.left = { files: mockStorage.left.files - 1, bytes: mockStorage.left.bytes - b };
    mockStorage.drive.movedFiles += 1;
    mockStorage.drive.movedBytes += b;
    if (mockStorage.left.files === 0) mockStorage.drive.moving = false;
  }
  return structuredClone(mockStorage);
}
