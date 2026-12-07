//! 画面とやり取りする型（CONTRACTS.md 3.1）。serde は camelCase。
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Speaker {
    Me,
    Browser,
}
impl Speaker {
    pub fn as_str(&self) -> &'static str {
        match self {
            Speaker::Me => "me",
            Speaker::Browser => "browser",
        }
    }
    pub fn parse(s: &str) -> Speaker {
        if s == "me" { Speaker::Me } else { Speaker::Browser }
    }
    pub fn label(&self) -> &'static str {
        match self {
            Speaker::Me => "自分",
            Speaker::Browser => "ブラウザ音声",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Hash)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    Mic,
    Browser,
}
impl TrackKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            TrackKind::Mic => "mic",
            TrackKind::Browser => "browser",
        }
    }
    pub fn parse(s: &str) -> Option<TrackKind> {
        match s {
            "mic" => Some(TrackKind::Mic),
            "browser" => Some(TrackKind::Browser),
            _ => None,
        }
    }
    pub fn speaker(&self) -> Speaker {
        match self {
            TrackKind::Mic => Speaker::Me,
            TrackKind::Browser => Speaker::Browser,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineId {
    Mac,
    Openai,
}
impl EngineId {
    pub fn as_str(&self) -> &'static str {
        match self {
            EngineId::Mac => "mac",
            EngineId::Openai => "openai",
        }
    }
    pub fn parse(s: &str) -> EngineId {
        if s == "openai" { EngineId::Openai } else { EngineId::Mac }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RunState {
    Starting,
    Running,
    Degraded,
    Reconnecting,
    Stopping,
    Stopped,
    Failed,
}
impl RunState {
    pub fn as_str(&self) -> &'static str {
        match self {
            RunState::Starting => "starting",
            RunState::Running => "running",
            RunState::Degraded => "degraded",
            RunState::Reconnecting => "reconnecting",
            RunState::Stopping => "stopping",
            RunState::Stopped => "stopped",
            RunState::Failed => "failed",
        }
    }
    pub fn parse(s: &str) -> RunState {
        match s {
            "starting" => RunState::Starting,
            "running" => RunState::Running,
            "degraded" => RunState::Degraded,
            "reconnecting" => RunState::Reconnecting,
            "stopping" => RunState::Stopping,
            "failed" => RunState::Failed,
            _ => RunState::Stopped,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BotState {
    None,
    Preparing,
    Waiting,
    Joined,
    Recording,
    Ingesting,
    Done,
    Failed,
}
impl BotState {
    pub fn as_str(&self) -> &'static str {
        match self {
            BotState::None => "none",
            BotState::Preparing => "preparing",
            BotState::Waiting => "waiting",
            BotState::Joined => "joined",
            BotState::Recording => "recording",
            BotState::Ingesting => "ingesting",
            BotState::Done => "done",
            BotState::Failed => "failed",
        }
    }
    pub fn parse(s: &str) -> BotState {
        match s {
            "preparing" => BotState::Preparing,
            "waiting" => BotState::Waiting,
            "joined" => BotState::Joined,
            "recording" => BotState::Recording,
            "ingesting" => BotState::Ingesting,
            "done" => BotState::Done,
            "failed" => BotState::Failed,
            _ => BotState::None,
        }
    }
    pub fn is_active(&self) -> bool {
        matches!(self, BotState::Preparing | BotState::Waiting | BotState::Joined | BotState::Recording)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MeetingStatus {
    Active,
    Ended,
    Interrupted,
}
impl MeetingStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            MeetingStatus::Active => "active",
            MeetingStatus::Ended => "ended",
            MeetingStatus::Interrupted => "interrupted",
        }
    }
    pub fn parse(s: &str) -> MeetingStatus {
        match s {
            "active" => MeetingStatus::Active,
            "interrupted" => MeetingStatus::Interrupted,
            _ => MeetingStatus::Ended,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSummary {
    pub id: String,
    pub title: String,
    pub started_at: String,
    pub duration_min: Option<i64>,
    pub has_transcript: bool,
    pub has_recording: bool,
    pub status: MeetingStatus,
    /// 録画がある（追加情報の video）
    #[serde(default)]
    pub has_video: bool,
    #[serde(default)]
    pub has_summary: bool,
    /// 参加者の名前（「、」区切り）。参加者がなければ、字幕の話者名
    #[serde(default)]
    pub people: Option<String>,
    /// 参加者のメールアドレス（「、」区切り。一覧の検索の手がかりを見せるため）
    #[serde(default)]
    pub emails: Option<String>,
    /// 一覧に出す要約の頭（要約の概要 ＞ 要約 ＞ 議事メモ。160 文字まで）
    #[serde(default)]
    pub summary_text: Option<String>,
    /// 17.18 結び付けた予定（追加情報の calendarEvent：{id, uid, calendarId, title, start, end} か {detached:true}）
    #[serde(default)]
    pub calendar_event: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Utterance {
    pub id: String,
    pub meeting_id: String,
    pub speaker: Speaker,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
    pub engine: String,
    pub finalized_at: String,
    pub revision: i64,
    pub hidden: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackInfo {
    pub kind: TrackKind,
    pub state: String,
    pub device: Option<String>,
    /// この Mac にある録音（止めたあとにまとめた m4a）。なければ None
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub audio_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptionRun {
    pub id: String,
    pub engine: EngineId,
    pub state: RunState,
    pub started_ms: i64,
    pub stopped_ms: Option<i64>,
    pub tracks: Vec<TrackInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BotSession {
    pub state: BotState,
    pub bot_id: Option<String>,
    pub recording_started_at: Option<String>,
    pub recording_offset_ms: Option<i64>,
    pub audio_path: Option<String>,
    pub error: Option<String>,
}
impl BotSession {
    pub fn none() -> Self {
        BotSession { state: BotState::None, bot_id: None, recording_started_at: None, recording_offset_ms: None, audio_path: None, error: None }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Meeting {
    pub id: String,
    pub title: String,
    pub meeting_url: Option<String>,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub status: MeetingStatus,
}

/// 記録が途切れた区間（スリープなど）。会議内の ms
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Gap {
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDetail {
    pub meeting: Meeting,
    pub utterances: Vec<Utterance>,
    pub runs: Vec<TranscriptionRun>,
    pub bot: BotSession,
    #[serde(default)]
    pub gaps: Vec<Gap>,
    /// 会議の追加情報（主催者・参加者・要約・動画・CRM の ID）。ほかのアプリが同期で足したもの（CONTRACTS.md 9章）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra: Option<serde_json::Value>,
    /// 発言ごとの話者名（CRM の文字起こしなど）
    #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
    pub speaker_names: std::collections::HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub mic_device_uid: Option<String>,
    pub browser: String,
    pub voice_processing: bool,
    pub default_engine: EngineId,
    pub fallback_to_openai: bool,
    pub language: String,
    pub openai_key_set: bool,
    /// この Mac にキーがなく、サーバーに置いたキーを使っている
    pub openai_key_from_server: bool,
    pub bot_name: String,
    pub bot_chat_message: bool,
    pub server_url: String,
    pub server_token_set: bool,
    pub keep_local_audio_days: Option<i64>,
    pub calendar_enabled: bool,
    pub shortcuts_enabled: bool,
    /// Mac にログインしたとき、myrec を自動で起動する（画面は出さず、メニューバーに常駐）
    pub launch_at_login: bool,
    /// 単語登録（社名・製品名・人名など）。音声認識のヒントと要約に使う。ログイン中はサーバーに置き、ほかの端末と同じにする
    pub vocabulary: Vec<String>,
    /// 単語登録を最後に変えた時刻（サーバーと新しい方を採る）
    pub vocabulary_updated_at: String,
    /// 会議を終えたら、自動で要約を作る（字幕をサーバー経由で Claude に送る）。既定はオフ
    pub auto_summary: bool,
    /// 会議を終えたら、字幕と参加者から AI（Claude）で会議名を付ける（17.5）。自分で付けた名前は変えない。既定はオン
    pub auto_title: bool,
    /// 起動時と 6 時間ごとに、新しい版があるか確かめる
    pub auto_update_check: bool,
    /// 会議と字幕の控えをクラウド（ボット用サーバー）に置き、他の Mac と同期する
    pub cloud_sync: bool,
    /// 音声ファイルもクラウドに置く（サーバーに R2 が要る）
    pub cloud_sync_audio: bool,
    /// クラウド同期のオン・オフを、ユーザーが決めたか（ログイン済みでまだ決めていなければ、自動でオンにする）
    pub cloud_sync_decided: bool,
    /// 音声の同期のオン・オフを、ユーザーが決めたか（決めていなければ、同期がオンなら音声もオンにする）
    pub cloud_sync_audio_decided: bool,
    /// ログイン中のユーザー（CONTRACTS.md 13章）。表示用で、秘密ではない
    pub account_user_id: String,
    pub account_email: String,
    pub account_name: String,
    /// "admin" | "member"
    pub account_role: String,
    /// 会議の見張り（17.13）：ほかのアプリがマイクを使い始めたら、記録するか尋ねる
    pub detect_enabled: bool,
    /// アプリごと（zoom・teams・browser・slack・other など）："off" | "notify" | "auto"。ないものは既定
    pub detect_modes: std::collections::HashMap<String, String>,
    /// 会議が終わったようなとき："ask"（尋ねて、20 秒で止める）| "auto"（すぐ止める）| "off"（何もしない）
    pub detect_end: String,
    /// 17.14：AI が見つけて直した聞き間違い（手当る→テアトル）。次からは字幕が出た時点で直す。この Mac だけ
    pub learned_fixes: Vec<LearnedFix>,
    /// 17.16 カレンダーの画面で隠したカレンダー（ID）。今日の予定・開始前の知らせ・会議の見張りの予定名でも使わない
    pub hidden_calendars: Vec<String>,
    /// 17.17 メインのカレンダー（同じ予定をまとめるとき優先する・新しい予定を作るところ）
    pub primary_calendar: Option<String>,
    /// 17.19 左の一覧のアカウントの並び（accountId の順）
    pub calendar_account_order: Vec<String>,
    /// カレンダーの色を変えたもの（カレンダー ID → "#rrggbb"。"myrec" は myrec の記録）。ないものは元の色。この Mac だけ
    pub calendar_colors: std::collections::HashMap<String, String>,
    /// 17.53 Mac の「カレンダー」の予定に付けた色（予定 ID → "#rrggbb"）。Mac 側には予定ごとの色がないので、この Mac だけに覚える。Google の予定は Google に置く
    pub event_colors: std::collections::HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct LearnedFix {
    pub from: String,
    pub to: String,
}
impl Default for Settings {
    fn default() -> Self {
        Settings {
            mic_device_uid: None,
            browser: "Google Chrome".into(),
            // エコー除去は既定でオフ（Mac によってはマイクが無音になるため。CONTRACTS.md 10章）
            voice_processing: false,
            default_engine: EngineId::Mac,
            fallback_to_openai: false,
            language: "ja-JP".into(),
            openai_key_set: false,
            openai_key_from_server: false,
            bot_name: "myrec 録音".into(),
            bot_chat_message: true,
            server_url: String::new(),
            server_token_set: false,
            keep_local_audio_days: Some(30),
            calendar_enabled: false,
            shortcuts_enabled: true,
            launch_at_login: false,
            vocabulary: vec![],
            vocabulary_updated_at: String::new(),
            auto_summary: false,
            auto_title: true,
            auto_update_check: true,
            cloud_sync: false,
            cloud_sync_audio: false,
            cloud_sync_decided: false,
            cloud_sync_audio_decided: false,
            account_user_id: String::new(),
            account_email: String::new(),
            account_name: String::new(),
            account_role: String::new(),
            detect_enabled: true,
            detect_modes: Default::default(),
            detect_end: "ask".into(),
            learned_fixes: vec![],
            hidden_calendars: vec![],
            primary_calendar: None,
            calendar_account_order: vec![],
            calendar_colors: Default::default(),
            event_colors: Default::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NoticeAction {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    pub id: String,
    pub kind: String,
    pub meeting_id: Option<String>,
    pub title: String,
    pub body: String,
    pub actions: Vec<NoticeAction>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CalendarEvent {
    pub id: String,
    pub title: String,
    pub start: String,
    pub end: String,
    pub url: Option<String>,
    pub calendar: Option<String>,
    /// 17.16 カレンダーの ID（表示しないカレンダーを除くため）
    #[serde(default)]
    pub calendar_id: Option<String>,
    /// 17.18 予定の共通の ID（Google の iCalUID・Mac の外部 ID）。記録との結び付けに使う
    #[serde(default)]
    pub uid: Option<String>,
    /// 予定の出席者（名前とメール）。会議を作るときに参加者として付ける
    #[serde(default)]
    pub attendees: Vec<Person>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Person {
    pub name: String,
    #[serde(default)]
    pub email: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub month: String,
    pub bot_minutes: f64,
    pub limit_minutes: Option<f64>,
}

/// クラウド同期の状態（CONTRACTS.md 7.5）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    /// off / idle / syncing / error
    pub state: String,
    pub last_synced_at: Option<String>,
    pub message: Option<String>,
    /// まだ送っていない会議の数
    pub pending: i64,
    /// サーバーに音声の置き場があるか（分からなければ None）
    pub files_available: Option<bool>,
}
