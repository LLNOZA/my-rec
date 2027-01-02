//! 会議の前に書く議題・前提条件（CONTRACTS.md 17.15）と資料（17.37）。
//! 17.37 から、ログインしていればサーバーに置き（Mac・ブラウザ版・iPhone で同じ）、予定の鍵は
//! 「共通 ID|その回の開始（UTC の分）」→「共通 ID」→「id:予定の ID」の順に探す（prep_keys）。
//! data_dir/preps.json は、ログインしていないとき・前に書いた分を読むための控え。
//! その予定から会議を始めたら、会議の追加情報 prep（agenda・premises・files）に写す（そこから AI が読む）。
use super::*;
use anyhow::ensure;

const FILE: &str = "preps.json";
/// 予定の開始から、これだけ過ぎた下書きは消す
const KEEP_DAYS: i64 = 45;

fn clean_prep(v: &Value) -> Value {
    let s = |k: &str| v[k].as_str().map(|x| x.chars().take(8000).collect::<String>()).unwrap_or_default();
    json!({"agenda": s("agenda"), "premises": s("premises")})
}

impl Core {
    fn preps_path(&self) -> PathBuf {
        self.data_dir.join(FILE)
    }

    fn read_preps(&self) -> serde_json::Map<String, Value> {
        std::fs::read(self.preps_path()).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()).and_then(|v| v.as_object().cloned()).unwrap_or_default()
    }

    fn write_preps(&self, m: &serde_json::Map<String, Value>) -> Result<()> {
        std::fs::create_dir_all(&self.data_dir)?;
        let tmp = self.data_dir.join(format!("{FILE}.part"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(&Value::Object(m.clone()))?)?;
        std::fs::rename(&tmp, self.preps_path())?;
        Ok(())
    }

    /// 予定の議題・前提（この Mac の控え。なければ空）
    pub fn local_event_prep(&self, event_id: &str) -> Value {
        let m = self.read_preps();
        // 0.1.29 から、Mac の繰り返しの予定の ID は「基の ID@その回の開始時刻」。前に基の ID で書いた議題・前提も読む
        let base = event_id.rsplit_once('@').map(|(b, _)| b).filter(|b| !b.is_empty() && !event_id.starts_with("g:"));
        m.get(event_id).or_else(|| base.and_then(|b| m.get(b))).cloned().map(|v| clean_prep(&v)).unwrap_or_else(|| json!({"agenda": "", "premises": ""}))
    }

    /// 予定の議題・前提をこの Mac の控えに書く。start は古い下書きを消すために覚える
    pub fn set_local_event_prep(&self, event_id: &str, prep: &Value, start: Option<&str>) -> Result<()> {
        let _g = self.prep_lock.lock().unwrap();
        let mut m = self.read_preps();
        let now = chrono::Utc::now();
        m.retain(|_, v| {
            v["start"].as_str().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).is_none_or(|t| (now - t.with_timezone(&chrono::Utc)).num_days() <= KEEP_DAYS)
        });
        let mut p = clean_prep(prep);
        if p["agenda"].as_str().unwrap_or("").trim().is_empty() && p["premises"].as_str().unwrap_or("").trim().is_empty() {
            m.remove(event_id);
        } else {
            p["start"] = json!(start.map(str::to_string).or_else(|| m.get(event_id).and_then(|v| v["start"].as_str().map(str::to_string))));
            p["updatedAt"] = json!(clock::utc_now());
            m.insert(event_id.to_string(), p);
        }
        self.write_preps(&m)
    }

    /// 17.18 予定から始めた記録に、その予定を結び付ける
    pub(crate) fn link_event(&self, meeting_id: &str, ev: &CalendarEvent) {
        if let Err(e) = self.put_extra(meeting_id, "calendarEvent", crate::core::event_link(ev)) {
            crate::alog!("event link: {e:#}");
        }
    }

    fn local_prep_with_files(&self, event_id: &str) -> Value {
        let mut v = self.local_event_prep(event_id);
        v["files"] = json!([]);
        v
    }

    /// 編集画面では、通信失敗を「議題なし」と扱って古い控えで上書きしない。
    pub async fn editable_event_prep(&self, keys: &[String], event_id: &str) -> Result<Value> {
        if let Ok(c) = self.bot_client() {
            let v = c.event_prep(keys).await.map_err(|_| anyhow!("議題・前提を読み込めませんでした"))?;
            ensure!(v["agenda"].is_string() && v["premises"].is_string() && v.get("updatedAt").is_some(), "議題・前提の応答を確認できませんでした");
            if !v["updatedAt"].is_null() {
                return Ok(v);
            }
        } else {
            let s = self.settings.read().unwrap();
            ensure!(!s.server_token_set && s.account_email.is_empty(), "ログイン状態を確認してから、もう一度お試しください");
        }
        Ok(self.local_prep_with_files(event_id))
    }

    /// 17.37 予定から会議を開始する際は、通信できなくても Mac の控えで続行する。
    pub async fn event_prep(&self, keys: &[String], event_id: &str) -> Value {
        self.editable_event_prep(keys, event_id).await.unwrap_or_else(|_| self.local_prep_with_files(event_id))
    }

    /// 17.37 予定の議題・前提を書く：この Mac の控えと、ログインしていればサーバーに
    pub async fn set_event_prep(self: &Arc<Self>, key: &str, event_id: &str, prep: &Value, start: Option<&str>) -> Result<Value> {
        self.set_local_event_prep(event_id, prep, start)?;
        if let Ok(c) = self.bot_client() {
            let p = clean_prep(prep);
            return c.put_event_prep(key, &json!({"agenda": p["agenda"], "premises": p["premises"], "start": start})).await;
        }
        Ok(self.local_prep_with_files(event_id))
    }

    fn prep_client(&self) -> Result<crate::bot::BotClient> {
        self.bot_client().map_err(|_| anyhow!("資料を付けるには、設定の「アカウント」で myrec にログインしてください"))
    }

    /// 17.37 資料を付ける（サーバーに置く）。戻り値は {prep, file}
    pub async fn add_prep_file(self: &Arc<Self>, key: &str, name: &str, bytes: Vec<u8>) -> Result<Value> {
        self.prep_client()?.add_prep_file(key, name, bytes).await
    }

    pub async fn add_prep_file_b64(self: &Arc<Self>, key: &str, name: &str, data: &str) -> Result<Value> {
        self.add_prep_file_b64_with_ai(key, name, data, true).await
    }

    pub async fn add_prep_file_b64_with_ai(self: &Arc<Self>, key: &str, name: &str, data: &str, ai: bool) -> Result<Value> {
        use base64::Engine as _;
        let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|_| anyhow!("ファイルを読めませんでした"))?;
        self.prep_client()?.add_prep_file_with_ai(key, name, bytes, ai).await
    }

    pub async fn set_prep_file_ai(self: &Arc<Self>, key: &str, file_id: &str, ai: bool) -> Result<Value> {
        self.prep_client()?.prep_file_ai(key, file_id, ai).await
    }

    pub async fn remove_prep_file(self: &Arc<Self>, key: &str, file_id: &str) -> Result<Value> {
        self.prep_client()?.remove_prep_file(key, file_id).await
    }

    /// 資料を開く URL（期限つき）
    pub async fn prep_file_url(self: &Arc<Self>, file_id: &str) -> Result<String> {
        self.prep_client()?.prep_file_url(file_id).await
    }

    /// 予定から会議を始めたとき：議題・前提と資料を会議に写す
    pub(crate) async fn apply_event_prep(self: &Arc<Self>, meeting_id: &str, ev: &CalendarEvent) {
        let p = self.event_prep(&prep_keys(ev), &ev.id).await;
        let files = p["files"].as_array().cloned().unwrap_or_default();
        if p["agenda"].as_str().unwrap_or("").trim().is_empty() && p["premises"].as_str().unwrap_or("").trim().is_empty() && files.is_empty() {
            return;
        }
        // 取り寄せているあいだに会議の側へ書いた議題は消さない。fromEvent（予定の分だけ）で、書いている途中の画面にも足させる
        let own = self.db.meeting_extra(meeting_id).ok().and_then(|(x, _)| x).and_then(|x| x.get("prep").cloned()).unwrap_or(Value::Null);
        let v = merge_prep(&own, &p);
        match self.db.set_meeting_extra(meeting_id, "prep", v.clone()) {
            Ok(()) => self.sink.emit("extra_changed", json!({"meetingId": meeting_id, "key": "prep", "value": v, "fromEvent": p})),
            Err(e) => crate::alog!("prep copy: {e:#}"),
        }
    }
}

/// 予定の議題・前提・資料（copied）を、会議に書いてある分（own）を消さずに足す（ui/eventPrepSave.ts の mergePrep と同じ）
fn merge_prep(own: &Value, copied: &Value) -> Value {
    let text = |k: &str| {
        let (a, b) = (own[k].as_str().unwrap_or(""), copied[k].as_str().unwrap_or(""));
        if a.trim().is_empty() {
            b.to_string()
        } else if b.trim().is_empty() || a.contains(b) {
            a.to_string()
        } else {
            format!("{b}\n{a}")
        }
    };
    let mut files = own["files"].as_array().cloned().unwrap_or_default();
    for f in copied["files"].as_array().into_iter().flatten() {
        if !files.iter().any(|x| x["id"] == f["id"]) {
            files.push(f.clone());
        }
    }
    json!({"agenda": text("agenda"), "premises": text("premises"), "files": files})
}

/// 17.37 予定の議題・前提の鍵（探す順）。繰り返しの回 → 予定全体 → 予定の ID（共通 ID がないとき）
pub fn prep_keys(ev: &CalendarEvent) -> Vec<String> {
    let mut v = vec![];
    if let Some(uid) = ev.uid.as_deref().filter(|u| !u.is_empty()) {
        v.push(format!("{uid}|{}", utc_minute(&ev.start)));
        v.push(uid.to_string());
    }
    v.push(format!("id:{}", ev.id));
    v
}

/// 開始時刻を UTC の分（"2026-12-05T01:00"）に。日付だけのとき（終日）は "その日T00:00"
pub fn utc_minute(start: &str) -> String {
    match chrono::DateTime::parse_from_rfc3339(start) {
        Ok(t) => t.with_timezone(&chrono::Utc).format("%Y-%m-%dT%H:%M").to_string(),
        Err(_) => format!("{}T00:00", start.chars().take(10).collect::<String>()),
    }
}

/// 17.37 会議の資料のうち「AI に渡す」もの（サーバーが置き場から読んで AI に添える）
pub fn ai_prep_files(extra: &Value) -> Value {
    let list: Vec<Value> = extra["prep"]["files"]
        .as_array()
        .map(|a| a.iter().filter(|f| f["ai"].as_bool() != Some(false)).filter_map(|f| Some(json!({"id": f["id"].as_str()?, "name": f["name"].as_str().unwrap_or("資料")}))).collect())
        .unwrap_or_default();
    Value::Array(list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn editor_distinguishes_unreachable_server_from_local_only() {
        let d = tempfile::tempdir().unwrap();
        let c = crate::core::meeting_start_tests::isolated_core(d.path(), Arc::new(crate::events::RecordingSink::default()));
        let keys = ["id:sample".to_owned()];
        c.set_local_event_prep("sample", &json!({"agenda": "控え"}), None).unwrap();
        assert_eq!(c.editable_event_prep(&keys, "sample").await.unwrap()["agenda"], "控え");
        c.settings.write().unwrap().server_token_set = true;
        assert!(c.editable_event_prep(&keys, "sample").await.is_err());
        // URL の解析で失敗させる。外部への通信は発生しない。
        *c.bot.write().unwrap() = Some(BotClient::new("invalid", "test"));
        assert!(c.editable_event_prep(&keys, "sample").await.is_err());
        assert_eq!(c.event_prep(&keys, "sample").await["agenda"], "控え");
    }

    #[test]
    fn keys_and_minutes() {
        assert_eq!(utc_minute("2026-12-05T10:00:30+09:00"), "2026-12-05T01:00");
        assert_eq!(utc_minute("2026-12-05"), "2026-12-05T00:00");
        let files = json!({"prep": {"files": [{"id": "a1b2c3d4e5", "name": "見積.pdf", "ai": true}, {"id": "zzzzzzzzzz", "name": "x", "ai": false}]}});
        assert_eq!(ai_prep_files(&files), json!([{"id": "a1b2c3d4e5", "name": "見積.pdf"}]));
    }
}

#[cfg(test)]
mod merge_tests {
    use super::*;

    #[test]
    fn event_prep_never_erases_what_was_written_in_the_meeting() {
        let copied = json!({"agenda": "- 宿題", "premises": "前回の続き", "files": [{"id": "a"}]});
        assert_eq!(merge_prep(&Value::Null, &copied), copied);
        let once = merge_prep(&json!({"agenda": "- 会議で書いた", "premises": "", "files": [{"id": "b"}]}), &copied);
        assert_eq!(once, json!({"agenda": "- 宿題\n- 会議で書いた", "premises": "前回の続き", "files": [{"id": "b"}, {"id": "a"}]}));
        assert_eq!(merge_prep(&once, &copied), once);
    }
}
