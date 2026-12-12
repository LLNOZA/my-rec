//! 会議の見張り（CONTRACTS.md 17.13）。補助プロセスが知らせる「マイク・音を使っているアプリ」から、
//! 会議の始まり（記録を勧める）と終わり（止めるか尋ねる）を決める。時刻を受け取る純粋な状態機械なので、表で試せる。
//!
//! 段（Tier）ごとの決まり：
//! - 会議アプリ（Zoom・Teams・Webex・FaceTime など）：マイク入力が 3 秒続いたら
//! - チャット（Slack・Discord・LINE など）：マイク入力と音の出力が両方 3 秒続いたら（通知音や音声メモで出さない）
//! - ブラウザ：マイク入力が 2 秒続いたら会議のタブ（Meet・Zoom・Teams・Webex の URL）を探す。あれば知らせる。
//!   タブを調べられないブラウザ（Firefox・Brave など、または許可がない）は、入力と出力が 15 秒続いたら知らせる
//! - そのほかのアプリ：既定では知らせない（設定でオンにすると、入力と出力が 20 秒続いたら）
//! - 除外（myrec、音声入力アプリ、ボイスメモ、Siri、画面収録アプリ、Apple のデーモンなど）：知らせない
//!
//! 終わり：記録に結び付けたアプリが、ネイティブならマイク入力を 30 秒、ブラウザなら入力も出力も 20 秒止めたら
//! （ブラウザはミュート中に入力を止めるので、出力も見る）。
use serde::Serialize;
use std::collections::HashMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    Meeting,
    Chat,
    Browser,
    Other,
    Ignore,
}

/// アプリの分類。key は設定（アプリごとの 知らせない／知らせる／自動で記録）の鍵
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppClass {
    pub key: String,
    pub label: String,
    pub tier: Tier,
    /// "meeting" | "huddle" | "call"（知らせる文の言い方）
    pub kind: &'static str,
    /// 相手の音を取り込むプロセスの接頭辞（空ならアプリの bundle ID とその補助）
    pub capture: Vec<String>,
    /// ブラウザのとき、設定で使う名前（"Google Chrome" など）
    pub browser: Option<&'static str>,
}

struct Entry {
    prefixes: &'static [&'static str],
    key: &'static str,
    label: &'static str,
    tier: Tier,
    kind: &'static str,
    capture: &'static [&'static str],
    browser: Option<&'static str>,
}

const fn e(prefixes: &'static [&'static str], key: &'static str, label: &'static str, tier: Tier, kind: &'static str, capture: &'static [&'static str]) -> Entry {
    Entry { prefixes, key, label, tier, kind, capture, browser: None }
}
const fn b(prefixes: &'static [&'static str], label: &'static str, capture: &'static [&'static str]) -> Entry {
    Entry { prefixes, key: "browser", label, tier: Tier::Browser, kind: "meeting", capture, browser: Some(label) }
}

/// 17.28 相手の音を取り込むプロセスの接頭辞。録音のときは、選んだブラウザに加えて、
/// 会議アプリ（Zoom・Teams・Webex・FaceTime など）はいつも、チャットのアプリ（Slack・LINE など）は通話中だけ取り込む
pub fn meeting_app_capture_prefixes() -> Vec<String> {
    capture_prefixes_of(Tier::Meeting)
}
pub fn call_app_capture_prefixes() -> Vec<String> {
    capture_prefixes_of(Tier::Chat)
}
fn capture_prefixes_of(tier: Tier) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for e in CATALOG.iter().filter(|e| e.tier == tier) {
        let src = if e.capture.is_empty() { e.prefixes } else { e.capture };
        for p in src {
            if !out.iter().any(|x| x == p) {
                out.push((*p).to_string());
            }
        }
    }
    out
}

/// 17.30 同じアプリにウィンドウがいくつもあるとき、会議の画面らしさ（大きいほど会議の画面）。
/// Zoom はホーム（Zoom Workplace）と会議（Zoom ミーティング）、Teams は本体（チャット | … | Microsoft Teams）と会議の窓が別にある
pub fn meeting_window_score(app_key: &str, title: &str) -> i32 {
    let t = title.trim();
    let folded = t.to_lowercase();
    let has = |ws: &[&str]| ws.iter().any(|w| folded.contains(&w.to_lowercase()));
    let starts = |ws: &[&str]| ws.iter().any(|w| folded.starts_with(&w.to_lowercase()));
    // 本体・ホームの画面（会議ではない）
    let home = match app_key {
        "zoom" => t.is_empty() || t == "Zoom" || has(&["Workplace", "ホーム", "Home", "設定", "Settings", "チャット", "Team Chat", "Mail", "メール", "カレンダー", "Calendar"]),
        "teams" => {
            t.is_empty()
                || t == "Microsoft Teams"
                || starts(&["Chat", "チャット", "Activity", "アクティビティ", "Calendar", "カレンダー", "Teams", "チーム", "Files", "ファイル", "Apps", "アプリ", "Calls", "通話 |", "OneDrive", "Settings", "設定", "Copilot", "Communities", "コミュニティ"])
        }
        "webex" => t.is_empty() || t == "Webex" || has(&["ホーム", "Home", "メッセージ", "Messaging"]),
        _ => t.is_empty(),
    };
    if home {
        return -10;
    }
    if has(&["Meeting", "ミーティング", "会議", "Webinar", "ウェビナー", "Call", "通話", "Huddle", "ハドル", "FaceTime"]) {
        return 10;
    }
    // Teams の会議の窓は、会議の名前 | Microsoft Teams（本体の画面の名前で始まらない）
    if app_key == "teams" && t.ends_with("Microsoft Teams") {
        return 5;
    }
    0
}

/// 先に当たったものを使う（bundle ID が接頭辞と同じか、接頭辞 + "." で始まる）
const CATALOG: &[Entry] = &[
    e(&["us.zoom"], "zoom", "Zoom", Tier::Meeting, "meeting", &["us.zoom"]),
    e(&["com.microsoft.teams", "com.microsoft.teams2"], "teams", "Microsoft Teams", Tier::Meeting, "meeting", &["com.microsoft.teams"]),
    e(&["Cisco-Systems.Spark", "com.cisco.webexmeetingsapp", "com.webex"], "webex", "Webex", Tier::Meeting, "meeting", &["Cisco-Systems", "com.cisco", "com.webex"]),
    e(&["com.apple.FaceTime"], "facetime", "FaceTime", Tier::Meeting, "call", &["com.apple.avconferenced"]),
    e(&["com.amazon.Amazon-Chime"], "chime", "Amazon Chime", Tier::Meeting, "meeting", &["com.amazon.Amazon-Chime"]),
    e(&["com.logmein.GoToMeeting", "com.logmein.goto", "com.goto"], "goto", "GoTo Meeting", Tier::Meeting, "meeting", &["com.logmein", "com.goto"]),
    e(&["com.ringcentral"], "ringcentral", "RingCentral", Tier::Meeting, "meeting", &["com.ringcentral"]),
    e(&["com.tencent.meeting", "com.tencent.tencentmeeting", "com.tencent.voov"], "voov", "VooV Meeting", Tier::Meeting, "meeting", &["com.tencent"]),
    e(&["com.skype"], "skype", "Skype", Tier::Meeting, "call", &["com.skype"]),
    e(&["com.tinyspeck.slackmacgap"], "slack", "Slack", Tier::Chat, "huddle", &["com.tinyspeck.slackmacgap"]),
    e(&["com.hnc.Discord"], "discord", "Discord", Tier::Chat, "call", &["com.hnc.Discord"]),
    e(&["jp.naver.line.mac"], "line", "LINE", Tier::Chat, "call", &["jp.naver.line"]),
    e(&["net.whatsapp.WhatsApp", "desktop.WhatsApp"], "whatsapp", "WhatsApp", Tier::Chat, "call", &["net.whatsapp", "desktop.WhatsApp"]),
    e(&["ru.keepcoder.Telegram", "org.telegram"], "telegram", "Telegram", Tier::Chat, "call", &["ru.keepcoder.Telegram", "org.telegram"]),
    b(&["com.google.Chrome"], "Google Chrome", &["com.google.Chrome"]),
    b(&["com.microsoft.edgemac"], "Microsoft Edge", &["com.microsoft.edgemac"]),
    b(&["company.thebrowser.Browser"], "Arc", &["company.thebrowser.Browser"]),
    b(&["com.brave.Browser"], "Brave", &["com.brave.Browser"]),
    b(&["org.mozilla.firefox"], "Firefox", &["org.mozilla.firefox"]),
    b(&["com.apple.Safari"], "Safari", &["com.apple.WebKit.GPU"]),
    b(&["com.vivaldi.Vivaldi"], "Vivaldi", &["com.vivaldi.Vivaldi"]),
    // 除外：自分、音声入力、画面収録、ほかの議事録アプリ、AI アシスタント、ノイズ除去
    e(
        &[
            "jp.myrec",
            "com.electron.wispr-flow",
            "com.superduper.superwhisper",
            "com.goodsnooze.MacWhisper",
            "com.prakashjoshipax.VoiceInk",
            "com.aquavoice",
            "com.obsproject.obs-studio",
            "com.loom.desktop",
            "pl.maketheweb.cleanshotx",
            "com.timpler.screenstudio",
            "so.cap.desktop",
            "com.techsmith",
            "com.openai.chat",
            "com.anthropic.claudefordesktop",
            "com.raycast.macos",
            "ai.krisp",
            "com.krisp",
            "notion.id",
            "com.granola.app",
            "com.otter",
            "com.rogueamoeba",
        ],
        "ignore",
        "",
        Tier::Ignore,
        "meeting",
        &[],
    ),
];

fn has_prefix(bundle: &str, p: &str) -> bool {
    bundle == p || (bundle.len() > p.len() && bundle.starts_with(p) && bundle.as_bytes()[p.len()] == b'.')
        || (p.ends_with('.') && bundle.starts_with(p))
}

/// bundle ID からアプリを分ける。表にない Apple のもの（ボイスメモ・Siri・音声入力・QuickTime など）は除外、
/// それ以外は「そのほか」
pub fn classify(bundle: &str, name: &str) -> AppClass {
    for en in CATALOG {
        if en.prefixes.iter().any(|p| has_prefix(bundle, p)) {
            return AppClass {
                key: en.key.into(),
                label: if en.label.is_empty() { name.to_string() } else { en.label.to_string() },
                tier: en.tier,
                kind: en.kind,
                capture: en.capture.iter().map(|s| s.to_string()).collect(),
                browser: en.browser,
            };
        }
    }
    let tier = if bundle.starts_with("com.apple.") || bundle.is_empty() { Tier::Ignore } else { Tier::Other };
    AppClass { key: if tier == Tier::Ignore { "ignore".into() } else { "other".into() }, label: name.to_string(), tier, kind: "meeting", capture: vec![bundle.to_string()], browser: None }
}

/// 設定の既定：会議アプリ・チャット・ブラウザは「知らせる」、そのほかは「知らせない」
pub fn default_mode(key: &str) -> &'static str {
    match key {
        "other" | "ignore" => "off",
        _ => "notify",
    }
}

/// 補助プロセスが見たアプリ 1 つ
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seen {
    pub bundle: String,
    pub name: String,
    pub input: bool,
    pub output: bool,
    pub procs: Vec<String>,
}

/// ブラウザのタブを調べた結果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UrlCheck {
    Found(String),
    NotFound,
    /// このブラウザでは調べられない（対応していない・許可がない）
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompt {
    pub bundle: String,
    pub key: String,
    pub app: String,
    pub kind: &'static str,
    pub url: Option<String>,
    pub capture: Vec<String>,
    pub browser: Option<&'static str>,
    /// アプリごとの設定が「自動で記録」
    pub auto: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// このブラウザで会議のタブを探してほしい（結果は url_checked で返す）
    CheckUrl { bundle: String, browser: &'static str },
    Prompt(Prompt),
    /// 記録に結び付けたアプリの会議が終わったようだ
    Ended { bundle: String, app: String },
    /// 出している知らせ（始まり・終わり）を下げる（アプリがマイクを使い終えた・また使い始めた）
    Close { bundle: String },
}

pub struct Ctx<'a> {
    pub recording: bool,
    pub modes: &'a HashMap<String, String>,
}

#[derive(Default, Debug)]
struct Track {
    since_in: Option<u64>,
    since_io: Option<u64>,
    last_in: Option<u64>,
    last_out: Option<u64>,
    prompted: bool,
    check_at: Option<u64>,
    url: Option<UrlCheck>,
}

pub const START_MEETING_MS: u64 = 3_000;
pub const START_CHAT_MS: u64 = 3_000;
pub const BROWSER_CHECK_MS: u64 = 2_000;
pub const BROWSER_RECHECK_MS: u64 = 15_000;
pub const BROWSER_FALLBACK_MS: u64 = 15_000;
pub const START_OTHER_MS: u64 = 20_000;
/// 同じアプリに続けて知らせない間隔
pub const COOLDOWN_MS: u64 = 10 * 60_000;
/// マイク（ブラウザで会議のタブがあれば音の出力も）がこれだけ止まったら、ひと続きの会議は終わったとみなす
pub const SESSION_GAP_MS: u64 = 60_000;
pub const END_NATIVE_MS: u64 = 30_000;
pub const END_BROWSER_MS: u64 = 20_000;

#[derive(Default)]
pub struct Detector {
    tracks: HashMap<String, Track>,
    last_prompt: HashMap<String, u64>,
    /// 今出している始まりの知らせ（bundle）
    showing: Option<String>,
    /// 記録に結び付けたアプリと、終わりを知らせたか
    attached: Option<(String, bool)>,
}

impl Detector {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn attach(&mut self, bundle: &str) {
        self.attached = Some((bundle.to_string(), false));
        self.showing = None;
    }

    pub fn attached(&self) -> Option<&str> {
        self.attached.as_ref().map(|(b, _)| b.as_str())
    }

    /// 知らせを閉じた（「今回はしない」・時間切れ・記録した）。この会議のあいだは、もう出さない
    pub fn closed(&mut self, bundle: &str) {
        if self.showing.as_deref() == Some(bundle) {
            self.showing = None;
        }
        self.tracks.entry(bundle.to_string()).or_default().prompted = true;
    }

    pub fn url_checked(&mut self, bundle: &str, r: UrlCheck) {
        if let Some(t) = self.tracks.get_mut(bundle) {
            t.url = Some(r);
        }
    }

    pub fn observe(&mut self, now: u64, apps: &[Seen], ctx: &Ctx) -> Vec<Action> {
        let mut out = vec![];
        // 1. 見えた印を記録する
        for a in apps {
            let t = self.tracks.entry(a.bundle.clone()).or_default();
            if a.input {
                t.last_in = Some(now);
                t.since_in.get_or_insert(now);
            } else {
                t.since_in = None;
            }
            if a.output {
                t.last_out = Some(now);
            }
            if a.input && a.output {
                t.since_io.get_or_insert(now);
            } else {
                t.since_io = None;
            }
        }
        let names: HashMap<&str, &Seen> = apps.iter().map(|a| (a.bundle.as_str(), a)).collect();
        for (bundle, t) in self.tracks.iter_mut() {
            if !names.contains_key(bundle.as_str()) {
                t.since_in = None;
                t.since_io = None;
            }
        }
        // 2. 終わったひと続きを片付ける（もう一度始まったら、また知らせてよい）
        let attached = self.attached.as_ref().map(|(b, _)| b.clone());
        let mut gone = vec![];
        for (bundle, t) in self.tracks.iter() {
            let browser_with_meeting = matches!(t.url, Some(UrlCheck::Found(_)));
            let recent = |x: Option<u64>| x.is_some_and(|x| now.saturating_sub(x) <= SESSION_GAP_MS);
            let alive = recent(t.last_in) || (browser_with_meeting && recent(t.last_out));
            if !alive && attached.as_deref() != Some(bundle.as_str()) {
                gone.push(bundle.clone());
            }
        }
        for g in gone {
            self.tracks.remove(&g);
            if self.showing.as_deref() == Some(g.as_str()) {
                self.showing = None;
                out.push(Action::Close { bundle: g });
            }
        }
        // 出している知らせのアプリがマイクを止めた（参加前の画面を閉じた等）なら下げる
        if let Some(s) = self.showing.clone() {
            let still = self.tracks.get(&s).is_some_and(|t| t.since_in.is_some() || matches!(t.url, Some(UrlCheck::Found(_))));
            if !still {
                self.showing = None;
                out.push(Action::Close { bundle: s });
            }
        }

        // 3. 記録中：結び付けたアプリの終わりを見る
        if !ctx.recording {
            self.attached = None;
        } else {
            if self.attached.is_none() {
                // 自分で始めた記録：いまマイクを使っている会議らしいアプリに結び付ける
                if let Some(a) = apps.iter().filter(|a| a.input).find(|a| matches!(classify(&a.bundle, &a.name).tier, Tier::Meeting | Tier::Chat | Tier::Browser)) {
                    self.attached = Some((a.bundle.clone(), false));
                }
            }
            if let Some((bundle, told)) = self.attached.clone() {
                let t = self.tracks.entry(bundle.clone()).or_default();
                let cls = classify(&bundle, names.get(bundle.as_str()).map(|a| a.name.as_str()).unwrap_or(""));
                let idle = |x: Option<u64>, ms: u64| x.map_or(true, |x| now.saturating_sub(x) >= ms);
                let ended = if cls.tier == Tier::Browser {
                    idle(t.last_in, END_BROWSER_MS) && idle(t.last_out, END_BROWSER_MS)
                } else {
                    idle(t.last_in, END_NATIVE_MS)
                };
                // 結び付けたときにまだ何も見ていない（last_in なし）なら、終わりとはしない
                let ever = t.last_in.is_some() || t.last_out.is_some();
                if ended && ever && !told {
                    self.attached = Some((bundle.clone(), true));
                    out.push(Action::Ended { bundle: bundle.clone(), app: cls.label });
                } else if !ended && told {
                    self.attached = Some((bundle.clone(), false));
                    out.push(Action::Close { bundle });
                }
            }
            return out;
        }

        // 4. 記録していない：始まりを見る
        if self.showing.is_some() {
            return out;
        }
        let mut candidates: Vec<&Seen> = apps.iter().filter(|a| a.input).collect();
        candidates.sort_by(|a, b| a.bundle.cmp(&b.bundle));
        for a in candidates {
            let cls = classify(&a.bundle, &a.name);
            let mode = ctx.modes.get(&cls.key).map(String::as_str).unwrap_or(default_mode(&cls.key));
            if cls.tier == Tier::Ignore || mode == "off" {
                continue;
            }
            if self.last_prompt.get(&a.bundle).is_some_and(|&t| now.saturating_sub(t) < COOLDOWN_MS) {
                continue;
            }
            let t = self.tracks.entry(a.bundle.clone()).or_default();
            if t.prompted {
                continue;
            }
            let held = |s: Option<u64>, ms: u64| s.is_some_and(|s| now.saturating_sub(s) >= ms);
            let mut url = None;
            let go = match cls.tier {
                Tier::Meeting => held(t.since_in, START_MEETING_MS),
                Tier::Chat => held(t.since_io, START_CHAT_MS),
                Tier::Other => held(t.since_io, START_OTHER_MS),
                Tier::Browser => match &t.url {
                    Some(UrlCheck::Found(u)) => {
                        url = Some(u.clone());
                        true
                    }
                    Some(UrlCheck::Unavailable) => held(t.since_io, BROWSER_FALLBACK_MS),
                    _ => {
                        let due = match t.check_at {
                            None => held(t.since_in, BROWSER_CHECK_MS),
                            Some(c) => now.saturating_sub(c) >= BROWSER_RECHECK_MS,
                        };
                        if due {
                            t.check_at = Some(now);
                            out.push(Action::CheckUrl { bundle: a.bundle.clone(), browser: cls.browser.unwrap_or("Google Chrome") });
                        }
                        false
                    }
                },
                Tier::Ignore => false,
            };
            if !go {
                continue;
            }
            t.prompted = true;
            self.last_prompt.insert(a.bundle.clone(), now);
            self.showing = Some(a.bundle.clone());
            let mut capture = cls.capture.clone();
            if cls.tier == Tier::Other {
                for p in &a.procs {
                    if !capture.contains(p) {
                        capture.push(p.clone());
                    }
                }
            }
            out.push(Action::Prompt(Prompt { bundle: a.bundle.clone(), key: cls.key.clone(), app: cls.label.clone(), kind: cls.kind, url, capture, browser: cls.browser, auto: mode == "auto" }));
            break;
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seen(b: &str, input: bool, output: bool) -> Seen {
        Seen { bundle: b.into(), name: b.into(), input, output, procs: vec![] }
    }
    fn run(d: &mut Detector, from: u64, to: u64, step: u64, apps: &[Seen], recording: bool) -> Vec<Action> {
        let modes = HashMap::new();
        let mut all = vec![];
        let mut t = from;
        while t <= to {
            all.extend(d.observe(t, apps, &Ctx { recording, modes: &modes }));
            t += step;
        }
        all
    }
    fn prompts(a: &[Action]) -> Vec<&Prompt> {
        a.iter().filter_map(|x| if let Action::Prompt(p) = x { Some(p) } else { None }).collect()
    }

    #[test]
    fn classify_helpers_and_apple() {
        assert_eq!(classify("us.zoom.xos", "zoom.us").key, "zoom");
        assert_eq!(classify("com.microsoft.teams2", "Teams").key, "teams");
        // 17.30 会議の画面を、ホーム・本体の画面より先に
        assert!(meeting_window_score("zoom", "Zoom ミーティング") > meeting_window_score("zoom", "Zoom Workplace"));
        assert!(meeting_window_score("zoom", "Zoom Meeting") > 0);
        assert!(meeting_window_score("zoom", "Zoom Webinar") > 0);
        assert!(meeting_window_score("zoom", "Zoom") < 0);
        assert!(meeting_window_score("teams", "週次定例 | Microsoft Teams") > meeting_window_score("teams", "チャット | 山田 太郎 | Microsoft Teams"));
        assert!(meeting_window_score("teams", "Chat | Microsoft Teams") < 0);
        assert!(meeting_window_score("teams", "chat | Microsoft Teams") < 0);
        assert!(meeting_window_score("zoom", "zoom workplace") < 0);
        assert!(meeting_window_score("teams", "Calendar | Microsoft Teams") < 0);
        assert!(meeting_window_score("teams", "Meeting with Taro | Microsoft Teams") > 0);
        let all = meeting_app_capture_prefixes();
        for p in ["us.zoom", "com.microsoft.teams", "com.apple.avconferenced", "Cisco-Systems"] {
            assert!(all.iter().any(|x| x == p), "{p}");
        }
        assert!(!all.iter().any(|x| x == "com.tinyspeck.slackmacgap"));
        assert!(call_app_capture_prefixes().iter().any(|x| x == "com.tinyspeck.slackmacgap"));
        assert!(!all.iter().any(|x| x == "com.google.Chrome"));
        assert_eq!(classify("com.google.Chrome", "Chrome").tier, Tier::Browser);
        assert_eq!(classify("com.google.Chrome", "Chrome").browser, Some("Google Chrome"));
        assert_eq!(classify("com.apple.Safari", "Safari").capture, vec!["com.apple.WebKit.GPU".to_string()]);
        assert_eq!(classify("com.apple.VoiceMemos", "ボイスメモ").tier, Tier::Ignore);
        assert_eq!(classify("com.apple.FaceTime", "FaceTime").tier, Tier::Meeting);
        assert_eq!(classify("jp.myrec.desktop", "myrec").tier, Tier::Ignore);
        assert_eq!(classify("com.example.app", "Example").tier, Tier::Other);
        // 接頭辞は区切りで当てる（us.zoomer は Zoom ではない）
        assert_eq!(classify("us.zoomer", "x").tier, Tier::Other);
    }

    #[test]
    fn zoom_prompts_after_3s_once() {
        let mut d = Detector::new();
        let z = [seen("us.zoom.xos", true, true)];
        assert!(prompts(&run(&mut d, 0, 2_000, 1_000, &z, false)).is_empty());
        let a = run(&mut d, 3_000, 3_000, 1_000, &z, false);
        let p = prompts(&a);
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].app, "Zoom");
        assert!(!p[0].auto);
        d.closed("us.zoom.xos");
        // 同じ会議のあいだは二度と出さない
        assert!(prompts(&run(&mut d, 4_000, 120_000, 1_000, &z, false)).is_empty());
    }

    #[test]
    fn slack_needs_output_too() {
        let mut d = Detector::new();
        assert!(prompts(&run(&mut d, 0, 10_000, 1_000, &[seen("com.tinyspeck.slackmacgap", true, false)], false)).is_empty());
        let a = run(&mut d, 11_000, 14_000, 1_000, &[seen("com.tinyspeck.slackmacgap", true, true)], false);
        assert_eq!(prompts(&a)[0].kind, "huddle");
    }

    #[test]
    fn ignored_and_other_are_silent_by_default() {
        let mut d = Detector::new();
        let apps = [seen("com.apple.VoiceMemos", true, true), seen("com.example.app", true, true), seen("jp.myrec.helper", true, true)];
        assert!(run(&mut d, 0, 60_000, 1_000, &apps, false).is_empty());
        // そのほかをオンにすると 20 秒で
        let mut modes = HashMap::new();
        modes.insert("other".to_string(), "notify".to_string());
        let mut d = Detector::new();
        let mut got = vec![];
        for t in (0..=25_000).step_by(1_000) {
            got.extend(d.observe(t, &apps, &Ctx { recording: false, modes: &modes }));
        }
        let p = prompts(&got);
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].bundle, "com.example.app");
    }

    #[test]
    fn browser_checks_url_then_prompts() {
        let mut d = Detector::new();
        let c = [seen("com.google.Chrome", true, true)];
        let a = run(&mut d, 0, 2_000, 1_000, &c, false);
        assert!(a.iter().any(|x| matches!(x, Action::CheckUrl { browser: "Google Chrome", .. })));
        assert!(prompts(&a).is_empty());
        d.url_checked("com.google.Chrome", UrlCheck::Found("https://meet.google.com/abc-defg-hij".into()));
        let a = run(&mut d, 3_000, 3_000, 1_000, &c, false);
        assert_eq!(prompts(&a)[0].url.as_deref(), Some("https://meet.google.com/abc-defg-hij"));
    }

    #[test]
    fn browser_without_meeting_tab_stays_quiet_and_rechecks() {
        let mut d = Detector::new();
        let c = [seen("com.google.Chrome", true, true)];
        run(&mut d, 0, 2_000, 1_000, &c, false);
        d.url_checked("com.google.Chrome", UrlCheck::NotFound);
        let a = run(&mut d, 3_000, 40_000, 1_000, &c, false);
        assert!(prompts(&a).is_empty());
        // 15 秒ごとに探し直す
        assert_eq!(a.iter().filter(|x| matches!(x, Action::CheckUrl { .. })).count(), 2);
    }

    #[test]
    fn browser_unavailable_falls_back_to_io() {
        let mut d = Detector::new();
        let f = [seen("org.mozilla.firefox", true, true)];
        run(&mut d, 0, 2_000, 1_000, &f, false);
        d.url_checked("org.mozilla.firefox", UrlCheck::Unavailable);
        assert!(prompts(&run(&mut d, 3_000, 14_000, 1_000, &f, false)).is_empty());
        assert_eq!(prompts(&run(&mut d, 15_000, 15_000, 1_000, &f, false)).len(), 1);
    }

    #[test]
    fn muted_browser_meeting_does_not_reprompt() {
        // Meet でミュートするとマイク入力が止まるが、音の出力は続く：同じ会議として扱い、もう一度は出さない
        let mut d = Detector::new();
        let b = "com.google.Chrome";
        run(&mut d, 0, 2_000, 1_000, &[seen(b, true, true)], false);
        d.url_checked(b, UrlCheck::Found("https://meet.google.com/abc-defg-hij".into()));
        assert_eq!(prompts(&run(&mut d, 3_000, 3_000, 1_000, &[seen(b, true, true)], false)).len(), 1);
        d.closed(b);
        run(&mut d, 4_000, 300_000, 1_000, &[seen(b, false, true)], false);
        assert!(prompts(&run(&mut d, 301_000, 320_000, 1_000, &[seen(b, true, true)], false)).is_empty());
    }

    #[test]
    fn cooldown_between_sessions() {
        let mut d = Detector::new();
        let z = [seen("us.zoom.xos", true, true)];
        assert_eq!(prompts(&run(&mut d, 0, 5_000, 1_000, &z, false)).len(), 1);
        d.closed("us.zoom.xos");
        // マイクを離して 2 分後にまた：10 分経っていないので出さない
        run(&mut d, 6_000, 126_000, 1_000, &[], false);
        assert!(prompts(&run(&mut d, 127_000, 140_000, 1_000, &z, false)).is_empty());
        run(&mut d, 141_000, 300_000, 1_000, &[], false);
        assert_eq!(prompts(&run(&mut d, 700_000, 705_000, 1_000, &z, false)).len(), 1);
    }

    #[test]
    fn prompt_closes_when_app_releases_mic() {
        let mut d = Detector::new();
        run(&mut d, 0, 3_000, 1_000, &[seen("us.zoom.xos", true, true)], false);
        let a = run(&mut d, 4_000, 4_000, 1_000, &[seen("us.zoom.xos", false, true)], false);
        assert!(a.contains(&Action::Close { bundle: "us.zoom.xos".into() }));
    }

    #[test]
    fn auto_mode_flag() {
        let mut modes = HashMap::new();
        modes.insert("zoom".to_string(), "auto".to_string());
        let mut d = Detector::new();
        let mut got = vec![];
        for t in (0..=3_000).step_by(1_000) {
            got.extend(d.observe(t, &[seen("us.zoom.xos", true, false)], &Ctx { recording: false, modes: &modes }));
        }
        assert!(prompts(&got)[0].auto);
    }

    #[test]
    fn no_prompts_while_recording_and_end_detection_native() {
        let mut d = Detector::new();
        let z = [seen("us.zoom.xos", true, true)];
        assert!(prompts(&run(&mut d, 0, 10_000, 1_000, &z, true)).is_empty());
        // 自分で始めた記録でも、マイクを使っている Zoom に結び付く
        assert_eq!(d.attached(), Some("us.zoom.xos"));
        // マイクが 29 秒止まっても、まだ終わりではない
        let a = run(&mut d, 11_000, 39_000, 1_000, &[seen("us.zoom.xos", false, true)], true);
        assert!(!a.iter().any(|x| matches!(x, Action::Ended { .. })));
        let a = run(&mut d, 40_000, 45_000, 1_000, &[], true);
        assert_eq!(a.iter().filter(|x| matches!(x, Action::Ended { .. })).count(), 1);
        // また使い始めたら、終わりの知らせを下げる
        let a = run(&mut d, 46_000, 46_000, 1_000, &z, true);
        assert!(a.contains(&Action::Close { bundle: "us.zoom.xos".into() }));
    }

    #[test]
    fn end_detection_browser_waits_for_output_too() {
        let mut d = Detector::new();
        let b = "com.google.Chrome";
        d.attach(b);
        run(&mut d, 0, 5_000, 1_000, &[seen(b, true, true)], true);
        // ミュート：入力なし・出力あり → 終わりではない
        let a = run(&mut d, 6_000, 120_000, 1_000, &[seen(b, false, true)], true);
        assert!(!a.iter().any(|x| matches!(x, Action::Ended { .. })));
        let a = run(&mut d, 121_000, 145_000, 1_000, &[], true);
        assert_eq!(a.iter().filter(|x| matches!(x, Action::Ended { .. })).count(), 1);
    }

    #[test]
    fn stopping_recording_detaches() {
        let mut d = Detector::new();
        d.attach("us.zoom.xos");
        run(&mut d, 0, 1_000, 1_000, &[], false);
        assert_eq!(d.attached(), None);
    }
}
