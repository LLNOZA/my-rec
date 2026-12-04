//! 書き出し（設計書 11章）：テキスト、Markdown、SRT、WebVTT
use crate::model::*;

fn hms(ms: i64) -> String {
    let s = ms.max(0) / 1000;
    format!("{:02}:{:02}:{:02}", s / 3600, (s / 60) % 60, s % 60)
}
fn ts(ms: i64, sep: char) -> String {
    let ms = ms.max(0);
    format!("{}{}{:03}", hms(ms), sep, ms % 1000)
}

/// 会議の t0 からの ms を、実際の時刻（ローカル表示用の時:分:秒）にする
fn clock_time(meeting: &Meeting, ms: i64) -> String {
    match chrono::DateTime::parse_from_rfc3339(&meeting.started_at) {
        Ok(t0) => (t0.with_timezone(&chrono::Local) + chrono::Duration::milliseconds(ms)).format("%H:%M:%S").to_string(),
        Err(_) => hms(ms),
    }
}

/// 話者名があればそれを、なければ「自分」「ブラウザ音声」
fn who<'a>(d: &'a MeetingDetail, u: &'a Utterance) -> &'a str {
    d.speaker_names.get(&u.id).map(String::as_str).unwrap_or(u.speaker.label())
}

pub fn export(d: &MeetingDetail, format: &str) -> String {
    let visible: Vec<&Utterance> = d.utterances.iter().filter(|u| !u.hidden).collect();
    match format {
        "md" => {
            let mut s = format!("# {}\n\n", d.meeting.title);
            if let Ok(t0) = chrono::DateTime::parse_from_rfc3339(&d.meeting.started_at) {
                s += &format!("- 日時：{}\n", t0.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M"));
            }
            if let Some(u) = &d.meeting.meeting_url {
                s += &format!("- 会議 URL：{u}\n");
            }
            let mut kinds = vec![];
            if !d.utterances.is_empty() {
                kinds.push("字幕");
            }
            if d.bot.audio_path.is_some() {
                kinds.push("録音");
            }
            if !kinds.is_empty() {
                s += &format!("- 記録：{}\n", kinds.join("・"));
            }
            s += "\n## 発言\n\n";
            for line in timeline(d, &visible) {
                match line {
                    Line::U(u) => s += &format!("**[{}] {}**：{}\n\n", clock_time(&d.meeting, u.start_ms), who(d, u), u.text),
                    Line::G(g) => s += &format!("*（中断 {}–{}）*\n\n", clock_time(&d.meeting, g.start_ms), clock_time(&d.meeting, g.end_ms)),
                }
            }
            s
        }
        "srt" | "vtt" => {
            // 録音に合わせる：録音開始が会議内の何 ms かを引く
            let off = d.bot.recording_offset_ms.unwrap_or(0);
            let mut s = if format == "vtt" { String::from("WEBVTT\n\n") } else { String::new() };
            let mut n = 0;
            for u in &visible {
                let a = u.start_ms - off;
                let b = u.end_ms - off;
                if b <= 0 {
                    continue; // 録音前の発言は入れない
                }
                n += 1;
                let sep = if format == "vtt" { '.' } else { ',' };
                if format == "srt" {
                    s += &format!("{n}\n");
                }
                s += &format!("{} --> {}\n{}：{}\n\n", ts(a.max(0), sep), ts(b, sep), who(d, u), u.text);
            }
            s
        }
        _ => timeline(d, &visible)
            .into_iter()
            .map(|l| match l {
                Line::U(u) => format!("[{}] {}：{}\n", clock_time(&d.meeting, u.start_ms), who(d, u), u.text),
                Line::G(g) => format!("（中断 {}–{}）\n", clock_time(&d.meeting, g.start_ms), clock_time(&d.meeting, g.end_ms)),
            })
            .collect(),
    }
}

enum Line<'a> {
    U(&'a Utterance),
    G(&'a Gap),
}

/// 発言と中断を時刻順に並べる
fn timeline<'a>(d: &'a MeetingDetail, visible: &[&'a Utterance]) -> Vec<Line<'a>> {
    let mut v: Vec<(i64, Line<'a>)> = visible.iter().map(|u| (u.start_ms, Line::U(u))).collect();
    v.extend(d.gaps.iter().map(|g| (g.start_ms, Line::G(g))));
    v.sort_by_key(|(t, _)| *t);
    v.into_iter().map(|(_, l)| l).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn detail() -> MeetingDetail {
        let u = |id: &str, sp, a, b, t: &str, hidden| Utterance {
            id: id.into(),
            meeting_id: "m".into(),
            speaker: sp,
            start_ms: a,
            end_ms: b,
            text: t.into(),
            engine: "mac".into(),
            finalized_at: "2026-11-27T05:00:00Z".into(),
            revision: 0,
            hidden,
        };
        MeetingDetail {
            meeting: Meeting { id: "m".into(), title: "週次定例".into(), meeting_url: None, started_at: "2026-11-27T05:02:00Z".into(), ended_at: None, status: MeetingStatus::Ended },
            utterances: vec![
                u("1", Speaker::Me, 1000, 2500, "始めます。", false),
                u("2", Speaker::Browser, 130_000, 133_000, "よろしくお願いします。", false),
                u("3", Speaker::Me, 130_100, 132_000, "よろしくお願いします", true),
            ],
            runs: vec![],
            bot: BotSession { recording_offset_ms: Some(120_000), ..BotSession::none() },
            gaps: vec![],
            extra: None,
            speaker_names: Default::default(),
        }
    }
    #[test]
    fn txt_includes_interruption_in_order() {
        let mut d = detail();
        d.gaps.push(Gap { start_ms: 60_000, end_ms: 120_000 });
        let s = export(&d, "txt");
        let lines: Vec<&str> = s.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[1].starts_with("（中断 "), "{s}");
    }
    #[test]
    fn srt_is_aligned_to_recording_and_skips_hidden_and_before() {
        let s = export(&detail(), "srt");
        assert_eq!(s, "1\n00:00:10,000 --> 00:00:13,000\nブラウザ音声：よろしくお願いします。\n\n");
    }
    #[test]
    fn vtt_header() {
        assert!(export(&detail(), "vtt").starts_with("WEBVTT\n\n00:00:10.000 --> 00:00:13.000\n"));
    }
    #[test]
    fn txt_skips_hidden() {
        let s = export(&detail(), "txt");
        assert_eq!(s.lines().count(), 2);
        assert!(s.contains("自分：始めます。"));
    }
    #[test]
    fn md_has_title() {
        assert!(export(&detail(), "md").starts_with("# 週次定例\n"));
    }
}
