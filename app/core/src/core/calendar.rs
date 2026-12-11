//! カレンダー（CONTRACTS.md 17.16）：Mac の「カレンダー」につないだアカウント（Google など）のカレンダーと予定を、
//! myrec のカレンダーの画面で見て・作って・直す。補助プロセスの EventKit を通すので、書いたものは Google などに反映される。
use super::*;

impl Core {
    /// カレンダーは myrec 本体の許可で読み書きする（責任を手放さない補助プロセス。許可は「myrec」として尋ねられ、システム設定の一覧にも myrec で載る）
    async fn cal_call(&self, cmd: &str, args: Value, secs: u64) -> Result<Value> {
        if !self.settings.read().unwrap().calendar_enabled {
            bail!("calendar_off: 設定の「カレンダー」をオンにすると、Mac の「カレンダー」の予定も出ます");
        }
        self.capture_call(cmd, args, Duration::from_secs(secs)).await.map_err(|e| anyhow!("{}", e.message))
    }

    /// 17.17 これから 12 時間の Google の予定（今日の予定・開始前の知らせ・会議の見張りの予定名に使う）。5 分は取り直さない
    pub(crate) async fn google_upcoming(&self) -> Vec<CalendarEvent> {
        if let Some((t, v)) = self.google_upcoming.lock().unwrap().as_ref() {
            if t.elapsed() < Duration::from_secs(300) {
                return v.clone();
            }
        }
        let mut out: Vec<CalendarEvent> = vec![];
        if self.bot_client().is_ok() {
            if let Ok(a) = self.google_get("/v1/google/accounts").await {
                if a["accounts"].as_array().is_some_and(|x| !x.is_empty()) {
                    let now = chrono::Utc::now();
                    let q = format!("/v1/google/events?start={}&end={}", urlencode(&now.to_rfc3339()), urlencode(&(now + chrono::Duration::hours(12)).to_rfc3339()));
                    if let Ok(g) = self.google_get(&q).await {
                        for e in g["events"].as_array().cloned().unwrap_or_default() {
                            if e["allDay"].as_bool().unwrap_or(false) || e["myResponse"].as_str() == Some("declined") {
                                continue;
                            }
                            let people: Vec<Person> = e["attendees"].as_array().cloned().unwrap_or_default().iter().filter(|x| !x["self"].as_bool().unwrap_or(false)).filter_map(|x| {
                                let email = x["email"].as_str().map(str::to_string);
                                let name = x["name"].as_str().filter(|n| !n.is_empty()).map(str::to_string).or_else(|| email.clone())?;
                                Some(Person { name, email })
                            }).collect();
                            out.push(CalendarEvent {
                                id: e["id"].as_str().unwrap_or("").to_string(),
                                title: e["title"].as_str().unwrap_or("").to_string(),
                                start: e["start"].as_str().unwrap_or("").to_string(),
                                end: e["end"].as_str().unwrap_or("").to_string(),
                                url: e["url"].as_str().map(str::to_string),
                                calendar: Some("Google".into()),
                                calendar_id: e["calendarId"].as_str().map(str::to_string),
                                uid: e["uid"].as_str().map(str::to_string),
                                attendees: people,
                            });
                        }
                    }
                }
            }
        }
        *self.google_upcoming.lock().unwrap() = Some((std::time::Instant::now(), out.clone()));
        out
    }

    /// 17.17 Google と直接つないだアカウント（ログインしていなければ空）
    async fn google_get(&self, path: &str) -> Result<Value> {
        let c = self.bot_client()?;
        c.call_json(reqwest::Method::GET, path, None, 60).await
    }

    /// アカウントごとのカレンダー（Mac の「カレンダー」と、Google と直接つないだアカウント）。hidden はカレンダーの画面で隠したもの。
    /// Google と直接つないだアカウントと同じアカウントの Mac 側のカレンダーは、二重に出ないよう除く
    pub async fn list_calendars(&self) -> Result<Value> {
        let cal_on = self.settings.read().unwrap().calendar_enabled;
        // Mac の「カレンダー」と Google は、同時に読む（順に待っていた）
        let mac = async {
            if cal_on {
                Some(self.cal_call("list_calendars", json!({}), 320).await)
            } else {
                None
            }
        };
        let goog = async {
            if self.bot_client().is_err() {
                return None;
            }
            let a = self.google_get("/v1/google/accounts").await.ok()?;
            let has = a["accounts"].as_array().is_some_and(|x| !x.is_empty());
            *self.google_has_accounts.lock().unwrap() = Some(has);
            let g = if has { Some(self.google_get("/v1/google/calendars").await) } else { None };
            Some((a, g))
        };
        let (mac, goog) = tokio::join!(mac, goog);
        let mut cals: Vec<Value> = vec![];
        let mut mac_reason: Option<String> = None;
        match mac {
            Some(Ok(v)) if v["authorized"] == json!(false) => mac_reason = Some("calendar_denied: カレンダーへのアクセスが許可されていません。システム設定 › プライバシーとセキュリティ › カレンダー で「myrec」をフルアクセスにしてください".into()),
            Some(Ok(v)) => cals = v["calendars"].as_array().cloned().unwrap_or_default(),
            Some(Err(e)) => mac_reason = Some(format!("{e:#}")),
            None => mac_reason = Some("calendar_off: 設定の「カレンダー」をオンにすると、Mac の「カレンダー」の予定も出ます".into()),
        }
        let mut google = json!({"accounts": [], "errors": [], "configured": false});
        if let Some((a, g)) = goog {
            google["configured"] = a["configured"].clone();
            google["accounts"] = a["accounts"].clone();
            match g {
                Some(Ok(g)) => {
                    google["errors"] = g["errors"].clone();
                    let emails: Vec<String> = a["accounts"].as_array().unwrap().iter().filter_map(|x| x["email"].as_str().map(|e| e.to_lowercase())).collect();
                    // Mac 側の同じアカウント（そのアカウントのカレンダーにメールアドレスの名前のものがある）を除く
                    let shadow: std::collections::HashSet<String> = cals
                        .iter()
                        .filter(|c| c["title"].as_str().is_some_and(|t| emails.contains(&t.to_lowercase())))
                        .filter_map(|c| c["accountId"].as_str().map(str::to_string))
                        .collect();
                    cals.retain(|c| !c["accountId"].as_str().is_some_and(|a| shadow.contains(a)));
                    cals.extend(g["calendars"].as_array().cloned().unwrap_or_default());
                }
                Some(Err(e)) => google["errors"] = json!([{"account": "", "message": format!("{e:#}")}]),
                None => {}
            }
        }
        if cals.is_empty() {
            if let Some(r) = &mac_reason {
                if google["accounts"].as_array().is_none_or(|a| a.is_empty()) {
                    bail!("{r}");
                }
            }
        }
        let (hidden, primary, order, colors) = {
            let s = self.settings.read().unwrap();
            (s.hidden_calendars.clone(), s.primary_calendar.clone(), s.calendar_account_order.clone(), s.calendar_colors.clone())
        };
        Ok(json!({"calendars": cals, "hidden": hidden, "primary": primary, "accountOrder": order, "colors": colors, "google": google, "macReason": mac_reason}))
    }

    /// 期間の予定（Mac と Google。隠したカレンダーも含めて返す。画面が隠す）
    pub async fn list_events_range(&self, start: &str, end: &str) -> Result<Value> {
        let cal_on = self.settings.read().unwrap().calendar_enabled;
        // つないだ Google アカウントがないと分かっていれば、Google には聞かない。
        // 分からないうちは聞く（つないでいなければ空が返る）。毎回アカウントを先に聞いていた 1 往復をなくした
        let known = *self.google_has_accounts.lock().unwrap();
        let mac = async {
            if cal_on {
                Some(self.cal_call("list_events_range", json!({"start": start, "end": end}), 320).await)
            } else {
                None
            }
        };
        let goog = async {
            if self.bot_client().is_err() || known == Some(false) {
                return None;
            }
            let q = format!("/v1/google/events?start={}&end={}", urlencode(start), urlencode(end));
            Some(self.google_get(&q).await)
        };
        let (mac, goog) = tokio::join!(mac, goog);
        let mut out: Vec<Value> = vec![];
        let mut errs: Vec<String> = vec![];
        match mac {
            Some(Ok(v)) if v["authorized"] == json!(false) => {}
            Some(Ok(v)) => {
                // 17.53 この Mac で付けた予定の色
                let colors = self.settings.read().unwrap().event_colors.clone();
                out.extend(v["events"].as_array().cloned().unwrap_or_default().into_iter().map(|mut e| {
                    if let Some(c) = e["id"].as_str().and_then(|id| colors.get(id)) {
                        e["color"] = json!(c);
                    }
                    e
                }));
            }
            Some(Err(e)) => errs.push(format!("{e:#}")),
            None => {}
        }
        match goog {
            Some(Ok(g)) => out.extend(g["events"].as_array().cloned().unwrap_or_default()),
            // つないでいると分かっているときだけ知らせる（つないでいない・つながらないときは前と同じく黙る）
            Some(Err(e)) if known == Some(true) => errs.push(format!("Google：{e:#}")),
            _ => {}
        }
        if out.is_empty() && !errs.is_empty() {
            bail!("{}", errs.join(" / "));
        }
        Ok(Value::Array(out))
    }

    /// 予定を作る・直す（id があれば直す）。Google の予定は send_updates（all・externalOnly・none）で招待を送るか決める
    pub async fn save_event(&self, event: Value, send_updates: Option<&str>, scope: Option<&str>) -> Result<Value> {
        let scope = scope.unwrap_or("this");
        let is_google = event["id"].as_str().is_some_and(|i| i.starts_with("g:")) || event["calendarId"].as_str().is_some_and(|i| i.starts_with("g:"));
        let v = if is_google {
            let c = self.bot_client()?;
            c.call_json(reqwest::Method::POST, "/v1/google/events", Some(&json!({"event": event, "sendUpdates": send_updates.unwrap_or("none"), "scope": scope})), 60).await?
        } else {
            let mut ev = event.clone();
            if scope != "this" {
                ev["span"] = json!("future");
            }
            self.cal_call("save_event", json!({"event": ev}), 320).await?
        };
        *self.google_upcoming.lock().unwrap() = None;
        self.sink.emit("calendar_changed", json!({}));
        Ok(v["event"].clone())
    }

    pub async fn delete_event(&self, event_id: &str, send_updates: Option<&str>, scope: Option<&str>) -> Result<()> {
        let scope = scope.unwrap_or("this");
        if event_id.starts_with("g:") {
            let c = self.bot_client()?;
            c.call_json(reqwest::Method::DELETE, &format!("/v1/google/events?id={}&sendUpdates={}&scope={}", urlencode(event_id), send_updates.unwrap_or("none"), urlencode(scope)), None, 60).await?;
        } else {
            self.cal_call("delete_event", json!({"event_id": event_id, "span": if scope == "this" { "this" } else { "future" }}), 320).await?;
        }
        self.events_cache.lock().unwrap().remove(event_id);
        self.sink.emit("calendar_changed", json!({}));
        Ok(())
    }

    /// 17.69 会社・人のマスタと会議とのひもづけ（サーバーにある）。画面からの読み書きを、そのままサーバーの /v1/dir/ に渡す。
    /// 17.70 録画の保存先（/v1/storage）も同じく渡す
    pub async fn directory(&self, method: &str, path: &str, body: Option<Value>) -> Result<Value> {
        let storage = path == "/v1/storage" || path.starts_with("/v1/storage/") || path.starts_with("/v1/storage?");
        if !(path.starts_with("/v1/dir/") || storage) || path.contains("..") {
            bail!("path が正しくありません");
        }
        let what = if storage { "録画の保存先を選ぶ" } else { "会社・人を使う" };
        let c = self.bot_client().map_err(|_| anyhow!("{what}には、設定の「アカウント」で myrec にログインしてください"))?;
        let m = match method {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "PUT" => reqwest::Method::PUT,
            "PATCH" => reqwest::Method::PATCH,
            "DELETE" => reqwest::Method::DELETE,
            _ => bail!("method が正しくありません"),
        };
        c.call_json(m, path, body.as_ref(), 60).await
    }

    /// 17.65 日程調整リンク（サーバーに 1 人 1 つ）。返すのは { url, ...設定 } か null
    pub async fn booking_link(&self, op: &str, settings: Option<Value>) -> Result<Value> {
        let c = self.bot_client().map_err(|_| anyhow!("日程調整リンクには、設定の「アカウント」で myrec にログインしてください"))?;
        let v = match op {
            "save" => c.call_json(reqwest::Method::POST, "/v1/booking", Some(&settings.unwrap_or(json!({}))), 60).await?,
            "revoke" => c.call_json(reqwest::Method::DELETE, "/v1/booking", None, 30).await?,
            _ => c.call_json(reqwest::Method::GET, "/v1/booking", None, 30).await?,
        };
        // 今使えないときの理由（つなぎ直しが要る等）を、リンクと一緒に画面へ
        let mut link = v["link"].clone();
        if let Some(o) = link.as_object_mut() {
            o.insert("problem".into(), v["problem"].clone());
        }
        Ok(link)
    }

    /// 17.17 Google の予定の出欠（accepted・tentative・declined）
    pub async fn rsvp_event(&self, event_id: &str, response: &str) -> Result<Value> {
        let c = self.bot_client()?;
        let v = c.call_json(reqwest::Method::POST, "/v1/google/rsvp", Some(&json!({"id": event_id, "response": response})), 60).await?;
        self.sink.emit("calendar_changed", json!({}));
        Ok(v["event"].clone())
    }

    /// 17.17 Google とつなぐページの URL（ブラウザで開く）
    pub async fn google_connect_url(&self, login_hint: Option<&str>) -> Result<String> {
        let c = self.bot_client().map_err(|_| anyhow!("Google とつなぐには、設定の「アカウント」で myrec にログインしてください"))?;
        let v = c.call_json(reqwest::Method::POST, "/v1/google/connect", Some(&json!({"loginHint": login_hint})), 30).await?;
        v["url"].as_str().map(str::to_string).ok_or_else(|| anyhow!("つなぐページの URL を受け取れませんでした"))
    }

    pub async fn google_disconnect(&self, id: &str) -> Result<()> {
        let c = self.bot_client()?;
        c.call_json(reqwest::Method::DELETE, &format!("/v1/google/accounts/{}", urlencode(id)), None, 30).await?;
        self.sink.emit("calendar_changed", json!({}));
        Ok(())
    }

    /// 17.19 左の一覧のアカウントの並びを決める
    pub fn set_account_order(self: &Arc<Self>, ids: Vec<String>) -> Result<()> {
        let mut s = self.get_settings();
        s.calendar_account_order = ids.into_iter().filter(|x| !x.is_empty()).take(100).collect();
        self.save_settings(s)?;
        Ok(())
    }

    /// 17.17 メインのカレンダーを決める（None で外す）
    pub fn set_primary_calendar(self: &Arc<Self>, id: Option<String>) -> Result<()> {
        let mut s = self.get_settings();
        s.primary_calendar = id.filter(|x| !x.is_empty());
        self.save_settings(s)?;
        Ok(())
    }

    /// カレンダーの色を変える（None・空で元の色に戻す）。色は "#rrggbb" だけ受け取る
    pub fn set_calendar_color(self: &Arc<Self>, id: String, color: Option<String>) -> Result<std::collections::HashMap<String, String>> {
        if id.is_empty() {
            bail!("カレンダーが選ばれていません");
        }
        let mut s = self.get_settings();
        match color.map(|c| c.trim().to_lowercase()).filter(|c| !c.is_empty()) {
            Some(c) => {
                if !is_hex_color(&c) {
                    bail!("色の形が正しくありません：{c}");
                }
                s.calendar_colors.insert(id, c);
            }
            None => {
                s.calendar_colors.remove(&id);
            }
        }
        if s.calendar_colors.len() > 500 {
            bail!("色を変えたカレンダーが多すぎます");
        }
        let out = s.calendar_colors.clone();
        self.save_settings(s)?;
        Ok(out)
    }

    /// 17.53 Mac の「カレンダー」の予定の色（None・空でカレンダーの色に戻す）。Google の予定は save_event の color で Google に置く
    pub fn set_event_color(self: &Arc<Self>, id: String, color: Option<String>) -> Result<()> {
        if id.is_empty() || id.starts_with("g:") {
            bail!("この予定の色は、ここでは変えられません");
        }
        let mut s = self.get_settings();
        match color.map(|c| c.trim().to_lowercase()).filter(|c| !c.is_empty()) {
            Some(c) => {
                if !is_hex_color(&c) {
                    bail!("色の形が正しくありません：{c}");
                }
                s.event_colors.insert(id, c);
            }
            None => {
                s.event_colors.remove(&id);
            }
        }
        if s.event_colors.len() > 5000 {
            bail!("色を変えた予定が多すぎます");
        }
        self.save_settings(s)?;
        self.sink.emit("calendar_changed", json!({}));
        Ok(())
    }

    /// 隠すカレンダーを決める（画面の左の一覧のチェック）
    pub fn set_hidden_calendars(self: &Arc<Self>, ids: Vec<String>) -> Result<Vec<String>> {
        let mut s = self.get_settings();
        let mut ids: Vec<String> = ids.into_iter().filter(|x| !x.is_empty()).collect();
        ids.sort();
        ids.dedup();
        s.hidden_calendars = ids.clone();
        self.save_settings(s)?;
        Ok(ids)
    }
}

fn is_hex_color(c: &str) -> bool {
    c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit())
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}
