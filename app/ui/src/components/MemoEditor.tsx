// 17.84 メモのリッチテキスト欄（会議中と会議のあとで共通）。見出し・太字・箇条書き・チェック・リンクを、見たまま書く。
// 読み込みと保存は MemoNotes.tsx（この欄は大きいので、メモを出すときに読み込む）。
// 保存は Markdown の文字のまま（notesMarkdown.ts）。「# 」「- 」「1. 」「[ ] 」と打っても書式になる。
import { useEffect, useRef, useState } from "react";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { Extension, InputRule, wrappingInputRule } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import { PrepEditorTools } from "./PrepEditorTools";
import { PrepImage, PrepImagesContext, imageAccept, insertPrepImages, type PrepImages } from "./PrepImage";
import StarterKit from "@tiptap/starter-kit";
import { BulletList, TaskItem, TaskList } from "@tiptap/extension-list";
import { Placeholder } from "@tiptap/extensions";
import { docToNotes, notesToDoc, prepDocToNotes, prepNotesToDoc, type NNode } from "../notesMarkdown";
import { imageFromTransfer } from "../editorUtils";
import { safeLink } from "./RichNotes";
import { toast } from "./Toast";

// 「・」のあとに空白でも箇条書きにする（日本語入力のまま打てるように）
const Bullets = BulletList.extend({
  addInputRules() {
    return [wrappingInputRule({ find: /^\s*([-+*・])\s$/, type: this.type })];
  },
});
// 「[ ] 」「[x] 」。箇条書きの中で打ったら、その行をチェックに変える（上の入力規則だけだと、箇条書きの中では効かない）
const Tasks = TaskItem.extend({
  addInputRules() {
    return [
      ...(this.parent?.() ?? []),
      new InputRule({
        find: /^\s*\[([ xX]?)\]\s$/,
        handler: ({ range, chain, state }) => {
          const from = state.doc.resolve(range.from);
          if (from.depth < 2 || from.node(-1).type.name !== "listItem") return null;
          chain().deleteRange(range).toggleTaskList().run();
        },
      }),
    ];
  },
});

const EXTENSIONS = [
  // 下線は Markdown にないので使わない（保存で消える書式を、付けられるように見せない）
  StarterKit.configure({
    bulletList: false,
    underline: false,
    trailingNode: false,
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    link: { openOnClick: false, autolink: true, linkOnPaste: true, defaultProtocol: "https", protocols: ["mailto", "tel"], isAllowedUri: (u) => !!safeLink(u) || /^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(u ?? ""), HTMLAttributes: { rel: "noreferrer", target: "_blank" } },
  }),
  Bullets,
  TaskList,
  Tasks.configure({ nested: true, a11y: { checkboxLabel: (n) => `完了：${n.textContent || "（空の項目）"}` } }),
];

// 書式記号・リンク先も含む保存値で判定する。貼り付けや書式を途中で切らず、
// 上限を超えた 1 操作を適用前に断る。元から超えている文は短くできる。
function notesLimit(limit: () => number | undefined, rejected: () => void) {
  return Extension.create({
    name: "notesLimit",
    addProseMirrorPlugins() {
      return [new Plugin({
        filterTransaction(tr, state) {
          const max = limit();
          if (max == null || !tr.docChanged || tr.getMeta("preventUpdate")) return true;
          const next = markdown(tr.doc).length;
          if (next <= max || next < markdown(state.doc).length) return true;
          rejected();
          return false;
        },
      })];
    },
  });
}

// 同じ編集の上限判定と onUpdate で、文書全体を二度変換しない。
const markdownCache = new WeakMap<PMNode, string>();
function markdown(doc: PMNode) {
  let text = markdownCache.get(doc);
  if (text === undefined) {
    const write = doc.type.schema.nodes.prepImage ? prepDocToNotes : docToNotes;
    text = write(doc.toJSON() as NNode);
    markdownCache.set(doc, text);
  }
  return text;
}

export interface MemoEditorProps {
  value: string;
  onChange: (md: string) => void;
  placeholder: string;
  /** 議題・前提条件では常設バーの代わりに、選択時と空行の / から書式を出す。 */
  prepLabel?: string;
  prepImages?: PrepImages;
  /** Markdown の UTF-16 単位の上限 */
  maxLength?: number;
  /** 画像を落としたとき（貼り付けは画面の側で受ける） */
  onImage?: (f: File) => void;
  /** 欄の下に出すもの（保存の状態）。高さはいつも取っておき、本文を動かさない */
  status?: React.ReactNode;
}
type LinkEdit = { url: string; text: string; needText: boolean };

export default function MemoEditor({ value, onChange, placeholder, onImage, status, prepLabel, prepImages, maxLength }: MemoEditorProps) {
  const last = useRef(value);
  const images = prepLabel ? prepImages : undefined;
  const read = images ? prepNotesToDoc : notesToDoc;
  const cb = useRef({ onChange, onImage, maxLength, images });
  cb.current = { onChange, onImage, maxLength, images };
  const imageInput = useRef<HTMLInputElement>(null);
  const [overLimit, setOverLimit] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const [link, setLink] = useState<LinkEdit | null>(null);
  const [bubble, setBubble] = useState<{ href: string; top: number; left: number } | null>(null);
  const openLink = useRef(() => {});

  function receiveFiles(view: EditorView, e: ClipboardEvent | DragEvent, data: DataTransfer | null) {
    if (!prepLabel || !data) return false;
    const files = Array.from(data.files);
    if (!files.length) {
      const img = imageFromTransfer(data);
      if (!img) return false;
      files.push(img);
    }
    // ProseMirror の HTML 変換より先に受け取り、会議キャプチャの paste には渡さない。
    e.stopPropagation();
    e.preventDefault();
    if (cb.current.images) {
      const at = "clientX" in e ? view.posAtCoords({ left: e.clientX, top: e.clientY })?.pos : undefined;
      void insertPrepImages(view, cb.current.images, files, at);
    }
    return true;
  }

  const editor = useEditor({
    // 遅延読み込み中の描画が中断されても、マウント前に破棄された view を再利用しない。
    immediatelyRender: false,
    extensions: [
      ...EXTENSIONS,
      ...(images ? [PrepImage] : []),
      Placeholder.configure({ placeholder }),
      ...(maxLength == null ? [] : [notesLimit(() => cb.current.maxLength, () => setOverLimit(true))]),
    ],
    content: read(value),
    injectCSS: false,
    onUpdate: ({ editor: ed }) => {
      setBubble(null);
      setOverLimit(false);
      const md = markdown(ed.state.doc);
      if (md === last.current) return;
      last.current = md;
      cb.current.onChange(md);
    },
    editorProps: {
      attributes: { class: "memo-body", role: "textbox", "aria-multiline": "true", "aria-label": prepLabel || "メモ" },
      // 何行も写したときは Markdown の文にする（ほかの所に貼っても、箇条書きやチェックが分かる）
      clipboardTextSerializer: (slice) => {
        const content = slice.content.toJSON() as NNode[];
        if (images) return docToNotes({ type: "doc", content: slice.content.firstChild?.isInline ? [{ type: "paragraph", content }] : content });
        return slice.content.childCount < 2 && slice.content.firstChild?.isTextblock ? slice.content.textBetween(0, slice.content.size, "\n", "\n") : docToNotes({ type: "doc", content });
      },
      handleKeyDown: (_, e) => {
        if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== "k") return false;
        e.preventDefault();
        openLink.current();
        return true;
      },
      handleClick: (view, _pos, e) => {
        const a = (e.target as HTMLElement).closest("a");
        const href = safeLink(a?.getAttribute("href"));
        if (!a || !href || !view.dom.contains(a)) return void setBubble(null);
        e.preventDefault();
        if (e.metaKey || e.ctrlKey) return void window.open(href, "_blank", "noreferrer");
        const host = box.current!.getBoundingClientRect();
        const r = a.getBoundingClientRect();
        setBubble({ href, top: r.bottom - host.top + 4, left: Math.max(0, Math.min(r.left - host.left, host.width - 320)) });
      },
      handleDrop: (_, e) => {
        const img = cb.current.onImage ? imageFromTransfer(e.dataTransfer) : null;
        if (!img) return false;
        e.preventDefault();
        cb.current.onImage!(img);
        return true;
      },
      handleDOMEvents: {
        paste: (view, e) => receiveFiles(view, e, e.clipboardData),
        drop: (view, e) => receiveFiles(view, e, e.dataTransfer),
        dragover: (_, e) => {
          if ((cb.current.images || cb.current.onImage) && e.dataTransfer?.types.includes("Files")) e.preventDefault();
          return false;
        },
      },
      handlePaste: (view, e) => {
        const d = e.clipboardData;
        // 画像は会議の画面が受けて、字幕のその時刻に入れる
        if (imageFromTransfer(d)) return true;
        const text = d?.getData("text/plain") ?? "";
        if (!text || d?.getData("text/html") || view.state.selection.$from.parent.type.spec.code) return false;
        // 文字だけなら、改行も Markdown の記号もそのまま読む（URL 1 つだけは、選んだ文字へのリンクになるので任せる）
        if (/^\S+$/.test(text.trim()) && safeLink(text.trim())) return false;
        const nodes = read(text.replace(/\n+$/, "")).content ?? [];
        const one = nodes.length === 1 && nodes[0].type === "paragraph";
        return view.dom.isConnected && !!pasteNodes.current?.(one ? (nodes[0].content ?? []) : nodes);
      },
    },
  }, [!!images]);
  const pasteNodes = useRef<((n: NNode[]) => boolean) | null>(null);
  pasteNodes.current = (n) => !!editor && n.length > 0 && editor.commands.insertContent(n);

  // 外から変わったとき（ほかの端末・AI の書き足し）だけ、中身を入れ直す
  useEffect(() => {
    if (!editor || editor.isDestroyed || value === last.current) return;
    last.current = value;
    setOverLimit(false);
    const { from, to } = editor.state.selection;
    editor.commands.setContent(read(value), { emitUpdate: false });
    const end = editor.state.doc.content.size;
    editor.commands.setTextSelection({ from: Math.min(from, end), to: Math.min(to, end) });
  }, [value, editor, read]);

  const st = useEditorState({
    editor,
    selector: ({ editor: ed }) => ed && ({
      heading: [1, 2, 3, 4, 5, 6].find((level) => ed.isActive("heading", { level })) ?? 0,
      bold: ed.isActive("bold"),
      italic: ed.isActive("italic"),
      strike: ed.isActive("strike"),
      bulletList: ed.isActive("bulletList"),
      orderedList: ed.isActive("orderedList"),
      taskList: ed.isActive("taskList"),
      link: ed.isActive("link"),
    }),
  });

  if (!editor || editor.isDestroyed) return null;
  openLink.current = () => {
    setBubble(null);
    const inLink = editor.isActive("link");
    if (inLink) editor.commands.extendMarkRange("link");
    setLink({ url: inLink ? String(editor.getAttributes("link").href ?? "") : "", text: "", needText: editor.state.selection.empty });
  };
  const applyLink = () => {
    if (!link) return;
    const raw = link.url.trim();
    const href = safeLink(raw) ?? (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw) ? `mailto:${raw}` : safeLink(`https://${raw}`));
    if (!raw || !href || /\s/.test(raw)) return toast("リンク先の URL を確かめてください");
    const c = editor.chain().focus();
    if (link.needText) c.insertContent([{ type: "text", text: link.text.trim() || raw, marks: [{ type: "link", attrs: { href } }] }, { type: "text", text: " " }]).run();
    else c.setLink({ href }).run();
    setLink(null);
  };
  const closeLink = () => {
    setLink(null);
    editor.commands.focus();
  };
  const tool = (name: string, on_: boolean, run: () => void, children: React.ReactNode, title = name) => (
    <button type="button" className="rn-tool" aria-label={name} title={title} aria-pressed={on_} onClick={run}>
      {children}
    </button>
  );
  const c = () => editor.chain().focus();

  const linkForm = link && (
    <div className="rn-link-edit memo-link">
      {link.needText && <input className="input" placeholder="表示する文字（なければ URL）" aria-label="リンクの文字" value={link.text} onChange={(e) => setLink({ ...link, text: e.target.value })} />}
      <input
        className="input"
        autoFocus
        placeholder="https://…"
        aria-label="リンク先の URL"
        value={link.url}
        onChange={(e) => setLink({ ...link, url: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) (e.preventDefault(), applyLink());
          if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), closeLink());
        }}
      />
      <button type="button" className="btn btn-sm btn-primary" disabled={!link.url.trim()} onClick={applyLink}>
        付ける
      </button>
      <button type="button" className="btn btn-sm" onClick={closeLink}>
        やめる
      </button>
    </div>
  );
  const linkBubble = bubble && (
    <div className="rn-bubble" style={prepLabel ? undefined : { top: bubble.top, left: bubble.left }} role="dialog" aria-label="リンク">
      <a className="rn-bubble-url" href={bubble.href} target="_blank" rel="noreferrer" onClick={() => setBubble(null)}>
        {bubble.href}
      </a>
      <button type="button" className="btn btn-sm" onClick={() => openLink.current()}>
        変える
      </button>
      <button type="button" className="btn btn-sm" onClick={() => (setBubble(null), c().extendMarkRange("link").unsetLink().run())}>
        外す
      </button>
    </div>
  );
  const inlineTools = (
    <>
      {tool("太字", !!st?.bold, () => c().toggleBold().run(), <b>B</b>, "太字（⌘B）")}
      {tool("斜体", !!st?.italic, () => c().toggleItalic().run(), <i>I</i>, "斜体（⌘I）")}
      {tool("取り消し線", !!st?.strike, () => c().toggleStrike().run(), <s>S</s>, "取り消し線（⌘⇧S）")}
      {tool("リンク", !!st?.link, () => openLink.current(), <LinkIcon />, "リンク（⌘K）")}
    </>
  );

  return (
    <div className={prepLabel ? "memo-ed memo-prep" + (images ? " has-images" : "") : "memo-ed"} ref={box}>
      {images && (
        <input
          ref={imageInput} type="file" hidden accept={imageAccept} multiple
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? []);
            e.currentTarget.value = "";
            if (!files.length || editor.isDestroyed) return;
            editor.view.focus();
            void insertPrepImages(editor.view, images, files);
          }}
        />
      )}
      {prepLabel ? (
        <PrepEditorTools
          editor={editor} label={prepLabel} inlineTools={inlineTools} linkTools={linkForm || linkBubble}
          dismissLink={() => { setLink(null); setBubble(null); }}
          insertImage={images ? () => imageInput.current?.click() : undefined}
        />
      ) : (
        <div className="memo-tools" role="toolbar" aria-label="メモの書式" onMouseDown={(e) => (e.target as HTMLElement).closest("button") && e.preventDefault()}>
          <select
            className="memo-style"
            aria-label="文字の種類"
            title="文字の種類（行の頭で「# 」「## 」と打っても見出しになります）"
            value={Math.min(st?.heading ?? 0, 3)}
            onChange={(e) => {
              const level = Number(e.target.value) as 0 | 1 | 2 | 3;
              if (level) c().setHeading({ level }).run();
              else c().setParagraph().run();
            }}
          >
            <option value={0}>本文</option>
            <option value={1}>見出し 大</option>
            <option value={2}>見出し 中</option>
            <option value={3}>見出し 小</option>
          </select>
          {tool("太字", !!st?.bold, () => c().toggleBold().run(), <b>B</b>, "太字（⌘B）")}
          {tool("斜体", !!st?.italic, () => c().toggleItalic().run(), <i>I</i>, "斜体（⌘I）")}
          {tool("取り消し線", !!st?.strike, () => c().toggleStrike().run(), <s>S</s>, "取り消し線（⌘⇧S）")}
          <span className="memo-sep" aria-hidden="true" />
          {tool("箇条書き", !!st?.bulletList, () => c().toggleBulletList().run(), <ListIcon kind="ul" />, "箇条書き（行の頭で「- 」）")}
          {tool("番号付き", !!st?.orderedList, () => c().toggleOrderedList().run(), <ListIcon kind="ol" />, "番号付き（行の頭で「1. 」）")}
          {tool("チェック", !!st?.taskList, () => c().toggleTaskList().run(), <ListIcon kind="todo" />, "チェック（行の頭で「[ ] 」）")}
          <span className="memo-sep" aria-hidden="true" />
          {tool("リンク", !!st?.link, () => openLink.current(), <LinkIcon />, "リンク（⌘K）")}
        </div>
      )}
      {!prepLabel && linkForm}
      <PrepImagesContext.Provider value={images}>
        <EditorContent editor={editor} className="memo-scroll" onScroll={() => bubble && setBubble(null)} />
      </PrepImagesContext.Provider>
      {status && <div className="memo-foot">{status}</div>}
      {!prepLabel && linkBubble}
      {overLimit && maxLength != null && (
        <div role="alert" className="memo-limit-warning">書式を含めて{maxLength.toLocaleString("ja-JP")}文字以内にしてください。直前の変更は反映していません。</div>
      )}
    </div>
  );
}

function ListIcon({ kind }: { kind: "ul" | "ol" | "todo" }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 4h7M7 12h7" />
      {kind === "ul" && <path d="M2.8 4h.01M2.8 12h.01" strokeWidth="3" />}
      {kind === "ol" && <path d="M2 2.8l1.2-.6v3.6M1.8 10.6c.3-.9 2.2-.8 2 .3-.1.7-2 1.7-2 2.6h2.2" strokeWidth="1.2" />}
      {kind === "todo" && <path d="M1.5 4l1.2 1.2L4.8 2.8M1.5 12l1.2 1.2 2.1-2.4" />}
    </svg>
  );
}
function LinkIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M6.7 9.3a2.6 2.6 0 0 0 3.7 0l2.3-2.3A2.6 2.6 0 0 0 9 3.3l-.7.7M9.3 6.7a2.6 2.6 0 0 0-3.7 0L3.3 9A2.6 2.6 0 0 0 7 12.7l.7-.7" />
    </svg>
  );
}
