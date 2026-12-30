export type CaptionStyle = { theme: "dark" | "light"; scale: "small" | "normal" | "large" };
export type CaptionRow = {
  rowKey: string;
  who: "A" | "B";
  from: "ja" | "en";
  ja: string;
  en: string;
  status: "pending" | "ok" | "error";
};
export type CaptionFrame = CaptionStyle & {
  epoch: number;
  sequence: number;
  state: "ready" | "live" | "hidden" | "ended";
  rows: CaptionRow[];
};

export function newerFrame(prev: CaptionFrame | undefined, next: CaptionFrame) {
  return Number.isSafeInteger(next.epoch) && Number.isSafeInteger(next.sequence) &&
    (!prev || next.epoch > prev.epoch || (next.epoch === prev.epoch && next.sequence > prev.sequence));
}

// 金額・日付・時刻・人数は単位まで同じ行に収める。改行をまたいではまとめない。
const unit = /(?:[0-9０-９]{1,4}年)?[0-9０-９]{1,2}月[0-9０-９]{1,2}日|(?:January|February|March|April|May|June|July|August|September|October|November|December) [0-9]{1,2}(?:, [0-9]{4})?|[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}|(?:午前|午後)?[0-9０-９]{1,2}[:：][0-9０-９]{2}(?: [ap]\.m\.)?|(?:月額|年額|午後|午前)?[¥$€￥]?[0-9０-９]+(?:[,，.][0-9０-９]+)*(?:万円|億円|円|人目|名|人|日|件|時|%|％|週間| users?| people| weeks?)?/giu;
export function captionParts(text: string) {
  const parts: { text: string; unit: boolean }[] = [];
  let start = 0;
  for (const m of text.matchAll(unit)) {
    const i = m.index!;
    if (start < i) parts.push({ text: text.slice(start, i), unit: false });
    parts.push({ text: m[0], unit: true });
    start = i + m[0].length;
  }
  if (start < text.length) parts.push({ text: text.slice(start), unit: false });
  return parts;
}

// 16pxでも一組が収まらない場合だけ使う。文末、節、空白の順に中央に近い
// 境界を選ぶ。前後を連結すれば改行を含め元に戻る。金額や日付の途中では切らない。
export function splitCaption(text: string): [string, string] {
  const chunks = captionParts(text).flatMap((part) => part.unit ? [part.text] : [...part.text]);
  if (chunks.length < 2) return [text, ""];
  const middle = chunks.length / 2;
  let cut = Math.floor(middle);
  let best = Number.POSITIVE_INFINITY;
  for (let i = Math.ceil(middle / 2); i <= Math.floor(middle * 1.5); i++) {
    const char = chunks[i - 1];
    const rank = /[。！？.!?\n]/u.test(char) ? 0 : /[、，,;；]/u.test(char) ? 1 : /\s/u.test(char) ? 2 : 3;
    const score = rank * chunks.length + Math.abs(i - middle);
    if (score < best) { best = score; cut = i; }
  }
  return [chunks.slice(0, cut).join(""), chunks.slice(cut).join("")];
}
