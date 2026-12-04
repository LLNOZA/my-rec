//! 回り込みの判定（設計書 4.3 の2）。
//! 「自分」の発言と、時間が重なる「ブラウザ音声」の発言の文字列が 80% 以上似ていたら、
//! 「自分」の方を回り込みとして非表示にする。

pub const THRESHOLD: f64 = 0.8;
pub const MARGIN_MS: i64 = 1500;

fn normalize(s: &str) -> Vec<char> {
    s.chars()
        .filter(|c| !c.is_whitespace() && !"、。，．,.？?！!「」『』（）()・…ー-".contains(*c))
        .collect()
}

fn levenshtein(a: &[char], b: &[char]) -> usize {
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut cur = vec![i + 1];
        for (j, cb) in b.iter().enumerate() {
            cur.push((prev[j + 1] + 1).min(cur[j] + 1).min(prev[j] + usize::from(ca != cb)));
        }
        prev = cur;
    }
    prev[b.len()]
}

/// 0〜1。1 が完全一致。短い方が長い方に含まれる場合も高くなるよう、部分一致も見る
pub fn similarity(a: &str, b: &str) -> f64 {
    let a = normalize(a);
    let b = normalize(b);
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let full = 1.0 - levenshtein(&a, &b) as f64 / a.len().max(b.len()) as f64;
    // 回り込みは相手の発言の一部だけが入ることが多い：短い方を長い方の中で探す
    let (short, long) = if a.len() <= b.len() { (&a, &b) } else { (&b, &a) };
    if short.len() < 4 {
        return full;
    }
    let mut best = full;
    if long.len() > short.len() {
        for start in 0..=(long.len() - short.len()) {
            let window = &long[start..start + short.len()];
            let s = 1.0 - levenshtein(short, window) as f64 / short.len() as f64;
            if s > best {
                best = s;
            }
        }
    }
    best
}

pub fn is_echo(me_text: &str, browser_text: &str) -> bool {
    similarity(me_text, browser_text) >= THRESHOLD
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identical_is_echo() {
        assert!(is_echo("では今週の進捗から順番にお願いします。", "では、今週の進捗から順番にお願いします"));
    }
    #[test]
    fn partial_echo() {
        assert!(is_echo("今週の進捗から順番に", "では今週の進捗から順番にお願いします。"));
    }
    #[test]
    fn slightly_misrecognized_echo() {
        assert!(is_echo("先週お話しした見積もりの件ですが金曜までに先方へ送る予定です", "先週お話した見積りの件ですが、金曜までに先方へ送る予定です。"));
    }
    #[test]
    fn different_is_not_echo() {
        assert!(!is_echo("私が一度見て水曜に共有します", "了解です。金額の確認は誰が見ますか。"));
        assert!(!is_echo("はい", "はいはい、わかりました。それでいきましょう"));
    }
}
