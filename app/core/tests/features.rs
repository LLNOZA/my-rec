//! 結合試験：予定の通知、予定から開始、手元の音声の自動削除、古い設定ファイル（CONTRACTS.md 6章）
use myrec_core::events::RecordingSink;
use myrec_core::model::*;
use myrec_core::secrets::Secrets;
use myrec_core::session::default_detector;
use myrec_core::vad::VadConfig;
use myrec_core::{Core, CoreConfig};
use std::path::Path;
use std::sync::Arc;

async fn core(dir: &Path) -> (Arc<Core>, RecordingSink) {
    let sink = RecordingSink::default();
    let c = Core::start(
        CoreConfig { data_dir: dir.to_path_buf(), helper_exe: None, secrets: Secrets::files(dir.join("sec")), detector: default_detector, vad: VadConfig::default() },
        Arc::new(sink.clone()),
    )
    .await
    .unwrap();
    (c, sink)
}

fn ev(id: &str, start_in_secs: i64, url: Option<&str>) -> CalendarEvent {
    let st = chrono::Utc::now() + chrono::Duration::seconds(start_in_secs);
    CalendarEvent {
        id: id.into(),
        title: format!("予定{id}"),
        start: st.to_rfc3339(),
        end: (st + chrono::Duration::minutes(30)).to_rfc3339(),
        url: url.map(str::to_string),
        calendar: Some("仕事".into()),
        calendar_id: None,
        uid: Some(format!("uid-{id}")),
        attendees: vec![
            Person { name: "佐藤 花子".into(), email: Some("hanako@example.co.jp".into()) },
            Person { name: "田中 一郎".into(), email: None },
        ],
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn upcoming_notice_once_within_a_minute() {
    let d = tempfile::tempdir().unwrap();
    let (c, _sink) = core(d.path()).await;
    c.cache_event(ev("soon", 40, Some("https://meet.google.com/abc-defg-hij")));
    c.cache_event(ev("later", 600, None));
    c.check_upcoming(chrono::Utc::now()).await;
    c.check_upcoming(chrono::Utc::now()).await;
    let ups: Vec<Notice> = c.list_notices().into_iter().filter(|n| n.kind == "upcoming").collect();
    assert_eq!(ups.len(), 1, "{ups:#?}");
    assert_eq!(ups[0].id, "upcoming:soon");
    assert!(ups[0].body.contains("予定soon"));
    let acts: Vec<&str> = ups[0].actions.iter().map(|a| a.id.as_str()).collect();
    assert_eq!(acts, vec!["start_transcription", "call_bot", "dismiss"]);
    // 10分後の予定は、時間が来たら通知される
    c.check_upcoming(chrono::Utc::now() + chrono::Duration::seconds(560)).await;
    assert!(c.list_notices().iter().any(|n| n.id == "upcoming:later" && !n.actions.iter().any(|a| a.id == "call_bot")));
}

#[tokio::test(flavor = "multi_thread")]
async fn start_from_event_creates_meeting_and_navigates() {
    let d = tempfile::tempdir().unwrap();
    let (c, sink) = core(d.path()).await;
    c.cache_event(ev("e1", 30, Some("https://meet.google.com/abc-defg-hij")));
    c.check_upcoming(chrono::Utc::now()).await;
    // ヘルパーもサーバーもない環境：会議は作られ、開始できなかった理由を通知する
    c.notice_action("upcoming:e1", "start_transcription").await.unwrap();
    let ms = c.list_meetings(None).unwrap();
    assert_eq!(ms.len(), 1);
    assert_eq!(ms[0].title, "予定e1");
    let m = c.get_meeting(&ms[0].id).unwrap();
    assert_eq!(m.meeting.meeting_url.as_deref(), Some("https://meet.google.com/abc-defg-hij"));
    // 予定の出席者が参加者になり、一覧に名前が出て、名前・メールで探せる
    assert_eq!(m.extra.as_ref().unwrap()["participants"][0]["name"], "佐藤 花子");
    assert_eq!(ms[0].people.as_deref(), Some("佐藤 花子、田中 一郎"));
    assert_eq!(ms[0].emails.as_deref(), Some("hanako@example.co.jp"));
    assert_eq!(c.list_meetings(Some("hanako@")).unwrap().len(), 1);
    assert_eq!(c.list_meetings(Some("田中")).unwrap().len(), 1);
    assert_eq!(c.list_meetings(Some("participants")).unwrap().len(), 0, "項目名では一致しない");
    // 同じ URL で手で始めた会議にも、今の予定の出席者が付く
    let m2 = c.create_meeting(Some("手で開始"), Some("https://meet.google.com/abc-defg-hij?authuser=0")).unwrap();
    assert_eq!(c.get_meeting(&m2.id).unwrap().extra.unwrap()["participants"][1]["name"], "田中 一郎");
    assert!(!c.list_notices().iter().any(|n| n.kind == "upcoming"), "upcoming dismissed");
    assert!(c.list_notices().iter().any(|n| n.kind == "start_failed" && n.body.contains("文字起こし")));
    let nav = sink.named("navigate");
    assert_eq!(nav.last().unwrap()["route"], format!("#/meeting/{}", ms[0].id));
    // 画面は、録音の開始（とその失敗の通知）を待たずに移る
    {
        let evs = sink.events.lock().unwrap();
        let at_nav = evs.iter().position(|(n, _)| n == "navigate").expect("navigate");
        let at_fail = evs.iter().position(|(n, v)| n == "notice" && v["kind"] == "start_failed").expect("start_failed notice");
        assert!(at_nav < at_fail, "navigate {at_nav} before failure {at_fail}");
    }
    // 予定がなければ分かる言葉で断る
    assert!(c.start_from_event("missing", true, false).await.unwrap_err().to_string().contains("予定が見つかりません"));
}

/// カレンダーの画面の予定（明日以降など、これから 12 時間の控えにない）からも、画面が渡した予定で始められる
#[tokio::test(flavor = "multi_thread")]
async fn start_from_event_uses_the_event_the_screen_has() {
    let d = tempfile::tempdir().unwrap();
    let (c, _sink) = core(d.path()).await;
    let tomorrow = ev("g:acc|cal|tomorrow", 21 * 3600, Some("https://meet.google.com/xyz-abcd-efg"));
    assert!(c.start_from_event("g:acc|cal|tomorrow", false, false).await.is_err(), "控えになければ見つからない");
    // ID がちがう予定は使わない
    assert!(c.start_from_event_with("g:acc|cal|other", false, false, Some(tomorrow.clone())).await.is_err());
    let m = c.start_from_event_with("g:acc|cal|tomorrow", false, false, Some(tomorrow)).await.unwrap();
    let full = c.get_meeting(&m.id).unwrap();
    assert_eq!(full.meeting.title, "予定g:acc|cal|tomorrow");
    assert_eq!(full.meeting.meeting_url.as_deref(), Some("https://meet.google.com/xyz-abcd-efg"));
    assert_eq!(full.extra.as_ref().unwrap()["participants"][0]["name"], "佐藤 花子");
}

#[tokio::test(flavor = "multi_thread")]
async fn local_audio_is_deleted_after_retention() {
    let d = tempfile::tempdir().unwrap();
    // 起動直後にも裏で 1 度片付ける。既定の 30 日のままだと、下で会議を古くした瞬間に消されることがある
    std::fs::write(d.path().join("settings.json"), r#"{"keepLocalAudioDays":null}"#).unwrap();
    let (c, _sink) = core(d.path()).await;
    let m = c.create_meeting(Some("古い会議"), None).unwrap();
    c.db.insert_run("r1", &m.id, EngineId::Mac, 0).unwrap();
    let f = c.meeting_dir(&m.id).join("mic-r1.m4a");
    std::fs::write(&f, b"audio").unwrap();
    c.db.insert_track("t1", "r1", TrackKind::Mic, None, Some(&f.to_string_lossy())).unwrap();
    let old = (chrono::Utc::now() - chrono::Duration::days(40)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    c.db.set_meeting_status(&m.id, MeetingStatus::Ended, Some(&old)).unwrap();
    // 保持しない設定なら消さない
    let mut st = c.get_settings();
    assert_eq!(st.keep_local_audio_days, None);
    assert_eq!(c.cleanup_local_audio(), 0);
    assert!(f.exists());
    // 90日なら40日前の会議は残す
    st.keep_local_audio_days = Some(90);
    c.save_settings(st.clone()).unwrap();
    assert_eq!(c.cleanup_local_audio(), 0);
    // 30日なら消す。字幕・会議は残る
    st.keep_local_audio_days = Some(30);
    c.save_settings(st).unwrap();
    assert_eq!(c.cleanup_local_audio(), 1);
    assert!(!f.exists());
    assert!(c.db.tracks_of_meeting(&m.id).unwrap().iter().all(|(_, _, p)| p.is_none()));
    assert!(c.db.meeting(&m.id).unwrap().is_some());
}

#[tokio::test(flavor = "multi_thread")]
async fn old_settings_file_without_new_fields_loads() {
    let d = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(d.path()).unwrap();
    std::fs::write(d.path().join("settings.json"), r#"{"browser":"Microsoft Edge","defaultEngine":"openai","language":"ja-JP"}"#).unwrap();
    let (c, _sink) = core(d.path()).await;
    let s = c.get_settings();
    assert_eq!(s.browser, "Microsoft Edge");
    assert_eq!(s.default_engine, EngineId::Openai);
    assert!(s.shortcuts_enabled);
    assert!(!s.launch_at_login);
    assert!(!s.calendar_enabled);
    assert_eq!(s.bot_name, "myrec 録音");
}

#[tokio::test(flavor = "multi_thread")]
async fn sleep_gap_is_recorded_once_and_times_stay_correct() {
    use myrec_core::audio::read_wav_16k_mono;
    use myrec_core::engine::{FakeEngine, Transcript};
    use myrec_core::session::{AudioChunk, Session, SessionConfig};
    let d = tempfile::tempdir().unwrap();
    let (c, sink) = core(d.path()).await;
    c.queue.set_engine(EngineId::Mac, Some(Arc::new(FakeEngine { f: Box::new(|_| Ok(Transcript { text: "発言です".into(), engine: "fake".into() })) })));
    let m = c.create_meeting(Some("スリープ"), None).unwrap();
    let t0 = c.db.meeting(&m.id).unwrap().unwrap().t0_mono_ns;
    c.db.insert_run("r1", &m.id, EngineId::Mac, 0).unwrap();
    let mut s = Session::new(
        SessionConfig { meeting_id: m.id.clone(), run_id: "r1".into(), t0_mono_ns: t0, engine: Arc::new(std::sync::RwLock::new(EngineId::Mac)), meeting_dir: c.meeting_dir(&m.id), vad: VadConfig::default(), detector: default_detector },
        c.db.clone(),
        Arc::new(sink.clone()),
        c.queue.notify.clone(),
    );
    let speech = read_wav_16k_mono(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../../spikes/speech/audio/s01.wav"))).unwrap();
    let audio: Vec<i16> = [vec![0i16; 8000], speech.clone(), vec![0i16; 24000]].concat();
    let feed = |s: &mut Session, start_ns: i64, kind: TrackKind| {
        for (i, ch) in audio.chunks(1600).enumerate() {
            s.handle(AudioChunk { track: kind, mono_ns: start_ns + (i as i64) * 100_000_000, pcm: ch.to_vec() });
        }
    };
    let dur_ns = (audio.len() as i64) * 1_000_000_000 / 16_000;
    // 両系統：発言 → 90秒の空白（スリープ）→ 発言
    feed(&mut s, t0, TrackKind::Mic);
    feed(&mut s, t0, TrackKind::Browser);
    let after = t0 + dur_ns + 90_000_000_000;
    feed(&mut s, after, TrackKind::Mic);
    feed(&mut s, after, TrackKind::Browser);
    s.stop();
    let gaps = c.db.gaps(&m.id).unwrap();
    assert_eq!(gaps.len(), 1, "{gaps:?}");
    let dur_ms = dur_ns / 1_000_000;
    assert!((gaps[0].start_ms - dur_ms).abs() <= 200 && (gaps[0].end_ms - (dur_ms + 90_000)).abs() <= 200, "{gaps:?}");
    assert!(!sink.named("gap").is_empty());
    // 空白のあとの区間は、実際の時刻（90秒後）に置かれる
    for _ in 0..100 {
        if c.db.utterances(&m.id).unwrap().len() >= 4 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let us = c.db.utterances(&m.id).unwrap();
    assert_eq!(us.len(), 4, "{us:#?}");
    assert!(us.iter().filter(|u| u.start_ms > dur_ms + 90_000).count() == 2, "{us:#?}");
    // 書き出しにも中断が入る
    let txt = c.export_meeting(&m.id, "txt").unwrap();
    assert!(txt.contains("（中断 "), "{txt}");
    assert_eq!(c.get_meeting(&m.id).unwrap().gaps.len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn clean_shutdown_ends_open_meeting_without_recovery_notice() {
    let d = tempfile::tempdir().unwrap();
    let id = {
        let (c, _sink) = core(d.path()).await;
        let m = c.create_meeting(Some("終了の試験"), None).unwrap();
        assert!(c.has_open_meeting());
        c.shutdown().await;
        assert!(!c.has_open_meeting());
        m.id
    };
    // 次の起動：復旧の知らせは出ず、会議は「終わった会議」になっている
    let (c, _sink) = core(d.path()).await;
    let det = c.get_meeting(&id).unwrap();
    assert_eq!(det.meeting.status, MeetingStatus::Ended);
    assert!(det.meeting.ended_at.is_some());
    assert!(!c.list_notices().iter().any(|n| n.kind == "recovered"), "{:#?}", c.list_notices());
}

/// 自分で撮った画像を貼る（17.8 の追記）：PNG・JPEG を会議の置き場に保存し、キャプチャの一覧に足す
#[tokio::test(flavor = "multi_thread")]
async fn paste_capture_image() {
    use base64::Engine as _;
    let d = tempfile::tempdir().unwrap();
    let (c, sink) = core(d.path()).await;
    let m = c.create_meeting(Some("貼り付け"), None).unwrap();
    let png = [&[0x89u8, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A][..], &[0u8; 32][..]].concat();
    let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
    let item = c.add_capture_image(&m.id, &b64, Some(320), Some(200)).await.unwrap();
    let file = item["file"].as_str().unwrap();
    assert!(file.starts_with("cap-") && file.ends_with(".png"), "{file}");
    assert_eq!(std::fs::read(c.meeting_dir(&m.id).join(file)).unwrap(), png);
    assert_eq!(item["source"], "貼り付け");
    assert_eq!(item["width"], 320);
    let caps = sink.named("captures_changed");
    assert_eq!(caps.last().unwrap()["captures"].as_array().unwrap().len(), 1);
    // JPEG も
    let jpg = base64::engine::general_purpose::STANDARD.encode([0xFFu8, 0xD8, 0xFF, 0xE0, 0, 0]);
    assert!(c.add_capture_image(&m.id, &jpg, None, None).await.unwrap()["file"].as_str().unwrap().ends_with(".jpg"));
    // 画像でないものは断る
    let txt = base64::engine::general_purpose::STANDARD.encode(b"hello");
    assert!(c.add_capture_image(&m.id, &txt, None, None).await.is_err());
    let extra = c.meeting_detail(&m.id).unwrap().extra.unwrap();
    assert_eq!(extra["captures"].as_array().unwrap().len(), 2);
    // 17.91 消す：まだ送っていないものは手元だけで消える。クラウドにあるものは、そちらを消せなければ残す
    c.delete_capture(&m.id, item["id"].as_str().unwrap()).await.unwrap();
    assert!(!c.meeting_dir(&m.id).join(file).exists());
    let mut left = c.meeting_detail(&m.id).unwrap().extra.unwrap()["captures"].as_array().unwrap().clone();
    assert_eq!(left.len(), 1);
    left[0]["uploaded"] = serde_json::json!(true);
    c.put_extra(&m.id, "captures", serde_json::Value::Array(left.clone())).unwrap();
    assert!(c.delete_capture(&m.id, left[0]["id"].as_str().unwrap()).await.is_err());
    assert_eq!(c.meeting_detail(&m.id).unwrap().extra.unwrap()["captures"].as_array().unwrap().len(), 1);
    c.delete_capture(&m.id, "ない").await.unwrap();
}

#[test]
fn ai_notes_omits_inline_prep_images_only() {
    use myrec_core::core::ai_notes;
    let a = "![画像](myrec-prep:a0_Bc-12)";
    let b = "![画像](myrec-prep:0123456789012345678901234567890123456789)";
    let mixed = ai_notes(&serde_json::json!({
        "prep": {
            "agenda": format!("- 見積{a}{b}確認\n{a}\n- [x] 納期"),
            "premises": format!("{b} 予算{a}上限 {b}"),
        }
    }));
    let expected = ai_notes(&serde_json::json!({
        "prep": {"agenda": "- 見積確認\n- [x] 納期", "premises": "予算上限"}
    }));
    assert_eq!(mixed, expected);
    assert!(ai_notes(&serde_json::json!({"prep": {"agenda": a, "premises": b}})).is_null());
    // 通常のメモ、外部リンク、不正な ID は文字のまま。
    let plain = "![画像](https://example.org/a) ![画像](myrec-prep:1234567) ![画像](myrec-prep:1234567!)";
    let kept = ai_notes(&serde_json::json!({"prep": {"agenda": plain}, "notes": a}));
    assert!(kept.as_str().unwrap().contains(plain));
    assert!(kept.as_str().unwrap().ends_with(a));
}

/// 17.15：予定に書いた議題・前提を、その予定から始めた会議に写し、AI に渡すメモに入れる
#[tokio::test(flavor = "multi_thread")]
async fn event_prep_flows_into_meeting_and_ai_notes() {
    let d = tempfile::tempdir().unwrap();
    let (c, _sink) = core(d.path()).await;
    let e = ev("p1", 300, None);
    c.cache_event(e.clone());
    // ログインしていないので、この Mac の控え（17.37）。鍵は id:予定の ID
    c.set_event_prep("id:p1", "p1", &serde_json::json!({"agenda": "見積もりの確認\n・導入時期", "premises": "予算は 300 万円まで。先方は 4 月導入を希望"}), Some(&e.start)).await.unwrap();
    assert_eq!(c.event_prep(&["id:p1".to_string()], "p1").await["premises"], "予算は 300 万円まで。先方は 4 月導入を希望");
    let m = c.start_from_event("p1", false, false).await.unwrap();
    let extra = c.meeting_detail(&m.id).unwrap().extra.unwrap();
    assert_eq!(extra["prep"]["agenda"], "見積もりの確認\n・導入時期");
    let n = myrec_core::core::ai_notes(&extra);
    let n = n.as_str().unwrap();
    assert!(n.contains("【この会議の議題"), "{n}");
    assert!(n.contains("- 見積もりの確認\n- 導入時期"), "{n}");
    assert!(n.contains("予算は 300 万円まで"), "{n}");
    let rich = myrec_core::core::ai_notes(&serde_json::json!({
        "prep": {"agenda": "**見積もり**の確認\n- [x] 契約更新\n-5% の条件\n* 納期"}
    }));
    assert!(rich.as_str().unwrap().contains("- **見積もり**の確認\n- [x] 契約更新\n- -5% の条件\n- 納期"));
    // 会議の中で書き足す（画面の set_meeting_extra）
    c.set_meeting_extra(&m.id, "prep", serde_json::json!({"agenda": "", "premises": "決裁者は部長"})).unwrap();
    c.set_meeting_extra(&m.id, "notes", serde_json::json!("自分用")).unwrap();
    let extra = c.meeting_detail(&m.id).unwrap().extra.unwrap();
    let n = myrec_core::core::ai_notes(&extra);
    assert_eq!(n.as_str().unwrap(), "【前提条件（利用者が myrec に伝えた背景・決まっていること・制約。字幕には出てこないことがある。整理と判断の前提にする）】\n決裁者は部長\n\n【利用者のメモ】\n自分用");
    // 空にすると消える
    c.set_event_prep("id:p1", "p1", &serde_json::json!({"agenda": " ", "premises": ""}), None).await.unwrap();
    assert_eq!(c.event_prep(&["id:p1".to_string()], "p1").await["agenda"], "");
    assert!(myrec_core::core::ai_notes(&serde_json::json!({})).is_null());
}

/// 17.18：予定から始めた記録には、その予定が結び付く。あとから外す・別の予定に結び付けることもできる
#[tokio::test(flavor = "multi_thread")]
async fn event_link_from_start_and_manual() {
    let d = tempfile::tempdir().unwrap();
    let (c, _sink) = core(d.path()).await;
    let e = ev("L1", 120, None);
    c.cache_event(e.clone());
    let m = c.start_from_event("L1", false, false).await.unwrap();
    let s = c.list_meetings(None).unwrap().into_iter().find(|x| x.id == m.id).unwrap();
    let link = s.calendar_event.unwrap();
    assert_eq!(link["id"], "L1");
    assert_eq!(link["uid"], "uid-L1");
    // 手で外す（時刻だけで勝手に結び付けない）
    c.set_meeting_extra(&m.id, "calendarEvent", serde_json::json!({"detached": true})).unwrap();
    let s = c.list_meetings(None).unwrap().into_iter().find(|x| x.id == m.id).unwrap();
    assert_eq!(s.calendar_event.unwrap()["detached"], true);
    // 別に始めた記録を、あとから予定に結び付ける
    let m2 = c.create_meeting(Some("別に始めた記録"), None).unwrap();
    c.set_meeting_extra(&m2.id, "calendarEvent", myrec_core::core::event_link(&e)).unwrap();
    let s2 = c.list_meetings(None).unwrap().into_iter().find(|x| x.id == m2.id).unwrap();
    assert_eq!(s2.calendar_event.unwrap()["uid"], "uid-L1");
}

/// 17.21：会議 URL のある予定は、3 分前に右上へ参加の知らせを出す（1 回だけ）
#[tokio::test(flavor = "multi_thread")]
async fn join_prompt_three_minutes_before() {
    let d = tempfile::tempdir().unwrap();
    let (c, sink) = core(d.path()).await;
    let e = ev("J1", 150, Some("https://meet.google.com/abc-defg-hij"));
    c.cache_event(e.clone());
    c.cache_event(ev("J2", 150, None));
    let now = chrono::Utc::now();
    c.check_upcoming(now).await;
    let p = c.call_prompt_state();
    assert_eq!(p["type"], "join", "{p}");
    assert_eq!(p["url"], "https://meet.google.com/abc-defg-hij");
    assert!(p["body"].as_str().unwrap().contains("あと 3 分"), "{p}");
    // 2 回目は出さない
    c.call_prompt_action(p["id"].as_str().unwrap(), "timeout").await.unwrap();
    c.check_upcoming(now).await;
    assert!(c.call_prompt_state().is_null());
    // 「参加して文字起こしする」で予定から会議ができる（ここは音声の補助プロセスがないので文字起こしは始まらない）
    let e3 = ev("J3", 100, Some("https://meet.google.com/aaa-bbbb-ccc"));
    c.cache_event(e3);
    c.check_upcoming(now).await;
    let p = c.call_prompt_state();
    let _ = c.call_prompt_action(p["id"].as_str().unwrap(), "join_record").await;
    assert!(c.list_meetings(None).unwrap().iter().any(|m| m.title == "予定J3"));
    let _ = sink;
}
