// 回り込みの判定（core/src/echo.rs と同じ）。「自分」と時間が重なる「ブラウザ音声」が 80% 以上似ていたら、「自分」を隠す。
export const THRESHOLD = 0.8;
export const MARGIN_MS = 1500;

function normalize(s: string): string[] {
  return [...s].filter((c) => !/\s/.test(c) && !"、。，．,.？?！!「」『』（）()・…ー-".includes(c));
}

function levenshtein(a: string[], b: string[]): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const cur = [i + 1];
    for (let j = 0; j < b.length; j++) cur.push(Math.min(prev[j + 1] + 1, cur[j] + 1, prev[j] + (a[i] !== b[j] ? 1 : 0)));
    prev = cur;
  }
  return prev[b.length];
}

export function similarity(x: string, y: string): number {
  const a = normalize(x), b = normalize(y);
  if (!a.length || !b.length) return 0;
  let best = 1 - levenshtein(a, b) / Math.max(a.length, b.length);
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 4) return best;
  for (let s = 0; s + short.length <= long.length; s++) {
    const v = 1 - levenshtein(short, long.slice(s, s + short.length)) / short.length;
    if (v > best) best = v;
  }
  return best;
}

export const isEcho = (me: string, browser: string) => similarity(me, browser) >= THRESHOLD;
