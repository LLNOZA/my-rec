// 17.84 メモのリッチテキスト：保存は Markdown の文字のまま（AI・MCP・検索・iPhone が、これまでどおり文として読めるように）。
// 編集に使う形（ProseMirror の JSON）との行き来を、ここだけで行う。
// 決まり：1 行＝1 段落。書式のない昔のメモは、開いても直しても、行も空行もそのまま残る。
// Markdown で表せない書式は、文字を残して書式だけを落とす（記号が文に混ざらないように）。

export type NMark = { type: string; attrs?: Record<string, unknown> };
export type NNode = { type: string; attrs?: Record<string, unknown>; content?: NNode[]; text?: string; marks?: NMark[] };

// ---------------------------------------------------------------- 行の中

/** 「\」を付けると記号として読まない文字 */
const ESCAPABLE = "*~`[]_#>+-.)";
const HREF = /^(?:https?:\/\/|mailto:|tel:)(?:[^\s()]|\([^\s()]*\))+$/i;
const LINK = /^\[((?:\\.|[^[\]\\])+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)/;
const BARE_URL = /^https?:\/\/[^\s<>\\"'`「」『』、。，（）【】]+/i;
const ORDER = ["bold", "italic", "strike", "link", "code"];
const EMPHASIS = ["bold", "italic", "strike"];
const wordy = (c: string | undefined) => !!c && /[A-Za-z0-9*]/.test(c);

function bareUrl(s: string): string | null {
  let u = BARE_URL.exec(s)?.[0].replace(/[.,;:!?*~\]]+$/, "") ?? "";
  // 「(https://…)」の閉じかっこは URL に入れない（URL の中で開いたものは残す）
  while (u.endsWith(")") && u.split(")").length > u.split("(").length) u = u.slice(0, -1);
  return /^https?:\/\/./i.test(u) ? u : null;
}

function cleanHref(href: unknown): string | null {
  const h = String(href ?? "").trim().replace(/\s/g, "%20");
  if (HREF.test(h)) return h;
  const e = h.replace(/\(/g, "%28").replace(/\)/g, "%29");
  return HREF.test(e) ? e : null;
}

/** 閉じる記号の位置。中が空・端が空白のものは記号とみなさない */
function closing(s: string, from: number, mark: string): number {
  if (!s[from] || /\s/.test(s[from])) return -1;
  for (let j = from; j <= s.length - mark.length; j++) {
    if (s[j] === "\\" && ESCAPABLE.includes(s[j + 1] ?? " ")) {
      j++;
      continue;
    }
    if (!s.startsWith(mark, j)) continue;
    if (mark === "*") {
      // 太字の「**」は飛ばす
      if (s[j + 1] === "*") {
        let n = j;
        while (s[n] === "*") n++;
        if (n - j === 2) {
          j++;
          continue;
        }
        j = n - 1;
      }
    } else while (mark === "**" && s[j + 2] === "*") j++;
    if (j > from && !/\s/.test(s[j - 1])) return /^\*+$/.test(s.slice(from, j)) ? -1 : j;
  }
  return -1;
}

export function parseInline(s: string, marks: NMark[] = []): NNode[] {
  const out: NNode[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push(marks.length ? { type: "text", text: buf, marks } : { type: "text", text: buf });
    buf = "";
  };
  const has = (t: string) => marks.some((m) => m.type === t);
  const nest = (inner: string, mark: NMark) => {
    flush();
    out.push(...parseInline(inner, [...marks, mark]));
  };
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c === "\\" && s[i + 1] && ESCAPABLE.includes(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "`") {
      const j = s.indexOf("`", i + 1);
      if (j > i + 1) {
        flush();
        out.push({ type: "text", text: s.slice(i + 1, j), marks: [{ type: "code" }] });
        i = j + 1;
        continue;
      }
    }
    const two = s.slice(i, i + 2);
    const type = two === "**" ? "bold" : two === "~~" ? "strike" : null;
    if (type && !has(type)) {
      const j = closing(s, i + 2, two);
      if (j > 0) {
        nest(s.slice(i + 2, j), { type });
        i = j + 2;
        continue;
      }
    }
    // 「3*4*5」のような式を斜体にしない
    if (c === "*" && s[i + 1] !== "*" && !has("italic") && !wordy(s[i - 1])) {
      const j = closing(s, i + 1, "*");
      if (j > 0 && !wordy(s[j + 1])) {
        nest(s.slice(i + 1, j), { type: "italic" });
        i = j + 1;
        continue;
      }
    }
    if (!has("link")) {
      const m = c === "[" ? LINK.exec(s.slice(i)) : null;
      const href = m && cleanHref(m[2]);
      if (m && href) {
        nest(m[1], { type: "link", attrs: { href } });
        i += m[0].length;
        continue;
      }
      const u = c === "h" || c === "H" ? bareUrl(s.slice(i)) : null;
      if (u) {
        flush();
        out.push({ type: "text", text: u, marks: [...marks, { type: "link", attrs: { href: u } }] });
        i += u.length;
        continue;
      }
    }
    buf += c;
    i++;
  }
  flush();
  return tidy(out, []);
}

const keyOf = (m: NMark) => (m.type === "link" ? `link ${m.attrs?.href}` : m.type);

/** 書式の並びをそろえ、同じ書式をつなぐ。太字などの端の空白は外に出し、文の中の URL はリンクにする */
function tidy(nodes: NNode[], drop: string[]): NNode[] {
  let text = "";
  const at: Map<string, NMark>[] = [];
  for (const n of nodes) {
    const t = (n.text ?? "").replace(/\n/g, " ");
    const ms = new Map<string, NMark>();
    for (const m of n.marks ?? []) {
      if (!ORDER.includes(m.type) || drop.includes(m.type)) continue;
      if (m.type !== "link") ms.set(m.type, { type: m.type });
      else {
        const href = cleanHref(m.attrs?.href);
        if (href) ms.set("link", { type: "link", attrs: { href } });
      }
    }
    if (ms.has("code")) for (const k of [...ms.keys()]) if (k !== "code") ms.delete(k);
    for (let i = 0; i < t.length; i++) at.push(new Map(ms));
    text += t;
  }
  for (const k of EMPHASIS)
    for (let i = 0; i < at.length; ) {
      if (!at[i].has(k)) {
        i++;
        continue;
      }
      let j = i;
      while (j < at.length && at[j].has(k)) j++;
      for (let a = i; a < j && /\s/.test(text[a]); a++) at[a].delete(k);
      for (let b = j - 1; b >= i && /\s/.test(text[b]); b--) at[b].delete(k);
      i = j;
    }
  for (let i = 0; i < text.length; i++) {
    if ((text[i] !== "h" && text[i] !== "H") || at[i].has("link") || at[i].has("code")) continue;
    const u = bareUrl(text.slice(i));
    if (!u || at.slice(i, i + u.length).some((m) => m.has("link") || m.has("code"))) continue;
    for (let j = i; j < i + u.length; j++) at[j].set("link", { type: "link", attrs: { href: u } });
    i += u.length - 1;
  }
  const out: NNode[] = [];
  let last = "";
  for (let i = 0; i < text.length; i++) {
    const ms = [...at[i].values()].sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type));
    const k = ms.map(keyOf).join("|");
    if (out.length && k === last) out[out.length - 1].text += text[i];
    else out.push(ms.length ? { type: "text", text: text[i], marks: ms } : { type: "text", text: text[i] });
    last = k;
  }
  return out;
}

function escapeText(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) out += ("*~`[]".includes(s[i]) || (s[i - 1] === "\\" && ESCAPABLE.includes(s[i])) ? "\\" : "") + s[i];
  return out;
}

const OPEN: Record<string, string> = { bold: "**", italic: "*", strike: "~~" };

function writeInline(nodes: NNode[], esc: boolean, bare: boolean): string {
  let out = "";
  for (let i = 0; i < nodes.length; ) {
    const ms = nodes[i].marks ?? [];
    if (!ms.length) {
      out += esc ? escapeText(nodes[i].text ?? "") : (nodes[i].text ?? "");
      i++;
      continue;
    }
    if (ms[0].type === "code") {
      out += `\`${nodes[i].text}\``;
      i++;
      continue;
    }
    // いちばん長く続く書式を外側にする
    let best = ms[0];
    let end = i;
    for (const m of ms) {
      let j = i;
      while (j < nodes.length && (nodes[j].marks ?? []).some((x) => keyOf(x) === keyOf(m))) j++;
      if (j > end) (best = m), (end = j);
    }
    const run = nodes.slice(i, end).map((n) => ({ ...n, marks: (n.marks ?? []).filter((x) => keyOf(x) !== keyOf(best)) }));
    if (best.type === "link") {
      const href = String(best.attrs?.href);
      const plain = run.length === 1 && !run[0].marks.length && run[0].text === href;
      out += plain && bare ? href : `[${writeInline(run, esc, bare)}](${href})`;
    } else out += OPEN[best.type] + writeInline(run, esc, bare) + OPEN[best.type];
    i = end;
  }
  return out;
}

export function serializeInline(nodes: NNode[]): string {
  // 書いたものを読み直して、同じになる書き方を選ぶ（いちばん素直な書き方から順に）
  for (const [esc, bare, drop] of [
    [false, true, []],
    [false, false, []],
    [true, true, []],
    [true, false, []],
    [true, true, ["italic"]],
    [true, true, ["italic", "code"]],
    [true, true, [...ORDER]],
  ] as [boolean, boolean, string[]][]) {
    const want = tidy(nodes, drop);
    const s = writeInline(want, esc, bare);
    if (JSON.stringify(parseInline(s)) === JSON.stringify(want)) return s;
  }
  return escapeText(nodes.map((n) => n.text ?? "").join("").replace(/\n/g, " "));
}

// ---------------------------------------------------------------- 行

const HEADING = /^(#{1,6})[ \t]+(.*)$/;
const RULE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const ITEM = /^([ \t]*)(?:[-*+]|(\d{1,3})[.)])[ \t]+(?:\[( |x|X)\](?:[ \t]+|$))?(.*)$/;
const FENCE = /^```([\w+-]*)[ \t]*$/;
const width = (s: string) => s.replace(/\t/g, "    ").length;
const block = (type: string, content: NNode[], attrs?: Record<string, unknown>): NNode => ({ type, ...(attrs ? { attrs } : {}), ...(content.length ? { content } : {}) });

function parseBlocks(lines: string[], inline: (s: string) => NNode[] = parseInline): NNode[] {
  const out: NNode[] = [];
  let stack: { indent: number; list: NNode; into: NNode[] }[] = [];
  const itemOf = (l: NNode) => l.content![l.content!.length - 1];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;
    if ((m = FENCE.exec(line))) {
      const end = lines.findIndex((l, j) => j > i && /^```[ \t]*$/.test(l));
      if (end > 0) {
        const code = lines.slice(i + 1, end).join("\n");
        out.push(block("codeBlock", code ? [{ type: "text", text: code }] : [], { language: m[1] || null }));
        stack = [];
        i = end;
        continue;
      }
    }
    if (RULE.test(line)) {
      out.push({ type: "horizontalRule" });
      stack = [];
      continue;
    }
    if ((m = HEADING.exec(line))) {
      out.push(block("heading", inline(m[2]), { level: m[1].length }));
      stack = [];
      continue;
    }
    if (line.startsWith(">")) {
      const inner: string[] = [];
      while (i < lines.length && lines[i].startsWith(">")) inner.push(lines[i++].replace(/^> ?/, ""));
      i--;
      out.push(block("blockquote", parseBlocks(inner, inline)));
      stack = [];
      continue;
    }
    if ((m = ITEM.exec(line))) {
      const w = width(m[1]);
      const type = m[3] !== undefined ? "taskList" : m[2] ? "orderedList" : "bulletList";
      while (stack.length > 1 && w < stack[stack.length - 1].indent) stack.pop();
      let top = stack[stack.length - 1];
      if (top && w >= top.indent + 2) stack.push((top = { indent: w, list: block("", []), into: itemOf(top.list).content! }));
      else if (!top) stack.push((top = { indent: w, list: block("", []), into: out }));
      top.indent = Math.min(top.indent, w);
      const prev = top.into[top.into.length - 1];
      if (top.list.type !== type && prev?.type === type) top.list = prev;
      if (top.list.type !== type) {
        top.list = { type, ...(m[2] ? { attrs: { start: Number(m[2]) } } : {}), content: [] };
        top.into.push(top.list);
      }
      const p = block("paragraph", inline(m[4]));
      top.list.content!.push(type === "taskList" ? { type: "taskItem", attrs: { checked: m[3].trim() !== "" }, content: [p] } : { type: "listItem", content: [p] });
      continue;
    }
    // 箇条書きの続きの行（字下げした、記号のない行）
    if (stack.length && (m = /^(?: {2,}|\t)[ \t]*(.*)$/.exec(line))) {
      const p = itemOf(stack[stack.length - 1].list).content![0];
      (p.content ??= []).push({ type: "hardBreak" }, ...inline(m[1]));
      continue;
    }
    stack = [];
    out.push(block("paragraph", inline(line)));
  }
  return out;
}

/** 保存してある文 → 編集に使う形 */
export function notesToDoc(md: string): NNode {
  return { type: "doc", content: parseBlocks((md ?? "").replace(/\r\n?/g, "\n").split("\n")) };
}

// 予定・会議の準備欄だけで使う。参照にはファイル名や URL を含めない。
const PREP_IMAGE = /!\[画像\]\(myrec-prep:([A-Za-z0-9_-]{8,40})\)/g;

export function stripPrepImages(md: string, id?: string): string {
  return md.replace(PREP_IMAGE, (ref, found) => id === undefined || id === found ? "" : ref);
}

function prepInline(s: string): NNode[] {
  if (!s.includes("![画像]")) return parseInline(s);
  // 画像の前後は別々に読む。直前の URL に画像の記法が取り込まれないようにする。
  return s.split(PREP_IMAGE).flatMap((part, i): NNode[] =>
    i % 2 ? [{ type: "prepImage", attrs: { id: part } }] : parseInline(part)
  );
}

export function prepNotesToDoc(md: string): NNode {
  return { type: "doc", content: parseBlocks((md ?? "").replace(/\r\n?/g, "\n").split("\n"), prepInline) };
}

/** ただの段落が、見出しや箇条書きに化けないようにする */
function guardLine(s: string): string {
  if (HEADING.test(s) || s.startsWith(">") || s.startsWith("```")) return `\\${s}`;
  if (RULE.test(s)) return s.replace(/^[ \t]*/, "$&\\");
  if (ITEM.test(s)) return s.replace(/^([ \t]*)(?:(\d{1,3})(?=[.)])|(?=[-*+]))/, (_, sp: string, n?: string) => `${sp}${n ?? ""}\\`);
  return s;
}

/** 段落の中身を行に分ける（改行は別の行） */
function linesOf(n: NNode, prep = false): string[] {
  const rows: string[] = [];
  let current = "";
  let run: NNode[] = [];
  for (const c of n.content ?? []) {
    if (c.type === "text") run.push(c);
    else if (c.type === "hardBreak") {
      rows.push(current + serializeInline(run));
      current = "";
      run = [];
    } else if (prep && c.type === "prepImage") {
      const id = c.attrs?.id;
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{8,40}$/.test(id)) continue;
      current += serializeInline(run) + "![画像](myrec-prep:" + id + ")";
      run = [];
    }
  }
  rows.push(current + serializeInline(run));
  return rows;
}

type LineWriter = (n: NNode) => string[];
function writeList(list: NNode, indent: string, lines: LineWriter): string[] {
  const out: string[] = [];
  const start = list.type === "orderedList" ? Number(list.attrs?.start ?? 1) || 1 : 0;
  (list.content ?? []).forEach((item, k) => {
    const mark = start ? `${start + k}. ` : item.type === "taskItem" ? `- [${item.attrs?.checked ? "x" : " "}] ` : "- ";
    const pad = indent + (start ? " ".repeat(mark.length) : "  ");
    let first = true;
    for (const c of item.content ?? []) {
      if (/List$/.test(c.type)) {
        if (first) out.push(indent + mark);
        out.push(...writeList(c, pad, lines));
      } else
        for (const l of c.type === "codeBlock" ? (c.content?.[0]?.text ?? "").split("\n") : c.type === "blockquote" ? (c.content ?? []).flatMap(lines) : lines(c)) {
          out.push(first ? indent + mark + (mark === "- " ? l.replace(/^\[(?=[ xX]\](?:[ \t]|$))/, "\\[") : l) : pad + guardLine(l));
          first = false;
        }
      first = false;
    }
    if (first) out.push(indent + mark);
  });
  return out;
}

function writeBlocks(nodes: NNode[], lines: LineWriter): string[] {
  return nodes.flatMap((n) => {
    if (/List$/.test(n.type)) return writeList(n, "", lines);
    if (n.type === "heading") return [`${"#".repeat(Number(n.attrs?.level ?? 1))} ${lines(n).join(" ")}`];
    if (n.type === "horizontalRule") return ["---"];
    if (n.type === "blockquote") return writeBlocks(n.content ?? [], lines).map((l) => `> ${l}`);
    if (n.type === "codeBlock") return [`\`\`\`${n.attrs?.language ?? ""}`, ...(n.content?.[0]?.text ?? "").split("\n").map((l) => (/^```/.test(l) ? ` ${l}` : l)), "```"];
    return lines(n).map(guardLine);
  });
}

/** 編集した形 → 保存する文 */
export function docToNotes(doc: NNode): string {
  return writeBlocks(doc.content ?? [], (n) => linesOf(n)).join("\n");
}

export function prepDocToNotes(doc: NNode): string {
  return writeBlocks(doc.content ?? [], (n) => linesOf(n, true)).join("\n");
}

/** 1 行の Markdown を、貼り付け先に合わせた文にする（Slack の太字は *、メールは記号なし） */
export function inlineToText(md: string, bold = "", strike = ""): string {
  return parseInline(md)
    .map((n) => {
      const ms = n.marks ?? [];
      const href = ms.find((m) => m.type === "link")?.attrs?.href;
      let t = n.text ?? "";
      if (href && href !== t) t = `${t}（${href}）`;
      if (ms.some((m) => m.type === "strike")) t = strike + t + strike;
      if (ms.some((m) => m.type === "bold")) t = bold + t + bold;
      return t;
    })
    .join("");
}
