// 検索で使う文字の正規化。全角と半角（ＡＩ と AI）、カタカナとひらがな、大文字と小文字を同じに扱う。
// Mac 版（core/src/search.rs）・サーバー（server/src/searchText.ts）と同じ規則にする。

function foldChar(c: string): string {
  let out = "";
  for (const x of c.normalize("NFKC").toLowerCase()) {
    const n = x.codePointAt(0)!;
    out += (n >= 0x30a1 && n <= 0x30f6) || n === 0x30fd || n === 0x30fe ? String.fromCodePoint(n - 0x60) : x;
  }
  return out;
}

/** 比べるための形：NFKC → 小文字 → カタカナをひらがなに → 空白を 1 つにまとめる */
export function norm(s: string): string {
  return foldChar(s).replace(/\s+/gu, " ").trim();
}

/** 検索の言葉を空白（全角の空白も）で分ける。どの言葉も含むものだけを出す */
export function terms(q: string): string[] {
  return [...new Set(norm(q).split(" ").filter(Boolean))];
}

/** text の中で、言葉に一致する範囲（元の文字の位置）。強調表示に使う */
export function matchRanges(text: string, q: string): [number, number][] {
  const ts = terms(q);
  if (!ts.length) return [];
  // 1 文字ずつ正規化し、正規化した文字の位置 → 元の位置 の対応を持つ
  let folded = "";
  const at: number[] = [];
  const end: number[] = [];
  let i = 0;
  // 濁点・半濁点（半角の ﾞ ﾟ、結合文字）は前の文字とまとめて正規化する（ｸﾞ → ぐ）
  const units: string[] = [];
  for (const ch of text) {
    if (units.length && /[\uFF9E\uFF9F\u3099\u309A]/u.test(ch)) units[units.length - 1] += ch;
    else units.push(ch);
  }
  for (const ch of units) {
    const f = /\s/u.test(ch) ? " " : foldChar(ch);
    for (let k = 0; k < f.length; k++) {
      at.push(i);
      end.push(i + ch.length);
    }
    folded += f;
    i += ch.length;
  }
  const out: [number, number][] = [];
  for (const t of ts) {
    for (let p = folded.indexOf(t); p >= 0; p = folded.indexOf(t, p + t.length)) {
      // 終わりは、一致した最後の正規化文字が属する元の文字の終わり
      out.push([at[p], end[p + t.length - 1]]);
    }
  }
  out.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/** text がどれかの言葉を含むか（強調・「どこで一致したか」の表示用） */
export function hasAny(text: string, q: string): boolean {
  const n = norm(text);
  return terms(q).some((t) => n.includes(t));
}

/** text が、どの言葉も含むか（言葉がなければ true） */
export function matchesAll(text: string, ts: string[]): boolean {
  if (!ts.length) return true;
  const n = norm(text);
  return ts.every((t) => n.includes(t));
}
