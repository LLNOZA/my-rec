//! クラウド同期（CONTRACTS.md 7章）
//!
//! - 会議1件を1つの文書（MeetingDoc）にして、ボット用サーバーに置く。手元の SQLite が元で、クラウドは控え。
//! - 手元の変更はトリガーが sync_dirty に印を付ける。送るときは「最後に合わせた版（baseSeq）」を付け、
//!   サーバーの版が進んでいれば衝突として返る。そのときは取り直して手元で合わせ、もう一度送る。
//! - 合わせ方：発言は id ごとに、版（revision）の大きい方を採る。手元で変えた会議は、題名などは手元を優先する。
//!   中断は和を取る。削除は墓標で伝わる。
//! - 音声ファイルは、設定で選んだときだけ送る（meetings/<会議ID>/<ファイル名>）。他の Mac では、会議を開いたときに取りに行く。
use crate::bot::BotClient;
use crate::db::Db;
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub const DOC_VERSION: i64 = 1;
/// 1回に送る大きさの目安（サーバーは 8MB まで受ける）
const PUSH_BYTES: usize = 6 * 1024 * 1024;
const PUSH_DOCS: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocMeeting {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub meeting_url: Option<String>,
    pub started_at: String,
    #[serde(default)]
    pub ended_at: Option<String>,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocTrack {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub device: Option<String>,
    pub status: String,
    #[serde(default)]
    pub file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocRun {
    pub id: String,
    pub engine: String,
    pub started_ms: i64,
    #[serde(default)]
    pub stopped_ms: Option<i64>,
    pub status: String,
    #[serde(default)]
    pub tracks: Vec<DocTrack>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocUtterance {
    /// この版のアプリが知らない項目（話者名など）。そのまま残して送り返す
    #[serde(flatten, default)]
    pub extra: serde_json::Map<String, Value>,
    pub id: String,
    pub speaker: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
    pub engine: String,
    pub finalized_at: String,
    pub revision: i64,
    #[serde(default)]
    pub hidden_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocRevision {
    pub utterance_id: String,
    pub revision: i64,
    pub text: String,
    pub edited_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocGap {
    pub start_ms: i64,
    pub end_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocBot {
    #[serde(default)]
    pub bot_id: Option<String>,
    pub status: String,
    #[serde(default)]
    pub events: Option<String>,
    #[serde(default)]
    pub recording_started_utc: Option<String>,
    #[serde(default)]
    pub recording_offset_ms: Option<i64>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub file: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDoc {
    /// この版のアプリが知らない項目（主催者・参加者・要約・CRM の ID・動画など）。そのまま残して送り返す
    #[serde(flatten, default)]
    pub extra: serde_json::Map<String, Value>,
    pub v: i64,
    pub meeting: DocMeeting,
    #[serde(default)]
    pub runs: Vec<DocRun>,
    #[serde(default)]
    pub utterances: Vec<DocUtterance>,
    #[serde(default)]
    pub revisions: Vec<DocRevision>,
    #[serde(default)]
    pub gaps: Vec<DocGap>,
    #[serde(default)]
    pub bot: Option<DocBot>,
}

// ---------------------------------------------------------------- 文書を作る・取り込む

fn file_name(p: &str) -> Option<String> {
    Path::new(p).file_name().map(|s| s.to_string_lossy().into_owned())
}

pub fn build_doc(c: &Connection, meeting_id: &str) -> Result<Option<MeetingDoc>> {
    let Some(meeting) = c
        .query_row("SELECT id,title,meeting_url,t0_utc,ended_utc,status FROM meetings WHERE id=?", [meeting_id], |r| {
            Ok(DocMeeting { id: r.get(0)?, title: r.get(1)?, meeting_url: r.get(2)?, started_at: r.get(3)?, ended_at: r.get(4)?, status: r.get(5)? })
        })
        .optional()?
    else {
        return Ok(None);
    };
    let mut runs: Vec<DocRun> = c
        .prepare("SELECT id,engine,started_ms,stopped_ms,status FROM transcription_runs WHERE meeting_id=? ORDER BY started_ms")?
        .query_map([meeting_id], |r| Ok(DocRun { id: r.get(0)?, engine: r.get(1)?, started_ms: r.get(2)?, stopped_ms: r.get(3)?, status: r.get(4)?, tracks: vec![] }))?
        .collect::<rusqlite::Result<_>>()?;
    for run in &mut runs {
        run.tracks = c
            .prepare("SELECT id,kind,device,status,cloud_file FROM tracks WHERE run_id=? ORDER BY kind")?
            .query_map([&run.id], |r| Ok(DocTrack { id: r.get(0)?, kind: r.get(1)?, device: r.get(2)?, status: r.get(3)?, file: r.get(4)? }))?
            .collect::<rusqlite::Result<_>>()?;
    }
    let utterances = c
        .prepare("SELECT id,speaker,start_ms,end_ms,text,engine,finalized_at,revision,hidden_reason,extra FROM utterances WHERE meeting_id=? ORDER BY start_ms, id")?
        .query_map([meeting_id], |r| {
            Ok(DocUtterance {
                extra: parse_extra(r.get::<_, Option<String>>(9)?),
                id: r.get(0)?,
                speaker: r.get(1)?,
                start_ms: r.get(2)?,
                end_ms: r.get(3)?,
                text: r.get(4)?,
                engine: r.get(5)?,
                finalized_at: r.get(6)?,
                revision: r.get(7)?,
                hidden_reason: r.get(8)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    let revisions = c
        .prepare(
            "SELECT v.utterance_id, v.revision, v.text, v.edited_at FROM utterance_revisions v JOIN utterances u ON u.id=v.utterance_id
             WHERE u.meeting_id=? ORDER BY v.utterance_id, v.revision",
        )?
        .query_map([meeting_id], |r| Ok(DocRevision { utterance_id: r.get(0)?, revision: r.get(1)?, text: r.get(2)?, edited_at: r.get(3)? }))?
        .collect::<rusqlite::Result<_>>()?;
    let gaps = c
        .prepare("SELECT start_ms, end_ms FROM gaps WHERE meeting_id=? ORDER BY start_ms")?
        .query_map([meeting_id], |r| Ok(DocGap { start_ms: r.get(0)?, end_ms: r.get(1)? }))?
        .collect::<rusqlite::Result<_>>()?;
    let bot = c
        .query_row(
            "SELECT bot_id,status,events,recording_started_utc,recording_offset_ms,error,cloud_file FROM bot_sessions WHERE meeting_id=?",
            [meeting_id],
            |r| {
                Ok(DocBot {
                    bot_id: r.get(0)?,
                    status: r.get(1)?,
                    events: r.get(2)?,
                    recording_started_utc: r.get(3)?,
                    recording_offset_ms: r.get(4)?,
                    error: r.get(5)?,
                    file: r.get(6)?,
                })
            },
        )
        .optional()?;
    let extra: Option<String> = c.query_row("SELECT extra FROM meetings WHERE id=?", [meeting_id], |r| r.get(0))?;
    Ok(Some(MeetingDoc { extra: parse_extra(extra), v: DOC_VERSION, meeting, runs, utterances, revisions, gaps, bot }))
}

fn parse_extra(s: Option<String>) -> serde_json::Map<String, Value> {
    s.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn extra_json(m: &serde_json::Map<String, Value>) -> Option<String> {
    (!m.is_empty()).then(|| Value::Object(m.clone()).to_string())
}

fn local_meeting(c: &Connection, id: &str) -> Result<Option<DocMeeting>> {
    Ok(c.query_row("SELECT id,title,meeting_url,t0_utc,ended_utc,status FROM meetings WHERE id=?", [id], |r| {
        Ok(DocMeeting { id: r.get(0)?, title: r.get(1)?, meeting_url: r.get(2)?, started_at: r.get(3)?, ended_at: r.get(4)?, status: r.get(5)? })
    })
    .optional()?)
}

/// 会議の題名などが、最後に合わせたときから手元で変わったか
fn meeting_changed_locally(c: &Connection, id: &str) -> Result<bool> {
    let last: Option<String> = c.query_row("SELECT meeting_json FROM sync_meta WHERE meeting_id=?", [id], |r| r.get(0)).optional()?.flatten();
    let cur = local_meeting(c, id)?.map(|m| serde_json::to_string(&m).unwrap_or_default());
    Ok(match (last, cur) {
        (Some(l), Some(c)) => l != c,
        (None, Some(_)) => true,
        _ => false,
    })
}

fn save_meta(c: &Connection, id: &str, seq: i64) -> Result<()> {
    let mj = local_meeting(c, id)?;
    save_meta_with(c, id, seq, mj.as_ref())
}

/// 送った（または取り込んだ）ときの会議の題名などを覚えておく
fn save_meta_with(c: &Connection, id: &str, seq: i64, m: Option<&DocMeeting>) -> Result<()> {
    let mj = m.map(|m| serde_json::to_string(m).unwrap_or_default());
    c.execute(
        "INSERT INTO sync_meta(meeting_id,seq,meeting_json) VALUES(?,?,?) ON CONFLICT(meeting_id) DO UPDATE SET seq=excluded.seq, meeting_json=excluded.meeting_json",
        params![id, seq, mj],
    )?;
    Ok(())
}

/// 他の端末の変更を取り込む間だけ、変更の印を付けないようにする
fn quietly<T>(c: &mut Connection, f: impl FnOnce(&rusqlite::Transaction) -> Result<T>) -> Result<T> {
    let tx = c.transaction()?;
    tx.execute("INSERT INTO sync_quiet(x) VALUES(1)", [])?;
    let r = f(&tx)?;
    tx.execute("DELETE FROM sync_quiet", [])?;
    tx.commit()?;
    Ok(r)
}

/// ログインするユーザーが変わったとき：前のユーザーのクラウドの会議を手元から消し、同期を最初からやり直す。
/// クラウドに送っていない手元だけの会議は残す。戻り値は消した会議の ID
pub fn reset_for_account_switch(db: &crate::db::Db, meetings_dir: &std::path::Path) -> Result<Vec<String>> {
    let ids = db.with_conn(|c| {
        quietly(c, |tx| {
            let ids: Vec<String> = tx.prepare("SELECT meeting_id FROM sync_meta")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
            for id in &ids {
                delete_meeting_rows(tx, id)?;
            }
            tx.execute("DELETE FROM sync_meta", [])?;
            tx.execute("DELETE FROM sync_kv", [])?;
            tx.execute("DELETE FROM sync_dirty", [])?;
            Ok(ids)
        })
    })?;
    for id in &ids {
        let _ = std::fs::remove_dir_all(meetings_dir.join(id));
    }
    Ok(ids)
}

/// 前に同期したことがあるか（ユーザーの記録がない古い版でログインしていたかを見分ける）
pub fn has_synced(db: &crate::db::Db) -> bool {
    db.with_conn(|c| Ok(c.query_row("SELECT 1 FROM sync_meta LIMIT 1", [], |_| Ok(())).optional()?.is_some())).unwrap_or(false)
}

fn delete_meeting_rows(tx: &Connection, id: &str) -> Result<()> {
    tx.execute("DELETE FROM utterances_fts WHERE meeting_id=?", [id])?;
    tx.execute("DELETE FROM utterance_revisions WHERE utterance_id IN (SELECT id FROM utterances WHERE meeting_id=?)", [id])?;
    tx.execute("DELETE FROM meetings WHERE id=?", [id])?;
    Ok(())
}

/// 文書を手元に取り込む。prefer_local は「手元にも送っていない変更がある」とき。
/// 発言は版の大きい方、同じ版なら prefer_local のとき手元を残す。中断・回・系統は足すだけ。
pub fn apply_doc(tx: &Connection, d: &MeetingDoc, prefer_local: bool) -> Result<()> {
    let m = &d.meeting;
    // 題名などは、手元で変えていなければ相手のものを採る
    let keep_local_meeting = prefer_local && meeting_changed_locally(tx, &m.id)?;
    let exists: bool = tx.query_row("SELECT 1 FROM meetings WHERE id=?", [&m.id], |_| Ok(())).optional()?.is_some();
    if !exists {
        tx.execute(
            "INSERT INTO meetings(id,title,meeting_url,t0_utc,t0_mono,ended_utc,status,remote) VALUES(?,?,?,?,0,?,?,1)",
            params![m.id, m.title, m.meeting_url, m.started_at, m.ended_at, m.status],
        )?;
    } else if !keep_local_meeting {
        tx.execute("UPDATE meetings SET title=?, meeting_url=?, ended_utc=?, status=? WHERE id=?", params![m.title, m.meeting_url, m.ended_at, m.status, m.id])?;
    }
    tx.execute("UPDATE meetings SET extra=? WHERE id=?", params![extra_json(&d.extra), m.id])?;
    for r in &d.runs {
        let n = tx.execute(
            "INSERT OR IGNORE INTO transcription_runs(id,meeting_id,engine,started_ms,stopped_ms,status) VALUES(?,?,?,?,?,?)",
            params![r.id, m.id, r.engine, r.started_ms, r.stopped_ms, r.status],
        )?;
        if n == 0 && !prefer_local {
            tx.execute("UPDATE transcription_runs SET stopped_ms=?, status=? WHERE id=? AND meeting_id=?", params![r.stopped_ms, r.status, r.id, m.id])?;
        }
        for t in &r.tracks {
            tx.execute(
                "INSERT OR IGNORE INTO tracks(id,run_id,kind,device,audio_path,status,cloud_file) VALUES(?,?,?,?,NULL,?,?)",
                params![t.id, r.id, t.kind, t.device, t.status, t.file],
            )?;
            if t.file.is_some() {
                tx.execute("UPDATE tracks SET cloud_file=? WHERE id=?", params![t.file, t.id])?;
            }
        }
    }
    for u in &d.utterances {
        let local: Option<(i64, String, Option<String>, Option<String>)> = tx
            .query_row("SELECT revision, text, hidden_reason, extra FROM utterances WHERE id=?", [&u.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .optional()?;
        // 話者名（extra）だけを直した発言は版が上がらないので、中身の違いでも取り込む
        let write = match &local {
            None => true,
            Some((rev, text, hidden, extra)) => {
                u.revision > *rev || (u.revision == *rev && !prefer_local && (text != &u.text || hidden != &u.hidden_reason || parse_extra(extra.clone()) != u.extra))
            }
        };
        if !write {
            continue;
        }
        tx.execute(
            "INSERT INTO utterances(id,meeting_id,speaker,start_ms,end_ms,text,engine,finalized_at,revision,hidden_reason,extra) VALUES(?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(id) DO UPDATE SET text=excluded.text, revision=excluded.revision, hidden_reason=excluded.hidden_reason,
               start_ms=excluded.start_ms, end_ms=excluded.end_ms, engine=excluded.engine, finalized_at=excluded.finalized_at, extra=excluded.extra",
            params![u.id, m.id, u.speaker, u.start_ms, u.end_ms, u.text, u.engine, u.finalized_at, u.revision, u.hidden_reason, extra_json(&u.extra)],
        )?;
        crate::db::fts_put(&tx, &u.id)?;
    }
    for v in &d.revisions {
        tx.execute(
            "INSERT OR IGNORE INTO utterance_revisions(utterance_id, revision, text, edited_at) VALUES(?,?,?,?)",
            params![v.utterance_id, v.revision, v.text, v.edited_at],
        )?;
    }
    for g in &d.gaps {
        let has: bool = tx
            .query_row("SELECT 1 FROM gaps WHERE meeting_id=? AND start_ms=? AND end_ms=?", params![m.id, g.start_ms, g.end_ms], |_| Ok(()))
            .optional()?
            .is_some();
        if !has {
            tx.execute("INSERT INTO gaps(meeting_id,start_ms,end_ms) VALUES(?,?,?)", params![m.id, g.start_ms, g.end_ms])?;
        }
    }
    if let Some(b) = &d.bot {
        let local: bool = tx.query_row("SELECT 1 FROM bot_sessions WHERE meeting_id=?", [&m.id], |_| Ok(())).optional()?.is_some();
        if !local {
            tx.execute(
                "INSERT INTO bot_sessions(meeting_id,bot_id,status,events,recording_started_utc,recording_offset_ms,audio_path,error,cloud_file)
                 VALUES(?,?,?,?,?,?,NULL,?,?)",
                params![m.id, b.bot_id, b.status, b.events.clone().unwrap_or_else(|| "[]".into()), b.recording_started_utc, b.recording_offset_ms, b.error, b.file],
            )?;
        } else {
            if !prefer_local {
                tx.execute(
                    "UPDATE bot_sessions SET bot_id=?, status=?, recording_started_utc=?, recording_offset_ms=?, error=? WHERE meeting_id=?",
                    params![b.bot_id, b.status, b.recording_started_utc, b.recording_offset_ms, b.error, m.id],
                )?;
            }
            if b.file.is_some() {
                tx.execute("UPDATE bot_sessions SET cloud_file=? WHERE meeting_id=?", params![b.file, m.id])?;
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- サーバーとのやり取り

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PulledDoc {
    id: String,
    seq: i64,
    deleted: bool,
    #[serde(default)]
    data: Option<Value>,
}

#[derive(Debug, Deserialize)]
struct PullResp {
    docs: Vec<PulledDoc>,
    last: i64,
    more: bool,
}

#[derive(Debug, Deserialize)]
struct PushResult {
    id: String,
    ok: bool,
    seq: i64,
    /// "conflict" または "forbidden"（ほかのユーザーの会議と同じ ID）
    #[serde(default)]
    reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PushResp {
    results: Vec<PushResult>,
}

#[derive(Debug, Deserialize)]
pub struct SyncStats {
    pub files: bool,
    #[serde(default)]
    pub meetings: i64,
}

pub fn file_key(meeting_id: &str, name: &str) -> String {
    format!("meetings/{meeting_id}/{name}")
}

/// 1回の同期の結果
#[derive(Debug, Default, Clone)]
pub struct SyncReport {
    pub pulled: usize,
    pub pushed: usize,
    pub uploaded: usize,
    /// 他の端末で変わった（新しく来た）会議
    pub changed: Vec<String>,
    /// 他の端末で消された会議（手元からも消した）
    pub deleted: Vec<String>,
    pub files_available: bool,
    /// 送れなかった会議の理由（大きすぎるなど）
    pub problems: Vec<String>,
}

pub struct Syncer<'a> {
    pub db: &'a Db,
    pub client: &'a BotClient,
    pub audio: bool,
    /// いま記録中の会議（消さない・音声を送らない）
    pub active: Option<String>,
    /// 今回は送らない会議（記録中で、少し前に送ったもの）
    pub skip: HashSet<String>,
    pub meetings_dir: PathBuf,
}

impl Syncer<'_> {
    async fn get_json<T: for<'de> Deserialize<'de>>(&self, path: &str) -> Result<T> {
        let r = self.client.http().get(format!("{}{path}", self.client.base)).bearer_auth(&self.client.token).send().await.context("サーバーにつながりません")?;
        Ok(BotClient::check(r).await?.json().await?)
    }

    pub async fn stats(&self) -> Result<SyncStats> {
        self.get_json("/v1/sync/stats").await
    }

    fn kv(&self, key: &str) -> Result<Option<String>> {
        self.db.with_conn(|c| Ok(c.query_row("SELECT value FROM sync_kv WHERE key=?", [key], |r| r.get(0)).optional()?))
    }
    fn set_kv(&self, key: &str, v: &str) -> Result<()> {
        self.db.with_conn(|c| {
            c.execute("INSERT INTO sync_kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key, v])?;
            Ok(())
        })
    }

    /// 取り込み → 音声を送る → 送る。衝突があれば取り直して、3回まで繰り返す
    pub async fn run(&self) -> Result<SyncReport> {
        let mut rep = SyncReport { files_available: self.stats().await?.files, ..Default::default() };
        if self.kv("initialized")?.is_none() {
            // 初めて同期する：手元の会議をすべて送る
            self.db.with_conn(|c| {
                c.execute("INSERT OR IGNORE INTO sync_dirty(meeting_id) SELECT id FROM meetings", [])?;
                Ok(())
            })?;
            self.set_kv("initialized", &crate::clock::utc_now())?;
        }
        for _ in 0..3 {
            self.pull_all(&mut rep).await?;
            if self.audio && rep.files_available {
                self.upload_files(&mut rep).await;
            }
            if self.push_dirty(&mut rep).await? == 0 {
                break;
            }
        }
        Ok(rep)
    }

    async fn pull_all(&self, rep: &mut SyncReport) -> Result<()> {
        loop {
            let since: i64 = self.kv("since")?.and_then(|s| s.parse().ok()).unwrap_or(0);
            let resp: PullResp = self.get_json(&format!("/v1/sync/pull?since={since}&limit=50")).await?;
            for d in &resp.docs {
                self.apply_pulled(d, rep)?;
            }
            self.set_kv("since", &resp.last.to_string())?;
            if !resp.more || resp.docs.is_empty() {
                return Ok(());
            }
        }
    }

    fn apply_pulled(&self, d: &PulledDoc, rep: &mut SyncReport) -> Result<()> {
        let active = self.active.as_deref() == Some(d.id.as_str());
        self.db.with_conn(|c| {
            let local_seq: i64 = c.query_row("SELECT seq FROM sync_meta WHERE meeting_id=?", [&d.id], |r| r.get(0)).optional()?.unwrap_or(0);
            if local_seq >= d.seq {
                return Ok(()); // 自分が送ったもの
            }
            let set_meta = |c: &Connection| save_meta(c, &d.id, d.seq);
            if d.deleted {
                if active {
                    // 記録中の会議は消さない。手元の内容でクラウドに戻す
                    set_meta(c)?;
                    c.execute("INSERT INTO sync_dirty(meeting_id) VALUES(?) ON CONFLICT(meeting_id) DO UPDATE SET n=n+1", [&d.id])?;
                    return Ok(());
                }
                let existed = quietly(c, |tx| {
                    let existed = tx.query_row("SELECT 1 FROM meetings WHERE id=?", [&d.id], |_| Ok(())).optional()?.is_some();
                    delete_meeting_rows(tx, &d.id)?;
                    tx.execute("DELETE FROM sync_dirty WHERE meeting_id=?", [&d.id])?;
                    set_meta(tx)?;
                    Ok(existed)
                })?;
                if existed {
                    let _ = std::fs::remove_dir_all(self.meetings_dir.join(&d.id));
                    rep.deleted.push(d.id.clone());
                }
                rep.pulled += 1;
                return Ok(());
            }
            let Some(data) = &d.data else { return Ok(()) };
            let doc: MeetingDoc = match serde_json::from_value(data.clone()) {
                Ok(doc) => doc,
                Err(e) => {
                    rep.problems.push(format!("会議 {} を読めませんでした（新しい版のアプリで作られた可能性があります）: {e}", d.id));
                    return Ok(());
                }
            };
            let dirty = c.query_row("SELECT 1 FROM sync_dirty WHERE meeting_id=?", [&d.id], |_| Ok(())).optional()?.is_some();
            // 記録中の会議は、ほかの端末で終わりにされても記録中のまま。手元の内容でクラウドに戻す
            // （手元がもう終わっていれば戻さない。自分で終えた直後に復活させないため）
            let keep = active && doc.meeting.status != "active" && local_meeting(c, &d.id)?.is_some_and(|m| m.status == "active");
            quietly(c, |tx| {
                // 記録中の回も停止済みにされて届くので、手元の状態を残す（一時停止などの操作が消えないように）
                let open: Vec<(String, String)> = if keep {
                    tx.prepare("SELECT id, status FROM transcription_runs WHERE meeting_id=? AND status NOT IN ('stopped','failed')")?
                        .query_map([&d.id], |r| Ok((r.get(0)?, r.get(1)?)))?
                        .collect::<rusqlite::Result<_>>()?
                } else {
                    vec![]
                };
                apply_doc(tx, &doc, dirty)?;
                if keep {
                    tx.execute("UPDATE meetings SET status='active', ended_utc=NULL WHERE id=?", [&d.id])?;
                    for (run_id, status) in &open {
                        tx.execute("UPDATE transcription_runs SET status=?, stopped_ms=NULL WHERE id=?", params![status, run_id])?;
                    }
                    tx.execute("INSERT INTO sync_dirty(meeting_id) VALUES(?) ON CONFLICT(meeting_id) DO UPDATE SET n=n+1", [&d.id])?;
                }
                set_meta(tx)?;
                Ok(())
            })?;
            rep.pulled += 1;
            rep.changed.push(d.id.clone());
            Ok(())
        })
    }

    async fn push_dirty(&self, rep: &mut SyncReport) -> Result<usize> {
        let rows: Vec<(String, i64)> = self.db.with_conn(|c| {
            Ok(c.prepare("SELECT meeting_id, n FROM sync_dirty ORDER BY meeting_id")?.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<_>>()?)
        })?;
        let mut batch: Vec<(String, i64, Value)> = vec![];
        let mut size = 0usize;
        let mut conflicts = 0;
        for (id, n) in rows {
            if self.skip.contains(&id) {
                continue;
            }
            let item = self.db.with_conn(|c| {
                let base: i64 = c.query_row("SELECT seq FROM sync_meta WHERE meeting_id=?", [&id], |r| r.get(0)).optional()?.unwrap_or(0);
                match build_doc(c, &id)? {
                    Some(doc) => Ok(Some(json!({"id": id, "baseSeq": base, "deleted": false, "data": doc}))),
                    None if base > 0 => Ok(Some(json!({"id": id, "baseSeq": base, "deleted": true}))),
                    None => {
                        // クラウドに無いまま消えた会議：送る必要はない
                        c.execute("DELETE FROM sync_dirty WHERE meeting_id=? AND n=?", params![id, n])?;
                        Ok(None)
                    }
                }
            })?;
            let Some(v) = item else { continue };
            let len = v.to_string().len();
            if !batch.is_empty() && (size + len > PUSH_BYTES || batch.len() >= PUSH_DOCS) {
                conflicts += self.send(std::mem::take(&mut batch), rep).await?;
                size = 0;
            }
            size += len;
            batch.push((id, n, v));
        }
        if !batch.is_empty() {
            conflicts += self.send(batch, rep).await?;
        }
        Ok(conflicts)
    }

    async fn post_push(&self, docs: &[Value]) -> Result<PushResp, (u16, String)> {
        let r = self
            .client
            .http()
            .post(format!("{}/v1/sync/push", self.client.base))
            .bearer_auth(&self.client.token)
            .json(&json!({"docs": docs}))
            .send()
            .await
            .map_err(|e| (0, format!("サーバーにつながりません: {e}")))?;
        let st = r.status().as_u16();
        if st == 413 && docs.len() > 1 {
            return Err((413, String::new()));
        }
        let r = BotClient::check(r).await.map_err(|e| (st, e.to_string()))?;
        r.json().await.map_err(|e| (st, e.to_string()))
    }

    /// 送って、受け付けられたものの印を外す。戻り値は衝突の数
    async fn send(&self, batch: Vec<(String, i64, Value)>, rep: &mut SyncReport) -> Result<usize> {
        let docs: Vec<Value> = batch.iter().map(|(_, _, v)| v.clone()).collect();
        let resp = match self.post_push(&docs).await {
            Ok(r) => r,
            Err((413, _)) => {
                // どれかが大きすぎる：1件ずつ送り直す
                let mut c = 0;
                for item in batch {
                    c += Box::pin(self.send(vec![item], rep)).await?;
                }
                return Ok(c);
            }
            Err((st, msg)) if st == 413 => {
                // 1件だけで大きすぎる：この会議は送らない
                let (id, n, _) = &batch[0];
                self.db.with_conn(|c| {
                    c.execute("DELETE FROM sync_dirty WHERE meeting_id=? AND n=?", params![id, n])?;
                    Ok(())
                })?;
                rep.problems.push(format!("会議 {id} は大きすぎてクラウドに置けません（{msg}）"));
                return Ok(0);
            }
            Err((_, msg)) => bail!(msg),
        };
        let mut conflicts = 0;
        for res in resp.results {
            let Some((_, n, v)) = batch.iter().find(|(id, _, _)| *id == res.id) else { continue };
            if res.ok {
                let sent: Option<DocMeeting> = serde_json::from_value(v["data"]["meeting"].clone()).ok();
                self.db.with_conn(|c| {
                    save_meta_with(c, &res.id, res.seq, sent.as_ref())?;
                    c.execute("DELETE FROM sync_dirty WHERE meeting_id=? AND n=?", params![res.id, n])?;
                    Ok(())
                })?;
                rep.pushed += 1;
            } else if res.reason.as_deref() == Some("forbidden") {
                // ほかのユーザーの会議：送らない（ユーザーを切り替える前の会議など）
                self.db.with_conn(|c| {
                    c.execute("DELETE FROM sync_dirty WHERE meeting_id=? AND n=?", params![res.id, n])?;
                    Ok(())
                })?;
                rep.problems.push(format!("会議 {} はほかのユーザーのものなので、クラウドに送りませんでした", res.id));
            } else {
                conflicts += 1;
            }
        }
        Ok(conflicts)
    }

    /// 終わった会議の音声をクラウドに送る
    async fn upload_files(&self, rep: &mut SyncReport) {
        let active = self.active.clone().unwrap_or_default();
        let rows: Vec<(String, String, String)> = self
            .db
            .with_conn(|c| {
                let mut v: Vec<(String, String, String)> = c
                    .prepare(
                        "SELECT 'track:' || t.id, r.meeting_id, t.audio_path FROM tracks t JOIN transcription_runs r ON r.id=t.run_id
                         WHERE t.audio_path IS NOT NULL AND t.cloud_file IS NULL AND r.meeting_id != ?",
                    )?
                    .query_map([&active], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                    .collect::<rusqlite::Result<_>>()?;
                v.extend(
                    c.prepare("SELECT 'bot:' || meeting_id, meeting_id, audio_path FROM bot_sessions WHERE audio_path IS NOT NULL AND cloud_file IS NULL")?
                        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                        .collect::<rusqlite::Result<Vec<_>>>()?,
                );
                Ok(v)
            })
            .unwrap_or_default();
        for (what, meeting_id, path) in rows {
            let Some(name) = file_name(&path) else { continue };
            let Ok(bytes) = tokio::fs::read(&path).await else { continue };
            let key = file_key(&meeting_id, &name);
            let r = self
                .client
                .http()
                .put(format!("{}/v1/files/{key}", self.client.base))
                .bearer_auth(&self.client.token)
                .header("Content-Type", "application/octet-stream")
                .timeout(std::time::Duration::from_secs(600))
                .body(bytes)
                .send()
                .await;
            match r {
                Ok(r) if r.status().is_success() => {
                    let _ = self.db.with_conn(|c| {
                        if let Some(id) = what.strip_prefix("track:") {
                            c.execute("UPDATE tracks SET cloud_file=? WHERE id=?", params![name, id])?;
                        } else {
                            c.execute("UPDATE bot_sessions SET cloud_file=? WHERE meeting_id=?", params![name, meeting_id])?;
                        }
                        Ok(())
                    });
                    rep.uploaded += 1;
                }
                Ok(r) => rep.problems.push(format!("音声 {name} を送れませんでした（{}）", r.status())),
                Err(e) => rep.problems.push(format!("音声 {name} を送れませんでした（{e}）")),
            }
        }
    }
}

/// 手元に無く、クラウドにある音声を取ってくる。取れたファイルの数を返す
pub async fn download_missing_audio(db: &Db, client: &BotClient, meeting_id: &str, dir: &Path) -> Result<usize> {
    let rows: Vec<(String, String)> = db.with_conn(|c| {
        let mut v: Vec<(String, String)> = c
            .prepare(
                "SELECT 'track:' || t.id, t.cloud_file FROM tracks t JOIN transcription_runs r ON r.id=t.run_id
                 WHERE r.meeting_id=? AND t.audio_path IS NULL AND t.cloud_file IS NOT NULL",
            )?
            .query_map([meeting_id], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        v.extend(
            c.prepare("SELECT 'bot:', cloud_file FROM bot_sessions WHERE meeting_id=? AND audio_path IS NULL AND cloud_file IS NOT NULL")?
                .query_map([meeting_id], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?,
        );
        Ok(v)
    })?;
    let mut n = 0;
    for (what, name) in rows {
        let key = file_key(meeting_id, &name);
        let r = client.http().get(format!("{}/v1/files/{key}", client.base)).bearer_auth(&client.token).timeout(std::time::Duration::from_secs(600)).send().await?;
        let r = BotClient::check(r).await?;
        let bytes = r.bytes().await?;
        tokio::fs::create_dir_all(dir).await?;
        let dest = dir.join(&name);
        let tmp = dir.join(format!("{name}.part"));
        tokio::fs::write(&tmp, &bytes).await?;
        tokio::fs::rename(&tmp, &dest).await?;
        let p = dest.to_string_lossy().into_owned();
        db.with_conn(|c| {
            quietly(c, |tx| {
                if let Some(id) = what.strip_prefix("track:") {
                    tx.execute("UPDATE tracks SET audio_path=? WHERE id=?", params![p, id])?;
                } else {
                    tx.execute("UPDATE bot_sessions SET audio_path=? WHERE meeting_id=?", params![p, meeting_id])?;
                }
                Ok(())
            })
        })?;
        n += 1;
    }
    Ok(n)
}

/// 送っていない会議の数
pub fn pending_count(db: &Db) -> i64 {
    db.with_conn(|c| Ok(c.query_row("SELECT COUNT(*) FROM sync_dirty", [], |r| r.get(0))?)).unwrap_or(0)
}
