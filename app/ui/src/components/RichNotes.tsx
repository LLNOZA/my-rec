// 17.57 予定の説明（メモ欄）をリッチテキストで書く：太字・斜体・下線・箇条書き・番号・文字のリンク。
// Google の予定の説明は HTML のまま置く（Google カレンダーと同じ書式）。Mac の「カレンダー」の予定は文字しか持てないので、
// 書式は付けられず、文字のリンクは「文字 (URL)」にして置く。どちらも URL はリンクとして出す。
import { useEffect, useLayoutEffect, useRef, useState } from "react";

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'「」、。（）]+[^\s<>"'「」、。（）.,;:!?)\]]/gi;
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string) => esc(s).replace(/"/g, "&quot;");

/** 開いてよいリンク先（http・https・mailto・tel）。www. で始まるものは https を付ける */
export function safeLink(href: string | null | undefined): string | null {
  const h = (href ?? "").trim();
  if (/^www\./i.test(h)) return `https://${h}`;
  return /^(https?:\/\/|mailto:|tel:)/i.test(h) ? h : null;
}

const TAGS: Record<string, string> = { B: "b", STRONG: "b", I: "i", EM: "i", U: "u", S: "s", STRIKE: "s", DEL: "s", UL: "ul", OL: "ol", LI: "li" };
const BLOCK = /^(DIV|P|H[1-6]|BLOCKQUOTE|PRE|TR|SECTION|ARTICLE|HEADER|FOOTER)$/;
const SKIP = /^(SCRIPT|STYLE|HEAD|TITLE|META|LINK|NOSCRIPT|TEMPLATE|IFRAME|OBJECT|EMBED|svg)$/i;

function walk(node: Node, out: { s: string }) {
  node.childNodes.forEach((c) => {
    if (c.nodeType === Node.TEXT_NODE) {
      out.s += esc((c.textContent ?? "").replace(/\u00a0/g, " "));
      return;
    }
    if (c.nodeType !== Node.ELEMENT_NODE) return;
    const el = c as Element;
    const tag = el.tagName.toUpperCase();
    if (SKIP.test(tag)) return;
    if (tag === "BR") {
      out.s += "<br>";
      return;
    }
    if (tag === "A") {
      const href = safeLink(el.getAttribute("href"));
      const inner = { s: "" };
      walk(el, inner);
      out.s += href && inner.s ? `<a href="${escAttr(href)}">${inner.s}</a>` : inner.s;
      return;
    }
    const t = TAGS[tag];
    if (t) {
      const inner = { s: "" };
      walk(el, inner);
      if (inner.s || t === "li") out.s += `<${t}>${inner.s}</${t}>`;
      return;
    }
    if (BLOCK.test(tag)) {
      // 行を分ける（Enter で入る <div> も同じ）。前に文字があれば、そこで改行する
      if (out.s && !/(<br>|<\/?(ul|ol|li)>)$/.test(out.s)) out.s += "<br>";
      const inner = { s: "" };
      walk(el, inner);
      out.s += inner.s;
      if (inner.s && !inner.s.endsWith("<br>")) out.s += "<br>";
      return;
    }
    walk(el, out); // span など：中身だけ
  });
}

/** 説明の HTML を、置いてよい形にそろえる（使ってよいタグだけ・リンクは安全な先だけ） */
export function sanitizeNotes(html: string): string {
  if (!html) return "";
  try {
    const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
    const out = { s: "" };
    walk(doc.body, out);
    return out.s.replace(/(<br>)+$/, "").replace(/^(<br>)+/, "");
  } catch {
    return esc(html.replace(/<[^>]+>/g, ""));
  }
}

const isHtml = (s: string) => /<\/?[a-z][^>]*>/i.test(s);

/** 文の中の URL をリンクにする（もうリンクになっている所はそのまま） */
export function linkifyHtml(html: string): string {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const texts: Text[] = [];
  const tw = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode(); n; n = tw.nextNode()) if (!(n.parentElement && n.parentElement.closest("a"))) texts.push(n as Text);
  for (const t of texts) {
    const v = t.textContent ?? "";
    URL_RE.lastIndex = 0;
    if (!URL_RE.test(v)) continue;
    URL_RE.lastIndex = 0;
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (let m = URL_RE.exec(v); m; m = URL_RE.exec(v)) {
      if (m.index > last) frag.appendChild(doc.createTextNode(v.slice(last, m.index)));
      const a = doc.createElement("a");
      a.setAttribute("href", safeLink(m[0]) ?? m[0]);
      a.textContent = m[0];
      frag.appendChild(a);
      last = m.index + m[0].length;
    }
    if (last < v.length) frag.appendChild(doc.createTextNode(v.slice(last)));
    t.replaceWith(frag);
  }
  return sanitizeNotes(doc.body.innerHTML);
}

/** 予定の説明（HTML でも文でも）を、編集に使う HTML にする */
export function notesToHtml(notes: string): string {
  const s = notes ?? "";
  const html = isHtml(s) ? s : esc(s).replace(/\r?\n/g, "<br>");
  return linkifyHtml(sanitizeNotes(html));
}

/** 編集した HTML を、Mac の予定に置く文にする（文字のリンクは「文字 (URL)」） */
export function notesToPlain(html: string): string {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  doc.body.querySelectorAll("a").forEach((a) => {
    const href = a.getAttribute("href") ?? "";
    const text = a.textContent ?? "";
    const same = text.trim() === href || `https://${text.trim()}` === href || href === `mailto:${text.trim()}`;
    a.replaceWith(doc.createTextNode(same || !href ? text : `${text} (${href})`));
  });
  doc.body.querySelectorAll("li").forEach((li) => li.prepend(doc.createTextNode("・")));
  const s = doc.body.innerHTML.replace(/<br\s*\/?>/gi, "\n").replace(/<(ul|ol)[^>]*>/gi, "\n").replace(/<\/(li|ul|ol)>/gi, "\n");
  const d2 = new DOMParser().parseFromString(`<body>${s}</body>`, "text/html");
  return (d2.body.textContent ?? "").replace(/\u00a0/g, " ").replace(/\n+(?=・)/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 画面のリンクは、新しい窓（ブラウザ）で開く */
function markLinks(root: HTMLElement) {
  root.querySelectorAll("a").forEach((a) => {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noreferrer");
    a.setAttribute("title", a.getAttribute("href") ?? "");
  });
}

type LinkEdit = { range: Range | null; anchor: HTMLAnchorElement | null; url: string; text: string };

export function RichNotes({ value, onChange, disabled, rich, placeholder }: { value: string; onChange: (html: string) => void; disabled?: boolean; rich: boolean; placeholder?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const emitted = useRef<string | null>(null);
  const [bubble, setBubble] = useState<{ a: HTMLAnchorElement; top: number; left: number } | null>(null);
  const [link, setLink] = useState<LinkEdit | null>(null);
  const linkRef = useRef(link);
  linkRef.current = link;
  const [focused, setFocused] = useState(false);
  // 外から値が変わったときだけ、中身を入れ直す（打っている途中は触らない：カーソルが飛ばないように）
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || value === emitted.current) return;
    el.innerHTML = value;
    markLinks(el);
    emitted.current = value;
  }, [value]);
  const emit = () => {
    const el = ref.current;
    if (!el) return;
    const html = sanitizeNotes(el.innerHTML);
    markLinks(el);
    if (html === emitted.current) return;
    emitted.current = html;
    onChange(html);
  };
  useEffect(() => {
    if (!bubble) return;
    const down = (x: MouseEvent) => {
      const t = x.target as HTMLElement;
      if (!t.closest(".rn-bubble") && t !== bubble.a && !bubble.a.contains(t)) setBubble(null);
    };
    document.addEventListener("mousedown", down);
    return () => document.removeEventListener("mousedown", down);
  }, [bubble]);
  const cmd = (c: string, v?: string) => {
    ref.current?.focus();
    document.execCommand(c, false, v);
    emit();
  };
  const openLinkEdit = (anchor: HTMLAnchorElement | null = null) => {
    const sel = window.getSelection();
    const range = sel && sel.rangeCount && ref.current?.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
    const a = anchor ?? ((range?.commonAncestorContainer as Element | null)?.parentElement?.closest?.("a") as HTMLAnchorElement | null) ?? null;
    setBubble(null);
    setLink({ range, anchor: a, url: a?.getAttribute("href") ?? "", text: a ? "" : (range?.toString() ?? "") });
  };
  const applyLink = () => {
    if (!link) return;
    const href = safeLink(link.url) ?? (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(link.url.trim()) ? `mailto:${link.url.trim()}` : safeLink(`https://${link.url.trim()}`));
    if (!href || !link.url.trim()) return setLink(null);
    const el = ref.current;
    if (!el) return;
    if (link.anchor && el.contains(link.anchor)) {
      link.anchor.setAttribute("href", href);
    } else {
      el.focus();
      const sel = window.getSelection();
      if (link.range) {
        sel?.removeAllRanges();
        sel?.addRange(link.range);
      } else {
        // 選んでいなければ、最後に足す
        const r = document.createRange();
        r.selectNodeContents(el);
        r.collapse(false);
        sel?.removeAllRanges();
        sel?.addRange(r);
      }
      if (link.range && !link.range.collapsed) document.execCommand("createLink", false, href);
      else document.execCommand("insertHTML", false, `<a href="${escAttr(href)}">${esc(link.text.trim() || link.url.trim())}</a>&nbsp;`);
    }
    setLink(null);
    emit();
  };
  const unlink = (a: HTMLAnchorElement) => {
    a.replaceWith(...Array.from(a.childNodes));
    setBubble(null);
    emit();
  };
  const empty = !value;
  return (
    <div className={`rn${disabled ? " disabled" : ""}${focused ? " focused" : ""}`}>
      {!disabled && (focused || link) && (
        <div className="rn-tools" role="toolbar" aria-label="説明の書式" onMouseDown={(x) => (x.target as HTMLElement).closest("button") && x.preventDefault()}>
          {rich && (
            <>
              <button type="button" className="rn-tool" title="太字（⌘B）" aria-label="太字" onClick={() => cmd("bold")}>
                <b>B</b>
              </button>
              <button type="button" className="rn-tool" title="斜体（⌘I）" aria-label="斜体" onClick={() => cmd("italic")}>
                <i>I</i>
              </button>
              <button type="button" className="rn-tool" title="下線（⌘U）" aria-label="下線" onClick={() => cmd("underline")}>
                <u>U</u>
              </button>
              <button type="button" className="rn-tool" title="箇条書き" aria-label="箇条書き" onClick={() => cmd("insertUnorderedList")}>
                ・≡
              </button>
              <button type="button" className="rn-tool" title="番号付きの箇条書き" aria-label="番号付きの箇条書き" onClick={() => cmd("insertOrderedList")}>
                1.≡
              </button>
            </>
          )}
          <button type="button" className="rn-tool rn-link-btn" title="リンク（⌘K）" aria-label="リンクを付ける" onClick={() => openLinkEdit()}>
            リンク
          </button>
          {!rich && <span className="rn-hint">Mac の予定は文字だけ（リンクは「文字 (URL)」で置きます）</span>}
        </div>
      )}
      {link && (
        <div className="rn-link-edit">
          {!link.anchor && (!link.range || link.range.collapsed) && (
            <input className="input" placeholder="表示する文字（なければ URL）" value={link.text} onChange={(x) => setLink({ ...link, text: x.target.value })} aria-label="リンクの文字" />
          )}
          <input
            className="input"
            autoFocus
            placeholder="https://…"
            value={link.url}
            onChange={(x) => setLink({ ...link, url: x.target.value })}
            onKeyDown={(x) => {
              if (x.key === "Enter" && !x.nativeEvent.isComposing) (x.preventDefault(), applyLink());
              if (x.key === "Escape") (x.preventDefault(), x.stopPropagation(), setLink(null));
            }}
            aria-label="リンク先の URL"
          />
          <button type="button" className="btn btn-sm btn-primary" onClick={applyLink} disabled={!link.url.trim()}>
            付ける
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setLink(null)}>
            やめる
          </button>
        </div>
      )}
      <div
        ref={ref}
        className={`cal-bare cal-notes rn-body${empty ? " empty" : ""}`}
        contentEditable={!disabled}
        suppressContentEditableWarning
        role="textbox"
        aria-multiline="true"
        aria-label="説明"
        aria-readonly={disabled || undefined}
        data-placeholder={disabled ? "" : placeholder}
        onInput={emit}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          // 打った URL をリンクにする
          const el = ref.current;
          // リンクの入力へ移ったときは、選んだ所が消えないように触らない
          if (!el || disabled || linkRef.current) return;
          const cur = sanitizeNotes(el.innerHTML);
          const lk = linkifyHtml(cur);
          if (lk !== cur) {
            el.innerHTML = lk;
            markLinks(el);
          }
          emit();
        }}
        onKeyDown={(x) => {
          const mod = x.metaKey || x.ctrlKey;
          if (mod && x.key.toLowerCase() === "k") {
            x.preventDefault();
            openLinkEdit();
          } else if (mod && !rich && ["b", "i", "u"].includes(x.key.toLowerCase())) x.preventDefault();
        }}
        onPaste={(x) => {
          if (disabled) return;
          x.preventDefault();
          const html = x.clipboardData.getData("text/html");
          const text = x.clipboardData.getData("text/plain");
          const sel = window.getSelection();
          const hasSel = !!sel && !sel.isCollapsed;
          // 文字を選んで URL を貼ると、その文字のリンクにする
          if (hasSel && safeLink(text.trim()) && !/\s/.test(text.trim())) {
            document.execCommand("createLink", false, safeLink(text.trim())!);
          } else if (rich && html) {
            document.execCommand("insertHTML", false, sanitizeNotes(html));
          } else if (html && !text) {
            document.execCommand("insertText", false, notesToPlain(sanitizeNotes(html)));
          } else {
            document.execCommand("insertText", false, text);
          }
          emit();
        }}
        onClick={(x) => {
          const a = (x.target as HTMLElement).closest("a") as HTMLAnchorElement | null;
          if (!a) return;
          if (disabled) return; // 読むだけ：そのまま開く（target=_blank）
          x.preventDefault();
          // ⌘ を押しながらなら、すぐ開く
          if (x.metaKey || x.ctrlKey) {
            const href = safeLink(a.getAttribute("href"));
            if (href) window.open(href, "_blank", "noreferrer");
            return;
          }
          const host = ref.current?.parentElement?.getBoundingClientRect();
          const r = a.getBoundingClientRect();
          setBubble({ a, top: r.bottom - (host?.top ?? 0) + 4, left: Math.max(0, r.left - (host?.left ?? 0)) });
        }}
      />
      {bubble && (
        <div className="rn-bubble" style={{ top: bubble.top, left: bubble.left }} role="dialog" aria-label="リンク">
          <a className="rn-bubble-url" href={safeLink(bubble.a.getAttribute("href")) ?? undefined} target="_blank" rel="noreferrer" onClick={() => setBubble(null)}>
            {bubble.a.getAttribute("href")}
          </a>
          <button type="button" className="btn btn-sm" onClick={() => openLinkEdit(bubble.a)}>
            変える
          </button>
          <button type="button" className="btn btn-sm" onClick={() => unlink(bubble.a)}>
            外す
          </button>
        </div>
      )}
    </div>
  );
}
