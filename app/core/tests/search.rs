//! 会議の検索：要約も探す・言葉を並べると「どれも含む」・全角半角とカタカナひらがなをそろえる
use myrec_core::db::Db;
use myrec_core::model::{Speaker, Utterance};
use serde_json::json;

fn utt(db: &Db, id: &str, mid: &str, text: &str) {
    db.upsert_utterance(
        &Utterance {
            id: id.into(),
            meeting_id: mid.into(),
            speaker: Speaker::Browser,
            start_ms: 0,
            end_ms: 1000,
            text: text.into(),
            engine: "t".into(),
            finalized_at: "2026-12-11T00:00:00Z".into(),
            revision: 0,
            hidden: false,
        },
        None,
    )
    .unwrap();
}

fn ids(db: &Db, q: &str) -> Vec<String> {
    let mut v: Vec<String> = db.list_meetings(Some(q)).unwrap().into_iter().map(|m| m.id).collect();
    v.sort();
    v
}

fn setup() -> Db {
    let db = Db::open_in_memory().unwrap();
    db.create_meeting("m1", "定例", None, "2026-12-01T00:00:00Z", 0).unwrap();
    db.create_meeting("m2", "キックオフ", None, "2026-12-02T00:00:00Z", 0).unwrap();
    db.set_meeting_extra("m1", "participants", json!([{"name": "A社 佐藤", "email": "sato@a.example"}])).unwrap();
    db.set_meeting_extra("m1", "summaryData", json!({"overview": "来期の予算を決めた", "decisions": ["価格は据え置き"]})).unwrap();
    db.set_meeting_extra("m2", "summary", json!("新しいプロダクトの方針")).unwrap();
    utt(&db, "u1", "m1", "見積はＡＩの分を足して出します");
    utt(&db, "u2", "m2", "ミーティングの資料を送ります");
    db
}

#[test]
fn summary_is_searched() {
    let db = setup();
    assert_eq!(ids(&db, "予算"), ["m1"]);
    assert_eq!(ids(&db, "据え置き"), ["m1"]);
    assert_eq!(ids(&db, "プロダクト"), ["m2"]);
    assert!(ids(&db, "overview").is_empty(), "項目名では一致しない");
}

#[test]
fn several_words_must_all_match_across_fields() {
    let db = setup();
    // 参加者に A社、発言に 見積
    assert_eq!(ids(&db, "A社 見積"), ["m1"]);
    assert_eq!(ids(&db, "A社　見積"), ["m1"], "全角の空白でも分ける");
    assert!(ids(&db, "A社 資料").is_empty(), "どれも含む会議だけ");
    assert_eq!(ids(&db, "定例 予算 見積"), ["m1"]);
}

#[test]
fn width_kana_and_case_are_folded() {
    let db = setup();
    assert_eq!(ids(&db, "AI"), ["m1"], "全角の ＡＩ に半角で");
    assert_eq!(ids(&db, "ai"), ["m1"]);
    assert_eq!(ids(&db, "みーてぃんぐ"), ["m2"], "ひらがなでカタカナに");
    assert_eq!(ids(&db, "ﾐｰﾃｨﾝｸﾞ"), ["m2"], "半角カナで");
    assert_eq!(ids(&db, "きっくおふ"), ["m2"], "会議名も");
    assert_eq!(ids(&db, "ＳＡＴＯ@"), ["m1"], "メールも");
}

#[test]
fn edits_and_short_words_use_the_normalized_index() {
    let db = setup();
    assert_eq!(ids(&db, "ai"), ["m1"]);
    db.edit_utterance("u1", "見積はあとで", "2026-12-11T00:00:01Z").unwrap();
    assert!(ids(&db, "ai").is_empty(), "直した文字で探す");
    assert_eq!(ids(&db, "あと"), ["m1"]);
}

#[test]
fn old_index_is_rebuilt_normalized() {
    let d = tempfile::tempdir().unwrap();
    let path = d.path().join("db.sqlite");
    {
        let db = Db::open(&path).unwrap();
        db.create_meeting("m1", "x", None, "2026-12-01T00:00:00Z", 0).unwrap();
        utt(&db, "u1", "m1", "ミーティング");
    }
    // 前の版の索引（正規化していない文字）に戻す
    {
        let c = rusqlite::Connection::open(&path).unwrap();
        c.execute_batch("DELETE FROM utterances_fts; INSERT INTO utterances_fts(id, meeting_id, text) VALUES('u1','m1','ミーティング'); PRAGMA user_version = 0;").unwrap();
    }
    let db = Db::open(&path).unwrap();
    assert_eq!(ids(&db, "みーてぃんぐ"), ["m1"]);
}
