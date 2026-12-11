//! 検索で使う文字の正規化。全角と半角（ＡＩ と AI）、カタカナとひらがな、大文字と小文字を同じに扱う。
//! ブラウザ版（ui/src/searchText.ts）と同じ規則にする。

use unicode_normalization::UnicodeNormalization;

/// 比べるための形にする：NFKC → 小文字 → カタカナをひらがなに → 空白を 1 つにまとめる
pub fn norm(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut space = false;
    for c in s.nfkc().flat_map(char::to_lowercase) {
        if c.is_whitespace() {
            space = true;
            continue;
        }
        if space && !out.is_empty() {
            out.push(' ');
        }
        space = false;
        // ァ(30A1)〜ヶ(30F6) をひらがなへ。ヵ・ヶ（30F5・30F6）は ゕ・ゖ になる
        let c = match c as u32 {
            0x30A1..=0x30F6 => char::from_u32(c as u32 - 0x60).unwrap_or(c),
            0x30FD | 0x30FE => char::from_u32(c as u32 - 0x60).unwrap_or(c),
            _ => c,
        };
        out.push(c);
    }
    out
}

/// 検索の言葉を、空白（全角の空白も）で分ける。どの言葉も含む会議だけを出す
pub fn terms(q: &str) -> Vec<String> {
    let mut v: Vec<String> = norm(q).split(' ').filter(|t| !t.is_empty()).map(str::to_string).collect();
    v.dedup();
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn width_kana_and_case_are_folded() {
        assert_eq!(norm("ＡＩ"), "ai");
        assert_eq!(norm("ｱｲﾃｨｰ"), "あいてぃー");
        assert_eq!(norm("ミーティング"), "みーてぃんぐ");
        assert_eq!(norm("Google　Meet"), "google meet");
        assert_eq!(norm("  a \n b "), "a b");
    }
    #[test]
    fn terms_split_on_any_space() {
        assert_eq!(terms("A社　見積 "), vec!["a社", "見積"]);
        assert!(terms("   ").is_empty());
    }
}
