// 字幕で頻出する数量だけを突き合わせる。言い換えを解釈できないときは訳を出さない。
const digits = "〇一二三四五六七八九";
const small: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };
const large: Record<string, number> = { 万: 1e4, 億: 1e8, 兆: 1e12 };
const scale: Record<string, number> = { thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };
const months = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const words = "zero one two three four five six seven eight nine ten eleven twelve".split(" ");

function quantity(raw: string): string {
  const text = raw.replace(/[〇一二三四五六七八九]/g, s => String(digits.indexOf(s)));
  if (!/[十百千万億兆]/.test(text)) return text.replace(/^0+(?=\d)/, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  // 混在表記（1万5千、2億3000万、1.2万）の小数点を整数演算で動かす。
  let result = 0n, group = 0n, current: bigint | null = null;
  const places = Math.max(0, ...Array.from(text.matchAll(/\.(\d+)/g), m => m[1].length));
  const factor = 10n ** BigInt(places);
  for (const [part] of text.matchAll(/\d+(?:\.\d+)?|[十百千万億兆]/g)) {
    if (large[part]) {
      result += (group + (current ?? (group ? 0n : factor))) * BigInt(large[part]);
      current = null;
      group = 0n;
    } else if (small[part]) {
      group += (current ?? factor) * BigInt(small[part]);
      current = null;
    } else {
      const [whole, fraction = ""] = part.split(".");
      current = BigInt(whole + fraction.padEnd(places, "0"));
    }
  }
  const value = result + group + (current ?? 0n);
  const frac = String(value % factor).padStart(places, "0").replace(/0+$/, "");
  return String(value / factor) + (frac ? "." + frac : "");
}

function values(raw: string) {
  const found: string[] = [];
  const add = (v: string) => { found.push(v); return " "; };
  const date = (y: string, m: string, d: string) => add(`date:${y || ""}-${Number(m)}-${Number(d)}`);
  const clock = (h: string, m: string, ampm: string) =>
    add(`time:${ampm ? Number(h) % 12 + (/^p|午後/.test(ampm) ? 12 : 0) : Number(h)}:${Number(m || 0)}`);
  const text = raw.normalize("NFKC").toLowerCase().replace(/−/g, "-")
    .replace(/(\d),(?=\d{3}(?!\d))/g, "$1")
    .replace(/(?:1|一)人(?:あたり|当たり|につき)|\bper person\b|\/person\b/g, " ")
    .replace(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/g, (_, y, m, d) => date(y, m, d))
    .replace(/\b(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})(?:\/(\d{4}))?\b/g, (_, y, m, d, year) => date(y || year, m, d))
    .replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?\b/g,
      (_, month, d, y) => date(y, String(months.indexOf(month) + 1), d))
    .replace(/(午前|午後)?(\d{1,2})時(?!間)(?:(\d{1,2})分|(半))?/g, (_, ampm, h, m, half) => clock(h, half ? "30" : m, ampm))
    .replace(/\b(\d{1,2}):(\d{2})(?:\s*([ap])\.?m\.?)?/g, (_, h, m, ampm) => clock(h, m, ampm))
    .replace(/\b(\d{1,2})\s*([ap])\.?m\.?\b/g, (_, h, ampm) => clock(h, "0", ampm))
    .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b(?=\s+(?:person|people|days?|weeks?|months?|years?|hours?|minutes?|percent|dollars?|yen|thousand|million|billion)\b)/g,
      word => String(words.indexOf(word)))
    .replace(/(\d+(?:\.\d+)?)\s+(thousand|million|billion|trillion)\b/g, (_, n, multiplier) => {
      const [a, b = ""] = n.split(".");
      const i = a.length + Math.log10(scale[multiplier]);
      const parts = (a + b).padEnd(i, "0");
      return parts.slice(0, i) + (parts.length > i ? "." + parts.slice(i) : "");
    })
    .replace(/[〇一二三四五六七八九十百千万億兆\d]+(?:\.\d+[万億兆]?)?/g, (word, index, s) => {
      // 「一緒」「一般」「一方」「万が一」などの熟語を数字として数えない。
      if (!/\d/.test(word) && !/^(?:円|ドル|人|社|名|件|月|日|年|週|時|分|秒|本|回|個|つ|割|%|台|倍)/.test(s.slice(index + word.length))) return word;
      return quantity(word);
    });

  const units: Record<string, string> = {
    "¥": "JPY", "円": "JPY", yen: "JPY", jpy: "JPY",
    "$": "USD", "ドル": "USD", "米ドル": "USD", usd: "USD", dollar: "USD", dollars: "USD",
    "€": "EUR", "ユーロ": "EUR", euro: "EUR", euros: "EUR", eur: "EUR",
    "%": "%", "パーセント": "%", percent: "%",
    "日": "day", day: "day", days: "day", "週": "week", week: "week", weeks: "week",
    "時間": "hour", hour: "hour", hours: "hour", "分": "minute", minute: "minute", minutes: "minute",
  };
  const numbers = /([+-]?)(?:(¥|\$|€|jpy|usd|eur) *)?(\d+(?:\.\d+)?) *(円|米?ドル|ユーロ|%|パーセント|日|週|時間|分|(?:yen|jpy|usd|dollars?|eur|euros?|percent|days?|weeks?|hours?|minutes?)\b)?/g;
  for (const [, sign, prefix, n, suffix] of text.matchAll(numbers)) {
    add(`${units[prefix] ?? units[suffix] ?? ""}:${sign === "-" ? "-" : ""}${quantity(n)}`);
  }
  return found.sort();
}

export function matchingNumbers(source: string, translated: string): boolean {
  return JSON.stringify(values(source)) === JSON.stringify(values(translated));
}
