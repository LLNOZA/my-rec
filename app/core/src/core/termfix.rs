//! 字幕の聞き間違いを、単語登録の言葉に直す（CONTRACTS.md 17.14）。
//! 利用者は正しい言葉（「テアトル」）を登録するだけ。どこが聞き間違い（「手当る」）かはサーバーの Claude が探し、
//! ここで字幕を書き換える。直した組（手当る→テアトル）は覚え、次からは字幕が出た時点で直す。
//! 直した所は会議の追加情報 termFixes に残し、「元に戻す」で戻せる。
use super::*;

/// 覚える組の上限
const LEARN_MAX: usize = 300;
/// 1 回に送る字幕（新しい字幕の前に、話の流れとして前の字幕も付ける）
const CONTEXT_BEFORE: usize = 12;
const SEND_MAX: usize = 600;
/// 元に戻すために残す件数
const UNDO_KEEP: usize = 400;

fn vocab_key(terms: &[String]) -> String {
    let mut t = terms.to_vec();
    t.sort();
    format!("{:x}", md5_like(&t.join("\u{1}")))
}

/// 単語登録が変わったかを見るだけの軽い要約（暗号には使わない）
fn md5_like(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// 覚えた組を字幕に当てる（字幕が出た時点で直す）。正しい言葉が今も単語登録にある組だけ
pub fn apply_learned(text: &str, learned: &[LearnedFix], vocab: &[String]) -> String {
    let mut out = text.to_string();
    let mut pairs: Vec<&LearnedFix> = learned.iter().filter(|l| !l.from.is_empty() && l.from != l.to && vocab.iter().any(|v| v == &l.to)).collect();
    // 長いものから（「手当るさん」を「手当る」より先に）
    pairs.sort_by_key(|l| std::cmp::Reverse(l.from.chars().count()));
    for l in pairs {
        if out.contains(&l.from) && !l.from.contains(&l.to) {
            out = out.replace(&l.from, &l.to);
        }
    }
    out
}

impl Core {
    /// 会議の中から単語を登録し、すぐその会議の字幕を見直す
    pub async fn add_term_in_meeting(self: &Arc<Self>, meeting_id: &str, term: &str) -> Result<Value> {
        let term: String = term.replace(['\r', '\n', '\t', ',', '、'], " ").trim().chars().take(50).collect();
        if term.is_empty() {
            bail!("登録する言葉を入れてください");
        }
        let mut terms = self.settings.read().unwrap().vocabulary.clone();
        let added = !terms.contains(&term);
        if added {
            terms.push(term.clone());
            self.set_vocabulary(&terms);
            self.sink.emit("settings_changed", json!({}));
        }
        let r = self.fix_meeting_terms(meeting_id, true).await?;
        Ok(json!({"term": term, "added": added, "fixed": r["fixed"], "batch": r["batch"]}))
    }

    /// この会議の字幕を、単語登録の言葉で見直す。all なら全部、そうでなければ前回から増えた字幕（と少し前の流れ）だけ
    pub async fn fix_meeting_terms(self: &Arc<Self>, meeting_id: &str, all: bool) -> Result<Value> {
        let (vocab, learned) = {
            let s = self.settings.read().unwrap();
            (s.vocabulary.clone(), s.learned_fixes.clone())
        };
        if vocab.is_empty() {
            return Ok(json!({"fixed": 0, "batch": null}));
        }
        if !self.term_fixing.lock().unwrap().insert(meeting_id.to_string()) {
            return Ok(json!({"fixed": 0, "batch": null, "busy": true}));
        }
        let r = self.fix_meeting_terms_inner(meeting_id, all, &vocab, &learned).await;
        self.term_fixing.lock().unwrap().remove(meeting_id);
        r
    }

    async fn fix_meeting_terms_inner(self: &Arc<Self>, meeting_id: &str, all: bool, vocab: &[String], learned: &[LearnedFix]) -> Result<Value> {
        let c = self.bot_client()?;
        let utts: Vec<Utterance> = self.db.utterances(meeting_id)?.into_iter().filter(|u| !u.hidden && !u.text.trim().is_empty()).collect();
        let extra = self.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).unwrap_or_default();
        let key = vocab_key(vocab);
        let state = extra.get("termFix").cloned().unwrap_or(Value::Null);
        let same_vocab = state["vocab"].as_str() == Some(key.as_str());
        let done_at = if all || !same_vocab { String::new() } else { state["at"].as_str().unwrap_or("").to_string() };
        let first_new = utts.iter().position(|u| u.finalized_at.as_str() > done_at.as_str());
        let Some(first_new) = first_new else {
            return Ok(json!({"fixed": 0, "batch": null}));
        };
        let from = first_new.saturating_sub(CONTEXT_BEFORE);
        let send: Vec<&Utterance> = utts[from..].iter().take(SEND_MAX).collect();
        let max_at = send.iter().map(|u| u.finalized_at.clone()).max().unwrap_or_default();
        let body = json!({
            "terms": vocab,
            "utterances": send.iter().map(|u| json!({"id": u.id, "text": u.text})).collect::<Vec<_>>(),
            "learned": learned.iter().rev().take(60).map(|l| json!({"from": l.from, "to": l.to})).collect::<Vec<_>>(),
        });
        let r = c.post_ai("/v1/term-fix", &body, 180).await?;
        let fixes = r["fixes"].as_array().cloned().unwrap_or_default();
        let batch = clock::new_id();
        let now = clock::utc_now();
        let mut undo: Vec<Value> = vec![];
        let mut pairs: Vec<LearnedFix> = vec![];
        for f in &fixes {
            let (Some(id), Some(from), Some(to)) = (f["id"].as_str(), f["from"].as_str(), f["to"].as_str()) else { continue };
            if from.is_empty() || from == to || !vocab.iter().any(|v| v == to) {
                continue;
            }
            let Ok(Some(u)) = self.db.utterance(id) else { continue };
            if u.meeting_id != meeting_id || !u.text.contains(from) {
                continue;
            }
            let after = u.text.replace(from, to);
            if after == u.text {
                continue;
            }
            let saved = self.db.edit_utterance(id, &after, &now)?;
            self.sink.emit("utterance", serde_json::to_value(&saved)?);
            undo.push(json!({"batch": batch, "id": id, "before": u.text, "after": after, "from": from, "to": to, "at": now}));
            if !pairs.iter().any(|p| p.from == from) {
                pairs.push(LearnedFix { from: from.to_string(), to: to.to_string() });
            }
        }
        // 見直した所まで覚える（次は増えた字幕だけ送る）
        let state = json!({"vocab": key, "at": max_at});
        let _ = self.put_extra(meeting_id, "termFix", state);
        if !undo.is_empty() {
            let mut list = extra.get("termFixes").and_then(Value::as_array).cloned().unwrap_or_default();
            list.extend(undo.iter().cloned());
            if list.len() > UNDO_KEEP {
                list.drain(0..list.len() - UNDO_KEEP);
            }
            self.put_extra(meeting_id, "termFixes", Value::Array(list))?;
            self.learn_fixes(&pairs);
            self.sink.emit("terms_fixed", json!({"meetingId": meeting_id, "batch": batch, "count": undo.len(), "pairs": pairs.iter().map(|p| json!({"from": p.from, "to": p.to})).collect::<Vec<_>>()}));
            self.sync_kick.notify_one();
            crate::alog!("term fix: {meeting_id} {} fixes", undo.len());
        }
        Ok(json!({"fixed": undo.len(), "batch": if undo.is_empty() { Value::Null } else { json!(batch) }}))
    }

    fn learn_fixes(&self, pairs: &[LearnedFix]) {
        if pairs.is_empty() {
            return;
        }
        let mut s = self.get_settings();
        for p in pairs {
            s.learned_fixes.retain(|l| l.from != p.from);
            s.learned_fixes.push(p.clone());
        }
        if s.learned_fixes.len() > LEARN_MAX {
            let n = s.learned_fixes.len() - LEARN_MAX;
            s.learned_fixes.drain(0..n);
        }
        self.write_settings_quiet(s);
    }

    /// 直した所を元に戻す。batch を指定すればその回だけ、なければこの会議の全部。戻した組は覚えるのもやめる
    pub fn undo_term_fixes(self: &Arc<Self>, meeting_id: &str, batch: Option<&str>) -> Result<usize> {
        let extra = self.db.meeting_extra(meeting_id).ok().and_then(|(e, _)| e).unwrap_or_default();
        let list = extra.get("termFixes").and_then(Value::as_array).cloned().unwrap_or_default();
        let (target, keep): (Vec<Value>, Vec<Value>) = list.into_iter().partition(|x| batch.is_none_or(|b| x["batch"].as_str() == Some(b)));
        let now = clock::utc_now();
        let mut n = 0;
        let mut forget: Vec<String> = vec![];
        for x in target.iter().rev() {
            let (Some(id), Some(before), Some(after)) = (x["id"].as_str(), x["before"].as_str(), x["after"].as_str()) else { continue };
            if let Some(f) = x["from"].as_str() {
                forget.push(f.to_string());
            }
            let Ok(Some(u)) = self.db.utterance(id) else { continue };
            // その後に手で直した字幕は戻さない
            if u.text != after {
                continue;
            }
            let saved = self.db.edit_utterance(id, before, &now)?;
            self.sink.emit("utterance", serde_json::to_value(&saved)?);
            n += 1;
        }
        self.put_extra(meeting_id, "termFixes", Value::Array(keep))?;
        if !forget.is_empty() {
            let mut s = self.get_settings();
            s.learned_fixes.retain(|l| !forget.contains(&l.from));
            self.write_settings_quiet(s);
        }
        self.sync_kick.notify_one();
        Ok(n)
    }

    /// 設定を画面を通さずに書く（覚えた組など）
    fn write_settings_quiet(&self, s: Settings) {
        *self.settings.write().unwrap() = s.clone();
        let tmp = self.data_dir.join("settings.json.part");
        if let Ok(b) = serde_json::to_vec_pretty(&s) {
            if std::fs::write(&tmp, b).is_ok() {
                let _ = std::fs::rename(&tmp, self.data_dir.join("settings.json"));
            }
        }
    }

    /// 記録中の会議を 1 分ごとに見直す（新しい字幕があり、単語登録があるとき）
    pub(super) async fn term_fix_tick(self: &Arc<Self>) {
        if self.settings.read().unwrap().vocabulary.is_empty() || self.bot_client().is_err() {
            return;
        }
        let Some(id) = self.active_meeting() else { return };
        if let Err(e) = self.fix_meeting_terms(&id, false).await {
            crate::alog!("term fix tick: {e:#}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn learned_pairs_apply_only_for_registered_words() {
        let learned = vec![LearnedFix { from: "手当る".into(), to: "テアトル".into() }, LearnedFix { from: "ふぁねる".into(), to: "ミライ".into() }];
        let vocab = vec!["テアトル".to_string()];
        assert_eq!(apply_learned("手当るさんとふぁねるの件", &learned, &vocab), "テアトルさんとふぁねるの件");
        assert_eq!(apply_learned("手当の話", &learned, &vocab), "手当の話");
        assert_eq!(vocab_key(&["b".into(), "a".into()]), vocab_key(&["a".into(), "b".into()]));
    }
}
