// 検索で使う文字の正規化。全角と半角（ＡＩ と AI）、カタカナとひらがな、大文字と小文字を同じに扱う。
// アプリ（app/core/src/search.rs・app/ui/src/searchText.ts）と同じ規則にする。

/** 比べるための形：NFKC → 小文字 → カタカナをひらがなに → 空白を 1 つにまとめる */
export function norm(s: string): string {
  let out = "";
  for (const x of s.normalize("NFKC").toLowerCase()) {
    const n = x.codePointAt(0)!;
    out += (n >= 0x30a1 && n <= 0x30f6) || n === 0x30fd || n === 0x30fe ? String.fromCodePoint(n - 0x60) : x;
  }
  return out.replace(/\s+/gu, " ").trim();
}

/** 検索の言葉を空白（全角の空白も）で分ける。どの言葉も含むものだけを出す */
export function terms(q: string): string[] {
  return [...new Set(norm(q).split(" ").filter(Boolean))];
}
