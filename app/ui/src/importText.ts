// 17.90 ほかの道具の文字起こしを読む：SRT・WebVTT・時刻つきの文（Zoom・Teams・Meet・myrec の書き出し）・ただの文
export interface ImportLine { startMs: number; endMs: number; text: string; speaker: string | null }
export interface ParsedTranscript {
  lines: ImportLine[];
  /** 時刻が書いてあったか。なければ、話す速さから見当を付けた時刻 */
  timed: boolean;
  /** 会議の中の経過ではなく「14:02:40」のような時計の時刻だったときの、会議の始まり（最初の時刻の分まで。その日の 0 時からの ms） */
  clockStartMs: number | null;
  speakers: string[];
}

const NAME = /^([^：:。、！？!?「」\n]{1,30}?)\s*[：:]\s*(\S[\s\S]*)$/;
/** 発言ではない行：中断の印と、myrec の Markdown の見出し */
const BREAK = /^(\*?（中断 .*）\*?|#{1,6}\s.*|- (日時|会議 URL|記録)：.*)$/;
const DAY = 86_400_000;

const hms = (h: string | undefined, m: string, s: string) => (Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s)) * 1000;
/** 行をつなぐ。英単語どうしのときだけ空ける */
const join = (a: string, b: string) => (!a ? b : !b ? a : /[\x21-\x7e]$/.test(a) && /^[\x21-\x7e]/.test(b) ? `${a} ${b}` : a + b);
/** 話すのにかかる長さの見当（1 秒に 7 文字ほど） */
const guess = (text: string) => Math.max(1500, [...text].length * 150);

function splitName(text: string): [string | null, string] {
  const m = NAME.exec(text);
  if (!m || /^https?$/i.test(m[1]) || /^[\d\s.]+$/.test(m[1])) return [null, text];
  return [m[1].trim(), m[2].trim()];
}

function cues(rows: string[]): ImportLine[] {
  const re = /^\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;
  const out: ImportLine[] = [];
  for (let i = 0; i < rows.length; i++) {
    const m = re.exec(rows[i]);
    if (!m) continue;
    const startMs = hms(m[1], m[2], m[3]) + Number(m[4].padEnd(3, "0"));
    const endMs = hms(m[5], m[6], m[7]) + Number(m[8].padEnd(3, "0"));
    let text = "";
    let speaker: string | null = null;
    for (i++; i < rows.length && rows[i].trim() && !re.test(rows[i]); i++) {
      speaker ??= /<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(rows[i])?.[1].trim() ?? null;
      text = join(text, rows[i].replace(/<[^>]*>/g, "").trim());
    }
    if (i < rows.length && re.test(rows[i])) i--;
    if (text) out.push({ startMs, endMs: Math.max(endMs, startMs + 1), text: unescape(text), speaker });
  }
  return out;
}
const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");

interface Stamped { ms: number; two: boolean; name: string | null; text: string }

function stamped(rows: string[]): Stamped[] {
  const T = String.raw`[\[(（]?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:[.,]\d+)?[\])）]?`;
  const head = new RegExp(`^${T}(?=\\s|$|[^\\d:：])\\s*(.*)$`);
  const tail = new RegExp(`^([^。、！？!?]{1,40}?)\\s+${T}$`);
  const clean = rows.map((r) => r.replace(/\*\*/g, "").trim());
  const at = (h: string, m: string, s?: string) => ({ ms: s === undefined ? hms(undefined, h, m) : hms(h, m, s), two: s === undefined });
  const out: Stamped[] = [];
  let cur: Stamped | null = null;
  clean.forEach((row, i) => {
    if (!row || BREAK.test(row)) return;
    const h = head.exec(row);
    const t = h ? null : tail.exec(row);
    if (h) {
      const rest = h[4].replace(/^[-–—・:：]\s*/, "");
      const next = clean.slice(i + 1).find(Boolean);
      // 「00:12 山田」の次の行が本文：短くて句読点がなく、次の行に時刻がない
      const nameOnly = !!rest && [...rest].length <= 30 && !/[。、！？!?：:]/.test(rest) && !!clean[i + 1] && !!next && !head.test(next) && !tail.test(next) && !BREAK.test(next);
      out.push((cur = { ...at(h[1], h[2], h[3]), name: nameOnly ? rest : null, text: nameOnly ? "" : rest }));
    } else if (t) out.push((cur = { ...at(t[2], t[3], t[4]), name: t[1].replace(/[：:]$/, "").trim(), text: "" }));
    else if (cur) cur.text = join(cur.text, row);
  });
  return out.filter((x) => x.text);
}

export function parseTranscript(raw: string): ParsedTranscript {
  const rows = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  let lines = cues(rows);
  let timed = lines.length > 0;
  let clockStartMs: number | null = null;
  if (!timed) {
    const st = stamped(rows);
    // 本文にたまたま時刻が 1 つあるだけのものは、時刻つきとみなさない
    if (st.length >= 2 || (st.length === 1 && rows.filter((r) => r.trim()).length <= 2)) {
      timed = true;
      const allTwo = st.every((x) => x.two);
      // 「14:02」だけの形：5 分より後から始まる文字起こしはまずないので、時:分とみなす
      const hourMin = allTwo && st[0].ms >= 5 * 60_000 && st.every((x) => x.ms < 24 * 60_000);
      const ms = st.map((x) => (hourMin ? x.ms * 60 : x.ms));
      const clock = hourMin || (!allTwo && ms[0] >= 3_600_000 && ms[0] < DAY);
      const base = clock ? ms[0] - (ms[0] % 60_000) : 0; // 会議の始まりは分までで持つ
      if (clock) clockStartMs = base;
      let day = 0;
      let prev = ms[0];
      lines = st.map((x, i) => {
        if (clock && ms[i] + day < prev - DAY / 2) day += DAY; // 日付をまたいだ
        prev = ms[i] + day;
        return { startMs: prev - base, endMs: 0, text: x.text, speaker: x.name };
      });
      // 同じ「14:02」が続くときは、重ならないようにずらす
      for (let i = 1; i < lines.length; i++) if (hourMin && lines[i].startMs <= lines[i - 1].startMs) lines[i].startMs = lines[i - 1].startMs + 1000;
      lines.sort((a, b) => a.startMs - b.startMs);
    } else {
      let t = 0;
      lines = rows.map((r) => r.trim()).filter((r) => r && !BREAK.test(r)).map((text) => {
        const startMs = t;
        t += guess(text);
        return { startMs, endMs: t, text, speaker: null };
      });
    }
  }
  // 「名前：本文」。時刻つきでほとんどの行にあれば名前。そうでなければ、1 度しか出ない「結論：…」のような文は名前とみなさない
  const count = new Map<string, number>();
  const split = lines.map((l) => (l.speaker ? null : splitName(l.text)));
  for (const s of split) if (s?.[0]) count.set(s[0], (count.get(s[0]) ?? 0) + 1);
  const named = split.filter((s) => s?.[0]).length;
  const known = new Set(lines.map((l) => l.speaker).filter(Boolean));
  lines = lines.map((l, i) => {
    const [name, text] = split[i] ?? [null, ""];
    return name && ((count.get(name) ?? 0) >= 2 || (timed ? named >= lines.length * 0.8 : count.size === lines.length) || known.has(name)) ? { ...l, speaker: name, text } : l;
  });
  // 終わりが書いていないものは、長さの見当から（次の発言には重ねない）
  lines.forEach((l, i) => {
    if (l.endMs) return;
    const next = lines[i + 1]?.startMs ?? Infinity;
    l.endMs = l.startMs + (next > l.startMs ? Math.min(guess(l.text), next - l.startMs) : guess(l.text));
  });
  return { lines, timed, clockStartMs, speakers: [...new Set(lines.map((l) => l.speaker).filter((x): x is string => !!x))] };
}
