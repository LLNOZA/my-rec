//! 手元の SQLite（設計書 7.1）。WAL モード。1接続を Mutex で共有する。
use crate::model::*;
use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use std::path::Path;
use std::sync::{Arc, Mutex};

#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
}

/// 区間（送信キューを兼ねる）
#[derive(Debug, Clone, PartialEq)]
pub struct SegmentRow {
    pub id: String,
    pub meeting_id: String,
    pub run_id: String,
    pub track: TrackKind,
    pub start_ms: i64,
    pub end_ms: i64,
    pub wav_path: String,
    /// 旧版の未処理区間だけが NULL。再試行時も区間作成時の言語を使う。
    pub asr_locale: Option<String>,
    pub engine: EngineId,
    pub state: String,
    pub attempts: i64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MeetingRow {
    pub meeting: Meeting,
    pub t0_mono_ns: i64,
}

const SCHEMA: &str = r#"
PRAGMA journal_mode=WAL;
-- WAL なら NORMAL でもアプリが落ちて消えることはない（電源断で最後の書き込みだけ失いうる）。字幕 1 つごとの fsync をやめる
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS meetings(
  id TEXT PRIMARY KEY, title TEXT NOT NULL, meeting_url TEXT,
  t0_utc TEXT NOT NULL, t0_mono INTEGER NOT NULL, ended_utc TEXT,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS transcription_runs(
  id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  engine TEXT NOT NULL, started_ms INTEGER NOT NULL, stopped_ms INTEGER, status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tracks(
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES transcription_runs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, device TEXT, audio_path TEXT, status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS segments(
  id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL, track TEXT NOT NULL,
  start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, wav_path TEXT NOT NULL,
  engine TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT, next_try_at INTEGER NOT NULL DEFAULT 0, asr_locale TEXT
);
CREATE INDEX IF NOT EXISTS segments_state ON segments(state, next_try_at, start_ms);
CREATE TABLE IF NOT EXISTS utterances(
  id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  speaker TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
  text TEXT NOT NULL, engine TEXT NOT NULL, finalized_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0, hidden_reason TEXT
);
CREATE INDEX IF NOT EXISTS utterances_meeting ON utterances(meeting_id, start_ms);
CREATE TABLE IF NOT EXISTS utterance_revisions(
  utterance_id TEXT NOT NULL, revision INTEGER NOT NULL, text TEXT NOT NULL, edited_at TEXT NOT NULL,
  PRIMARY KEY(utterance_id, revision)
);
CREATE TABLE IF NOT EXISTS bot_sessions(
  meeting_id TEXT PRIMARY KEY REFERENCES meetings(id) ON DELETE CASCADE,
  bot_id TEXT, status TEXT NOT NULL, events TEXT NOT NULL DEFAULT '[]',
  recording_started_utc TEXT, recording_offset_ms INTEGER, audio_path TEXT, error TEXT
);
CREATE TABLE IF NOT EXISTS gaps(
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS utterances_fts USING fts5(id UNINDEXED, meeting_id UNINDEXED, text, tokenize='trigram');
-- 17.43 会議ごとの子の表を引く索引（一覧の数え上げと、会議を消すときの全件なめを避ける）
CREATE INDEX IF NOT EXISTS runs_meeting ON transcription_runs(meeting_id);
CREATE INDEX IF NOT EXISTS tracks_run ON tracks(run_id);
CREATE INDEX IF NOT EXISTS segments_meeting ON segments(meeting_id);
CREATE INDEX IF NOT EXISTS gaps_meeting ON gaps(meeting_id);
"#;

/// クラウド同期（CONTRACTS.md 7章）のための表と、変更を見張るトリガー。
/// sync_quiet に行がある間（他の端末の変更を取り込んでいる間）は、変更の印を付けない。
const SYNC_SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS sync_dirty(meeting_id TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sync_meta(meeting_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, meeting_json TEXT);
CREATE TABLE IF NOT EXISTS sync_kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sync_quiet(x INTEGER);
"#;

fn dirty_trigger(name: &str, table: &str, op: &str, meeting_expr: &str) -> String {
    format!(
        "CREATE TRIGGER IF NOT EXISTS sync_{name} AFTER {op} ON {table} WHEN NOT EXISTS(SELECT 1 FROM sync_quiet) \
         BEGIN INSERT INTO sync_dirty(meeting_id) SELECT {meeting_expr} WHERE {meeting_expr} IS NOT NULL \
         ON CONFLICT(meeting_id) DO UPDATE SET n = n + 1; END;"
    )
}

fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    conn.execute_batch(SYNC_SCHEMA)?;
    let has = |table: &str, col: &str| -> bool {
        conn.prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name=?")).and_then(|mut st| st.exists([col])).unwrap_or(false)
    };
    // 他の端末から来た会議（この Mac で記録していない）。復旧の対象にしない
    if !has("meetings", "remote") {
        conn.execute_batch("ALTER TABLE meetings ADD COLUMN remote INTEGER NOT NULL DEFAULT 0;")?;
    }
    // クラウドにある音声のファイル名（meetings/<会議ID>/<ファイル名>）
    if !has("tracks", "cloud_file") {
        conn.execute_batch("ALTER TABLE tracks ADD COLUMN cloud_file TEXT;")?;
    }
    if !has("segments", "asr_locale") {
        conn.execute_batch("ALTER TABLE segments ADD COLUMN asr_locale TEXT;")?;
    }
    // ほかのアプリ（ブラウザ版・CRM 連携）が足した項目を、知らなくても残すための入れ物
    if !has("meetings", "extra") {
        conn.execute_batch("ALTER TABLE meetings ADD COLUMN extra TEXT;")?;
    }
    if !has("utterances", "extra") {
        conn.execute_batch("ALTER TABLE utterances ADD COLUMN extra TEXT;")?;
    }
    if !has("sync_meta", "meeting_json") {
        conn.execute_batch("ALTER TABLE sync_meta ADD COLUMN meeting_json TEXT;")?;
    }
    if !has("bot_sessions", "cloud_file") {
        conn.execute_batch("ALTER TABLE bot_sessions ADD COLUMN cloud_file TEXT;")?;
    }
    let mut t = String::new();
    for (table, expr_new, expr_old) in [
        ("meetings", "NEW.id", "OLD.id"),
        ("utterances", "NEW.meeting_id", "OLD.meeting_id"),
        ("gaps", "NEW.meeting_id", "OLD.meeting_id"),
        ("bot_sessions", "NEW.meeting_id", "OLD.meeting_id"),
        ("transcription_runs", "NEW.meeting_id", "OLD.meeting_id"),
        ("tracks", "(SELECT meeting_id FROM transcription_runs WHERE id=NEW.run_id)", "(SELECT meeting_id FROM transcription_runs WHERE id=OLD.run_id)"),
        ("utterance_revisions", "(SELECT meeting_id FROM utterances WHERE id=NEW.utterance_id)", "(SELECT meeting_id FROM utterances WHERE id=OLD.utterance_id)"),
    ] {
        t += &dirty_trigger(&format!("{table}_ins"), table, "INSERT", expr_new);
        t += &dirty_trigger(&format!("{table}_upd"), table, "UPDATE", expr_new);
        t += &dirty_trigger(&format!("{table}_del"), table, "DELETE", expr_old);
    }
    conn.execute_batch(&t)?;
    // 1：全文検索の索引を、正規化した文字（全角・半角、カタカナ・ひらがな、大文字・小文字をそろえた形）で持つ
    let ver: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if ver < 1 {
        conn.execute_batch("BEGIN; DELETE FROM utterances_fts;")?;
        let rows: Vec<(String, String, String)> = {
            let mut st = conn.prepare("SELECT id, meeting_id, text FROM utterances")?;
            let v = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            v
        };
        {
            let mut ins = conn.prepare("INSERT INTO utterances_fts(id, meeting_id, text) VALUES(?,?,?)")?;
            for (id, mid, text) in &rows {
                ins.execute(params![id, mid, crate::search::norm(text)])?;
            }
        }
        conn.execute_batch("PRAGMA user_version = 1; COMMIT;")?;
    }
    Ok(())
}

/// 発言 1 行の全文検索の索引を、今の文字で入れ直す（正規化した形で持つ）
pub(crate) fn fts_put(c: &Connection, id: &str) -> rusqlite::Result<()> {
    c.execute("DELETE FROM utterances_fts WHERE id=?", [id])?;
    let row: Option<(String, String)> = c.query_row("SELECT meeting_id, text FROM utterances WHERE id=?", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional()?;
    if let Some((mid, text)) = row {
        c.execute("INSERT INTO utterances_fts(id, meeting_id, text) VALUES(?,?,?)", params![id, mid, crate::search::norm(&text)])?;
    }
    Ok(())
}

/// どの言葉も含む会議の ID。言葉ごとに、会議名・参加者・主催者・メモ・要約・話者名・発言のどこかにあればよい
/// （「A社 見積」なら、参加者に A社、発言に 見積 があれば出す）。文字は search::norm でそろえて比べる
fn search_ids(c: &Connection, terms: &[String]) -> rusqlite::Result<std::collections::HashSet<String>> {
    use std::collections::{HashMap, HashSet};
    // 項目名（"name" など）では一致させないため、JSON は文字の値だけを集める
    fn leaves(v: &serde_json::Value, out: &mut Vec<String>) {
        match v {
            serde_json::Value::String(s) => out.push(s.clone()),
            serde_json::Value::Array(a) => a.iter().for_each(|x| leaves(x, out)),
            serde_json::Value::Object(o) => o.values().for_each(|x| leaves(x, out)),
            _ => {}
        }
    }
    let mut st = c.prepare(
        "SELECT m.id, m.title, m.extra,
           (SELECT group_concat(DISTINCT json_extract(u.extra, '$.speakerName')) FROM utterances u WHERE u.meeting_id=m.id AND u.extra IS NOT NULL)
         FROM meetings m",
    )?;
    let hay: Vec<(String, String)> = st
        .query_map([], |r| {
            let mut parts: Vec<String> = vec![r.get(1)?];
            if let Some(extra) = r.get::<_, Option<String>>(2)?.and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok()) {
                for k in ["participants", "organizer", "notes", "summary", "summaryData", "minutes"] {
                    if let Some(v) = extra.get(k) {
                        leaves(v, &mut parts);
                    }
                }
            }
            parts.push(r.get::<_, Option<String>>(3)?.unwrap_or_default());
            Ok((r.get(0)?, crate::search::norm(&parts.join("\n"))))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    // 発言は索引で探す（索引は正規化した文字で持っている）。3 文字以上は trigram、それ未満は 1 行ずつ
    let mut said: HashMap<&str, HashSet<String>> = HashMap::new();
    for t in terms {
        let ids = if t.chars().count() >= 3 {
            let mut st = c.prepare("SELECT DISTINCT meeting_id FROM utterances_fts WHERE utterances_fts MATCH ?")?;
            let v = st.query_map([format!("\"{}\"", t.replace('"', "\"\""))], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<HashSet<_>>>()?;
            v
        } else {
            let mut st = c.prepare("SELECT DISTINCT meeting_id FROM utterances_fts WHERE instr(text, ?) > 0")?;
            let v = st.query_map([t], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<HashSet<_>>>()?;
            v
        };
        said.insert(t.as_str(), ids);
    }
    Ok(hay
        .into_iter()
        .filter(|(id, h)| terms.iter().all(|t| h.contains(t.as_str()) || said.get(t.as_str()).is_some_and(|s| s.contains(id))))
        .map(|(id, _)| id)
        .collect())
}

fn meeting_from(r: &rusqlite::Row) -> rusqlite::Result<MeetingRow> {
    Ok(MeetingRow {
        meeting: Meeting {
            id: r.get(0)?,
            title: r.get(1)?,
            meeting_url: r.get(2)?,
            started_at: r.get(3)?,
            ended_at: r.get(5)?,
            status: MeetingStatus::parse(&r.get::<_, String>(6)?),
        },
        t0_mono_ns: r.get(4)?,
    })
}

fn utterance_from(r: &rusqlite::Row) -> rusqlite::Result<Utterance> {
    Ok(Utterance {
        id: r.get(0)?,
        meeting_id: r.get(1)?,
        speaker: Speaker::parse(&r.get::<_, String>(2)?),
        start_ms: r.get(3)?,
        end_ms: r.get(4)?,
        text: r.get(5)?,
        engine: r.get(6)?,
        finalized_at: r.get(7)?,
        revision: r.get(8)?,
        hidden: r.get::<_, Option<String>>(9)?.is_some(),
    })
}

fn segment_from(r: &rusqlite::Row) -> rusqlite::Result<SegmentRow> {
    Ok(SegmentRow {
        id: r.get(0)?,
        meeting_id: r.get(1)?,
        run_id: r.get(2)?,
        track: TrackKind::parse(&r.get::<_, String>(3)?).unwrap_or(TrackKind::Mic),
        start_ms: r.get(4)?,
        end_ms: r.get(5)?,
        wav_path: r.get(6)?,
        engine: EngineId::parse(&r.get::<_, String>(7)?),
        state: r.get(8)?,
        attempts: r.get(9)?,
        last_error: r.get(10)?,
        asr_locale: r.get(11)?,
    })
}

const UTT_COLS: &str = "id, meeting_id, speaker, start_ms, end_ms, text, engine, finalized_at, revision, hidden_reason";
const SEG_COLS: &str = "id, meeting_id, run_id, track, start_ms, end_ms, wav_path, engine, state, attempts, last_error, asr_locale";

impl Db {
    pub fn open(path: &Path) -> Result<Db> {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p)?;
        }
        let conn = Connection::open(path).with_context(|| format!("open {}", path.display()))?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        migrate(&conn)?;
        Ok(Db { conn: Arc::new(Mutex::new(conn)) })
    }

    pub fn open_in_memory() -> Result<Db> {
        let conn = Connection::open_in_memory()?;
        migrate(&conn)?;
        Ok(Db { conn: Arc::new(Mutex::new(conn)) })
    }

    fn c(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 接続を直接使う（同期の取り込みなど、まとめて書くとき）
    pub fn with_conn<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        let mut c = self.c();
        f(&mut c)
    }

    // ---- 会議 ----
    pub fn create_meeting(&self, id: &str, title: &str, url: Option<&str>, t0_utc: &str, t0_mono: i64) -> Result<Meeting> {
        self.c().execute(
            "INSERT INTO meetings(id,title,meeting_url,t0_utc,t0_mono,status) VALUES(?,?,?,?,?, 'active')",
            params![id, title, url, t0_utc, t0_mono],
        )?;
        Ok(self.meeting(id)?.context("meeting vanished")?.meeting)
    }

    /// まだクラウドに送っていないキャプチャがある会議（17.8）
    pub fn meetings_with_unsent_captures(&self) -> Vec<String> {
        let c = self.c();
        let Ok(mut st) = c.prepare("SELECT id FROM meetings WHERE extra LIKE '%\"uploaded\":false%'") else { return vec![] };
        st.query_map([], |r| r.get::<_, String>(0)).map(|it| it.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    /// 他の端末から同期で来た会議か
    pub fn is_remote(&self, id: &str) -> bool {
        self.c().query_row("SELECT remote FROM meetings WHERE id=?", [id], |r| r.get::<_, i64>(0)).map(|v| v != 0).unwrap_or(false)
    }

    pub fn meeting(&self, id: &str) -> Result<Option<MeetingRow>> {
        Ok(self
            .c()
            .query_row("SELECT id,title,meeting_url,t0_utc,t0_mono,ended_utc,status FROM meetings WHERE id=?", [id], meeting_from)
            .optional()?)
    }

    pub fn meetings_with_status(&self, status: MeetingStatus) -> Result<Vec<MeetingRow>> {
        let c = self.c();
        let mut st = c.prepare("SELECT id,title,meeting_url,t0_utc,t0_mono,ended_utc,status FROM meetings WHERE status=? AND remote=0")?;
        let rows = st.query_map([status.as_str()], meeting_from)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn set_meeting_status(&self, id: &str, status: MeetingStatus, ended_utc: Option<&str>) -> Result<()> {
        self.c().execute(
            "UPDATE meetings SET status=?, ended_utc=COALESCE(?, ended_utc) WHERE id=?",
            params![status.as_str(), ended_utc, id],
        )?;
        Ok(())
    }

    pub fn rename_meeting(&self, id: &str, title: &str) -> Result<()> {
        self.c().execute("UPDATE meetings SET title=? WHERE id=?", params![title, id])?;
        Ok(())
    }

    pub fn set_meeting_url(&self, id: &str, url: &str) -> Result<()> {
        self.c().execute("UPDATE meetings SET meeting_url=? WHERE id=?", params![url, id])?;
        Ok(())
    }

    /// ほかのアプリが足した、会議の追加情報と発言ごとの話者名
    pub fn meeting_extra(&self, id: &str) -> Result<(Option<serde_json::Value>, std::collections::HashMap<String, String>)> {
        let c = self.c();
        let extra: Option<String> = c.query_row("SELECT extra FROM meetings WHERE id=?", [id], |r| r.get(0)).optional()?.flatten();
        let extra = extra.and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
        let mut names = std::collections::HashMap::new();
        let mut st = c.prepare("SELECT id, extra FROM utterances WHERE meeting_id=? AND extra IS NOT NULL")?;
        for row in st.query_map([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))? {
            let (uid, e) = row?;
            if let Some(n) = serde_json::from_str::<serde_json::Value>(&e).ok().and_then(|v| v.get("speakerName").and_then(|n| n.as_str()).map(str::to_string)) {
                names.insert(uid, n);
            }
        }
        Ok((extra, names))
    }

    /// 会議の追加情報の1項目を書く（メモ・印など）。同期で他の端末にも届く
    pub fn set_meeting_extra(&self, id: &str, key: &str, value: serde_json::Value) -> Result<()> {
        let c = self.c();
        let cur: Option<String> = c.query_row("SELECT extra FROM meetings WHERE id=?", [id], |r| r.get(0)).optional()?.context("会議が見つかりません")?;
        let mut m: serde_json::Map<String, serde_json::Value> = cur.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        if value.is_null() {
            m.remove(key);
        } else {
            m.insert(key.to_string(), value);
        }
        let s = if m.is_empty() { None } else { Some(serde_json::Value::Object(m).to_string()) };
        c.execute("UPDATE meetings SET extra=? WHERE id=?", params![s, id])?;
        Ok(())
    }

    /// 話者名を直す（17.2）。speaker が同じで、今の話者名が from（なければ名前のない発言）の発言すべてに、
    /// 新しい名前を付ける。to が空なら名前を外して「自分」「ブラウザ音声」に戻す。直した数を返す
    pub fn rename_speaker(&self, meeting_id: &str, speaker: &str, from: Option<&str>, to: &str) -> Result<usize> {
        let mut c = self.c();
        let tx = c.transaction()?;
        let rows: Vec<(String, Option<String>)> = {
            let mut st = tx.prepare("SELECT id, extra FROM utterances WHERE meeting_id=? AND speaker=?")?;
            let r = st.query_map(params![meeting_id, speaker], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            r
        };
        let to = to.trim();
        let mut n = 0;
        for (id, extra) in rows {
            let mut m: serde_json::Map<String, serde_json::Value> = extra.as_deref().and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default();
            let cur = m.get("speakerName").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string);
            if cur.as_deref() != from {
                continue;
            }
            if to.is_empty() {
                m.remove("speakerName");
            } else {
                m.insert("speakerName".into(), serde_json::Value::String(to.to_string()));
            }
            let s = if m.is_empty() { None } else { Some(serde_json::Value::Object(m).to_string()) };
            tx.execute("UPDATE utterances SET extra=? WHERE id=?", params![s, id])?;
            n += 1;
        }
        tx.commit()?;
        Ok(n)
    }

    pub fn delete_meeting(&self, id: &str) -> Result<()> {
        let c = self.c();
        c.execute("DELETE FROM utterances_fts WHERE meeting_id=?", [id])?;
        c.execute("DELETE FROM utterance_revisions WHERE utterance_id IN (SELECT id FROM utterances WHERE meeting_id=?)", [id])?;
        c.execute("DELETE FROM meetings WHERE id=?", [id])?;
        Ok(())
    }

    pub fn list_meetings(&self, query: Option<&str>) -> Result<Vec<MeetingSummary>> {
        let c = self.c();
        let base = "SELECT m.id, m.title, m.t0_utc, m.ended_utc, m.status,
            EXISTS(SELECT 1 FROM utterances u WHERE u.meeting_id=m.id),
            EXISTS(SELECT 1 FROM bot_sessions b WHERE b.meeting_id=m.id AND b.audio_path IS NOT NULL)
              OR EXISTS(SELECT 1 FROM tracks t JOIN transcription_runs r ON r.id=t.run_id WHERE r.meeting_id=m.id AND t.audio_path IS NOT NULL),
            m.extra,
            (SELECT group_concat(n, '、') FROM (SELECT DISTINCT json_extract(u.extra, '$.speakerName') AS n FROM utterances u
               WHERE u.meeting_id=m.id AND u.extra IS NOT NULL AND json_extract(u.extra, '$.speakerName') IS NOT NULL LIMIT 8))
            FROM meetings m";
        let q = query.map(str::trim).filter(|s| !s.is_empty());
        let map = |r: &rusqlite::Row| -> rusqlite::Result<MeetingSummary> {
            let started: String = r.get(2)?;
            let ended: Option<String> = r.get(3)?;
            let dur = ended.as_ref().and_then(|e| {
                let a = chrono::DateTime::parse_from_rfc3339(&started).ok()?;
                let b = chrono::DateTime::parse_from_rfc3339(e).ok()?;
                Some(((b - a).num_seconds() as f64 / 60.0).round() as i64)
            });
            let extra: Option<serde_json::Value> = r.get::<_, Option<String>>(7)?.and_then(|s| serde_json::from_str(&s).ok());
            let ex = |k: &str| extra.as_ref().and_then(|e| e.get(k)).filter(|v| !v.is_null());
            let people_list: Vec<&serde_json::Value> = ex("participants").and_then(|v| v.as_array()).map(|a| a.iter().collect()).unwrap_or_default();
            let join = |key: &str| -> Option<String> {
                let v: Vec<&str> = people_list.iter().filter_map(|p| p.get(key).and_then(|n| n.as_str())).filter(|s| !s.trim().is_empty()).collect();
                if v.is_empty() { None } else { Some(v.join("、")) }
            };
            let speakers: Option<String> = r.get(8)?;
            Ok(MeetingSummary {
                id: r.get(0)?,
                title: r.get(1)?,
                started_at: started,
                duration_min: dur,
                status: MeetingStatus::parse(&r.get::<_, String>(4)?),
                has_transcript: r.get(5)?,
                has_recording: r.get(6)?,
                has_video: ex("video").is_some(),
                has_summary: ex("summary").is_some() || ex("summaryData").is_some_and(|v| v["manual"] != true) || ex("minutes").is_some(),
                capture_count: ex("captures").and_then(|v| v.as_array().map(Vec::len)).unwrap_or(0),
                people: join("name").or(speakers),
                emails: join("email"),
                summary_text: extra.as_ref().and_then(summary_snippet),
                calendar_event: ex("calendarEvent").cloned(),
            })
        };
        let rows = match q {
            None => {
                let mut st = c.prepare(&format!("{base} ORDER BY m.t0_utc DESC"))?;
                st.query_map([], map)?.collect::<rusqlite::Result<Vec<_>>>()?
            }
            Some(q) => {
                let terms = crate::search::terms(q);
                let mut st = c.prepare(&format!("{base} ORDER BY m.t0_utc DESC"))?;
                let all = st.query_map([], map)?.collect::<rusqlite::Result<Vec<_>>>()?;
                if terms.is_empty() {
                    all
                } else {
                    let hit = search_ids(&c, &terms)?;
                    all.into_iter().filter(|m| hit.contains(&m.id)).collect()
                }
            }
        };
        Ok(rows)
    }

    // ---- 文字起こしの回 ----
    pub fn insert_run(&self, id: &str, meeting_id: &str, engine: EngineId, started_ms: i64) -> Result<()> {
        self.c().execute(
            "INSERT INTO transcription_runs(id,meeting_id,engine,started_ms,status) VALUES(?,?,?,?, 'starting')",
            params![id, meeting_id, engine.as_str(), started_ms],
        )?;
        Ok(())
    }

    pub fn set_run_state(&self, id: &str, state: RunState, stopped_ms: Option<i64>) -> Result<()> {
        self.c().execute(
            "UPDATE transcription_runs SET status=?, stopped_ms=COALESCE(?, stopped_ms) WHERE id=?",
            params![state.as_str(), stopped_ms, id],
        )?;
        Ok(())
    }

    pub fn insert_track(&self, id: &str, run_id: &str, kind: TrackKind, device: Option<&str>, audio_path: Option<&str>) -> Result<()> {
        self.c().execute(
            "INSERT INTO tracks(id,run_id,kind,device,audio_path,status) VALUES(?,?,?,?,?, 'running')",
            params![id, run_id, kind.as_str(), device, audio_path],
        )?;
        Ok(())
    }

    pub fn set_track_state(&self, run_id: &str, kind: TrackKind, state: &str, device: Option<&str>) -> Result<()> {
        self.c().execute(
            "UPDATE tracks SET status=?, device=COALESCE(?, device) WHERE run_id=? AND kind=?",
            params![state, device, run_id, kind.as_str()],
        )?;
        Ok(())
    }

    pub fn set_track_audio(&self, run_id: &str, kind: TrackKind, path: &str) -> Result<()> {
        self.c().execute("UPDATE tracks SET audio_path=? WHERE run_id=? AND kind=?", params![path, run_id, kind.as_str()])?;
        Ok(())
    }

    /// 自動削除の対象：終了が cutoff より前の会議の、手元の音声
    pub fn local_audio_before(&self, cutoff_utc: &str) -> Result<Vec<(String, TrackKind, String)>> {
        let c = self.c();
        let mut st = c.prepare(
            "SELECT t.run_id, t.kind, t.audio_path FROM tracks t JOIN transcription_runs r ON r.id=t.run_id JOIN meetings m ON m.id=r.meeting_id
             WHERE m.status='ended' AND m.ended_utc IS NOT NULL AND m.ended_utc<=? AND t.audio_path IS NOT NULL",
        )?;
        let rows = st
            .query_map([cutoff_utc], |r| Ok((r.get(0)?, TrackKind::parse(&r.get::<_, String>(1)?).unwrap_or(TrackKind::Mic), r.get(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn clear_track_audio(&self, run_id: &str, kind: TrackKind) -> Result<()> {
        self.c().execute("UPDATE tracks SET audio_path=NULL WHERE run_id=? AND kind=?", params![run_id, kind.as_str()])?;
        Ok(())
    }

    /// 途切れた区間を記録する。重なる区間があればまとめる（2系統が同時に途切れても1つ）
    pub fn add_gap(&self, meeting_id: &str, start_ms: i64, end_ms: i64) -> Result<Gap> {
        let mut c = self.c();
        let tx = c.transaction()?;
        let (mut a, mut b) = (start_ms, end_ms);
        {
            let mut st = tx.prepare("SELECT rowid, start_ms, end_ms FROM gaps WHERE meeting_id=? AND start_ms<=? AND end_ms>=?")?;
            let rows = st
                .query_map(params![meeting_id, end_ms + 2000, start_ms - 2000], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            for (id, s, e) in rows {
                a = a.min(s);
                b = b.max(e);
                tx.execute("DELETE FROM gaps WHERE rowid=?", [id])?;
            }
        }
        tx.execute("INSERT INTO gaps(meeting_id, start_ms, end_ms) VALUES(?,?,?)", params![meeting_id, a, b])?;
        tx.commit()?;
        Ok(Gap { start_ms: a, end_ms: b })
    }

    pub fn gaps(&self, meeting_id: &str) -> Result<Vec<Gap>> {
        let c = self.c();
        let mut st = c.prepare("SELECT start_ms, end_ms FROM gaps WHERE meeting_id=? ORDER BY start_ms")?;
        let rows = st.query_map([meeting_id], |r| Ok(Gap { start_ms: r.get(0)?, end_ms: r.get(1)? }))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn max_end_ms(&self, meeting_id: &str) -> Result<Option<i64>> {
        Ok(self.c().query_row(
            "SELECT MAX(e) FROM (SELECT MAX(end_ms) e FROM segments WHERE meeting_id=?1 UNION ALL SELECT MAX(end_ms) FROM utterances WHERE meeting_id=?1)",
            [meeting_id],
            |r| r.get(0),
        )?)
    }

    pub fn utterance_count(&self, meeting_id: &str) -> Result<i64> {
        Ok(self.c().query_row("SELECT COUNT(*) FROM utterances WHERE meeting_id=?", [meeting_id], |r| r.get(0))?)
    }

    pub fn tracks_of_meeting(&self, meeting_id: &str) -> Result<Vec<(String, TrackKind, Option<String>)>> {
        let c = self.c();
        let mut st = c.prepare("SELECT t.run_id, t.kind, t.audio_path FROM tracks t JOIN transcription_runs r ON r.id=t.run_id WHERE r.meeting_id=?")?;
        let rows = st
            .query_map([meeting_id], |r| Ok((r.get(0)?, TrackKind::parse(&r.get::<_, String>(1)?).unwrap_or(TrackKind::Mic), r.get(2)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn runs(&self, meeting_id: &str) -> Result<Vec<TranscriptionRun>> {
        let c = self.c();
        let mut st = c.prepare("SELECT id, engine, status, started_ms, stopped_ms FROM transcription_runs WHERE meeting_id=? ORDER BY started_ms")?;
        let mut runs = st
            .query_map([meeting_id], |r| {
                Ok(TranscriptionRun {
                    id: r.get(0)?,
                    engine: EngineId::parse(&r.get::<_, String>(1)?),
                    state: RunState::parse(&r.get::<_, String>(2)?),
                    started_ms: r.get(3)?,
                    stopped_ms: r.get(4)?,
                    tracks: vec![],
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut tst = c.prepare("SELECT kind, status, device, audio_path FROM tracks WHERE run_id=? ORDER BY kind DESC")?;
        for run in runs.iter_mut() {
            run.tracks = tst
                .query_map([&run.id], |r| {
                    // ファイルが消えていたら（自動削除など）、ないものとして返す
                    let audio_path: Option<String> = r.get::<_, Option<String>>(3)?.filter(|p| std::path::Path::new(p).exists());
                    Ok(TrackInfo { kind: TrackKind::parse(&r.get::<_, String>(0)?).unwrap_or(TrackKind::Mic), state: r.get(1)?, device: r.get(2)?, audio_path })
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
        }
        Ok(runs)
    }

    pub fn open_runs(&self, meeting_id: &str) -> Result<Vec<String>> {
        let c = self.c();
        let mut st = c.prepare("SELECT id FROM transcription_runs WHERE meeting_id=? AND status NOT IN ('stopped','failed')")?;
        let rows = st.query_map([meeting_id], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(rows)
    }

    // ---- 区間（送信キュー）----
    pub fn insert_segment(&self, s: &SegmentRow) -> Result<()> {
        self.c().execute(
            "INSERT OR IGNORE INTO segments(id,meeting_id,run_id,track,start_ms,end_ms,wav_path,engine,state,attempts,last_error,asr_locale)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            params![s.id, s.meeting_id, s.run_id, s.track.as_str(), s.start_ms, s.end_ms, s.wav_path, s.engine.as_str(), s.state, s.attempts, s.last_error, s.asr_locale],
        )?;
        Ok(())
    }

    /// 送れる区間を、古い順に取り出して sending にする
    pub fn claim_segments(&self, engine: EngineId, now_ms: i64, limit: usize) -> Result<Vec<SegmentRow>> {
        let mut c = self.c();
        let tx = c.transaction()?;
        let rows = {
            let mut st = tx.prepare(&format!(
                "SELECT {SEG_COLS} FROM segments WHERE state='queued' AND engine=? AND next_try_at<=? ORDER BY start_ms LIMIT ?"
            ))?;
            st.query_map(params![engine.as_str(), now_ms, limit as i64], segment_from)?.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for r in &rows {
            tx.execute("UPDATE segments SET state='sending' WHERE id=?", [&r.id])?;
        }
        tx.commit()?;
        Ok(rows)
    }

    pub fn segment_done(&self, id: &str) -> Result<()> {
        self.c().execute("UPDATE segments SET state='done', last_error=NULL WHERE id=?", [id])?;
        Ok(())
    }

    pub fn segment_retry(&self, id: &str, err: &str, next_try_at_ms: i64) -> Result<()> {
        self.c().execute(
            "UPDATE segments SET state='queued', attempts=attempts+1, last_error=?, next_try_at=? WHERE id=?",
            params![err, next_try_at_ms, id],
        )?;
        Ok(())
    }

    /// 致命的な失敗。区間は残し、エンジンを変えたら送り直せるよう held にする
    pub fn segment_hold(&self, id: &str, err: &str) -> Result<()> {
        self.c().execute("UPDATE segments SET state='held', attempts=attempts+1, last_error=? WHERE id=?", params![err, id])?;
        Ok(())
    }

    /// held の区間を別のエンジンで送り直す
    pub fn release_held(&self, meeting_id: Option<&str>, engine: EngineId) -> Result<usize> {
        let n = match meeting_id {
            Some(m) => self.c().execute("UPDATE segments SET state='queued', engine=?, next_try_at=0 WHERE state='held' AND meeting_id=?", params![engine.as_str(), m])?,
            None => self.c().execute("UPDATE segments SET state='queued', engine=?, next_try_at=0 WHERE state='held'", params![engine.as_str()])?,
        };
        Ok(n)
    }

    /// 落ちたときに送信中だった区間をキューに戻す
    pub fn requeue_sending(&self) -> Result<usize> {
        Ok(self.c().execute("UPDATE segments SET state='queued', next_try_at=0 WHERE state='sending'", [])?)
    }

    /// 17.32 会議の区間（文字にする前・途中のもの）の時刻
    pub fn segment_spans(&self, meeting_id: &str) -> Result<Vec<(i64, i64)>> {
        let c = self.c();
        let mut st = c.prepare("SELECT start_ms, end_ms FROM segments WHERE meeting_id=?")?;
        let v = st.query_map([meeting_id], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(v)
    }

    pub fn pending_count(&self, meeting_id: &str) -> Result<i64> {
        Ok(self.c().query_row(
            "SELECT COUNT(*) FROM segments WHERE meeting_id=? AND state IN ('queued','sending','held')",
            [meeting_id],
            |r| r.get(0),
        )?)
    }

    pub fn segment(&self, id: &str) -> Result<Option<SegmentRow>> {
        Ok(self.c().query_row(&format!("SELECT {SEG_COLS} FROM segments WHERE id=?"), [id], segment_from).optional()?)
    }

    // ---- 発言 ----
    /// ID で追加または更新（再送・復旧で同じ区間が来ても1行のまま）
    pub fn upsert_utterance(&self, u: &Utterance, hidden_reason: Option<&str>) -> Result<Utterance> {
        self.upsert_utterance_with_speaker(u, hidden_reason, None)
    }

    /// 新規発言には話者名も一緒に保存する。再送時は手直し済みの話者名や他の extra を保つ。
    pub(crate) fn upsert_utterance_with_speaker(&self, u: &Utterance, hidden_reason: Option<&str>, speaker_name: Option<&str>) -> Result<Utterance> {
        let extra = speaker_name.map(|name| serde_json::json!({"speakerName": name}).to_string());
        let mut c = self.c();
        let tx = c.transaction()?;
        tx.execute(
            "INSERT INTO utterances(id,meeting_id,speaker,start_ms,end_ms,text,engine,finalized_at,revision,hidden_reason,extra)
             VALUES(?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET text=excluded.text, engine=excluded.engine, finalized_at=excluded.finalized_at,
               start_ms=excluded.start_ms, end_ms=excluded.end_ms, hidden_reason=excluded.hidden_reason
             WHERE utterances.revision=0",
            params![u.id, u.meeting_id, u.speaker.as_str(), u.start_ms, u.end_ms, u.text, u.engine, u.finalized_at, u.revision, hidden_reason, extra],
        )?;
        fts_put(&tx, &u.id)?;
        let saved = tx.query_row(&format!("SELECT {UTT_COLS} FROM utterances WHERE id=?"), [&u.id], utterance_from)?;
        tx.commit()?;
        Ok(saved)
    }

    pub(crate) fn utterance_speaker_name(&self, id: &str) -> Result<Option<String>> {
        Ok(self.c().query_row(
            "SELECT json_extract(extra, '$.speakerName') FROM utterances WHERE id=?",
            [id], |r| r.get(0),
        ).optional()?.flatten())
    }

    pub fn utterance(&self, id: &str) -> Result<Option<Utterance>> {
        Ok(self.c().query_row(&format!("SELECT {UTT_COLS} FROM utterances WHERE id=?"), [id], utterance_from).optional()?)
    }

    /// 利用者による手直し。元の文字列は utterance_revisions に残す
    pub fn edit_utterance(&self, id: &str, text: &str, now_utc: &str) -> Result<Utterance> {
        let mut c = self.c();
        let tx = c.transaction()?;
        let (old, rev): (String, i64) = tx.query_row("SELECT text, revision FROM utterances WHERE id=?", [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        tx.execute(
            "INSERT OR IGNORE INTO utterance_revisions(utterance_id, revision, text, edited_at) VALUES(?,?,?,?)",
            params![id, rev, old, now_utc],
        )?;
        tx.execute("UPDATE utterances SET text=?, revision=revision+1 WHERE id=?", params![text, id])?;
        fts_put(&tx, id)?;
        let u = tx.query_row(&format!("SELECT {UTT_COLS} FROM utterances WHERE id=?"), [id], utterance_from)?;
        tx.commit()?;
        Ok(u)
    }

    pub fn utterances(&self, meeting_id: &str) -> Result<Vec<Utterance>> {
        let c = self.c();
        let mut st = c.prepare(&format!("SELECT {UTT_COLS} FROM utterances WHERE meeting_id=? ORDER BY start_ms, id"))?;
        let rows = st.query_map([meeting_id], utterance_from)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// 時間が重なる、指定した話者の発言（回り込み判定用）
    pub fn overlapping(&self, meeting_id: &str, speaker: Speaker, start_ms: i64, end_ms: i64, margin_ms: i64) -> Result<Vec<Utterance>> {
        let c = self.c();
        let mut st = c.prepare(&format!(
            "SELECT {UTT_COLS} FROM utterances WHERE meeting_id=? AND speaker=? AND start_ms<=? AND end_ms>=?"
        ))?;
        let rows = st
            .query_map(params![meeting_id, speaker.as_str(), end_ms + margin_ms, start_ms - margin_ms], utterance_from)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn set_hidden(&self, id: &str, reason: Option<&str>) -> Result<Option<Utterance>> {
        self.c().execute("UPDATE utterances SET hidden_reason=? WHERE id=?", params![reason, id])?;
        self.utterance(id)
    }

    /// 隠した理由が reason の発言の ID
    pub fn hidden_ids(&self, meeting_id: &str, reason: &str) -> Result<Vec<String>> {
        let c = self.c();
        let mut st = c.prepare("SELECT id FROM utterances WHERE meeting_id=? AND hidden_reason=?")?;
        let rows = st.query_map(params![meeting_id, reason], |r| r.get(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(rows)
    }

    pub fn echo_count(&self, meeting_id: &str) -> Result<i64> {
        Ok(self.c().query_row("SELECT COUNT(*) FROM utterances WHERE meeting_id=? AND hidden_reason='echo'", [meeting_id], |r| r.get(0))?)
    }

    // ---- ボット ----
    pub fn bot(&self, meeting_id: &str) -> Result<BotSession> {
        let r = self
            .c()
            .query_row(
                "SELECT status, bot_id, recording_started_utc, recording_offset_ms, audio_path, error FROM bot_sessions WHERE meeting_id=?",
                [meeting_id],
                |r| {
                    Ok(BotSession {
                        state: BotState::parse(&r.get::<_, String>(0)?),
                        bot_id: r.get(1)?,
                        recording_started_at: r.get(2)?,
                        recording_offset_ms: r.get(3)?,
                        audio_path: r.get(4)?,
                        error: r.get(5)?,
                    })
                },
            )
            .optional()?;
        Ok(r.unwrap_or_else(BotSession::none))
    }

    pub fn save_bot(&self, meeting_id: &str, b: &BotSession) -> Result<()> {
        self.c().execute(
            "INSERT INTO bot_sessions(meeting_id, bot_id, status, recording_started_utc, recording_offset_ms, audio_path, error)
             VALUES(?,?,?,?,?,?,?)
             ON CONFLICT(meeting_id) DO UPDATE SET bot_id=excluded.bot_id, status=excluded.status,
               recording_started_utc=excluded.recording_started_utc, recording_offset_ms=excluded.recording_offset_ms,
               audio_path=excluded.audio_path, error=excluded.error",
            params![meeting_id, b.bot_id, b.state.as_str(), b.recording_started_at, b.recording_offset_ms, b.audio_path, b.error],
        )?;
        Ok(())
    }

    pub fn meeting_of_bot(&self, bot_id: &str) -> Result<Option<String>> {
        Ok(self.c().query_row("SELECT meeting_id FROM bot_sessions WHERE bot_id=?", [bot_id], |r| r.get(0)).optional()?)
    }

    pub fn active_bots(&self) -> Result<Vec<(String, BotSession)>> {
        let ids: Vec<String> = {
            let c = self.c();
            let mut st = c.prepare("SELECT meeting_id FROM bot_sessions WHERE (status IN ('preparing','waiting','joined','recording','ingesting') OR (status='done' AND audio_path IS NULL))
              AND meeting_id IN (SELECT id FROM meetings WHERE remote=0)")?;
            st.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<Vec<_>>>()?
        };
        ids.into_iter().map(|m| Ok((m.clone(), self.bot(&m)?))).collect()
    }
}

/// 一覧に出す要約の頭：要約の概要 ＞ 要約の文 ＞ 議事メモ（見出し・空行を飛ばす）。160 文字まで
pub fn summary_snippet(extra: &serde_json::Value) -> Option<String> {
    let s = |v: Option<&serde_json::Value>| v.and_then(|x| x.as_str()).map(str::trim).filter(|t| !t.is_empty()).map(str::to_string);
    let body = |md: &str| -> String {
        md.lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with('#') && !l.starts_with("---"))
            .map(|l| l.trim_start_matches(|c: char| c == '-' || c == '*' || c == '・' || c == ' ').trim_start_matches("[ ] ").trim_start_matches("[x] "))
            .collect::<Vec<_>>()
            .join(" ")
    };
    let t = s(extra.pointer("/summaryData/overview"))
        .or_else(|| s(extra.get("summary")).map(|m| body(&m)))
        .or_else(|| s(extra.pointer("/minutes/text")).map(|m| body(&m)))?;
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.is_empty() {
        return None;
    }
    let chars: Vec<char> = t.chars().collect();
    Some(if chars.len() > 160 { format!("{}…", chars[..160].iter().collect::<String>()) } else { t })
}
