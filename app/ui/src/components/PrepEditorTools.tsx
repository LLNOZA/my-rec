import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Editor } from "@tiptap/core";
import "./prep-editor-tools.css";

const blocks = [
  ["本文", "Aa", "paragraph"],
  ["見出し 1", "H1", "heading", 1],
  ["見出し 2", "H2", "heading", 2],
  ["見出し 3", "H3", "heading", 3],
  ["箇条書き", "• ≡", "bulletList"],
  ["番号付き", "1.", "orderedList"],
  ["チェックリスト", "☑", "taskList"],
  ["引用", "❝", "blockquote"],
] as const;

function setBlock(editor: Editor, index: number) {
  const [, , type, level] = blocks[index];
  // 同じ種類なら既存のチェック状態や入れ子を保つ。
  if (type !== "paragraph" && editor.isActive(type, level ? { level } : {})) return editor.commands.focus();
  const chain = editor.chain().focus().clearNodes();
  switch (type) {
    case "heading": return chain.setHeading({ level }).run();
    case "bulletList": return chain.toggleBulletList().run();
    case "orderedList": return chain.toggleOrderedList().run();
    case "taskList": return chain.toggleTaskList().run();
    case "blockquote": return chain.setBlockquote().run();
    case "paragraph": return chain.setParagraph().run();
  }
}

type Display = "slash" | "button" | "selection" | "link";

// DOM 上は予定パネル内に残し、表示だけを最前面に置く。親の外側クリック判定と
// モーダル内のフォーカスを保ったまま、スクロール枠の端でも操作できる。
function placePopup(popup: HTMLElement, editor: Editor, mode: Display, toggle: HTMLElement) {
  const viewport = window.visualViewport;
  const place = () => {
    if (editor.isDestroyed || !editor.view.dom.isConnected) return;
    const x = (viewport?.offsetLeft ?? 0) + 8;
    const y = (viewport?.offsetTop ?? 0) + 8;
    const width = (viewport?.width ?? window.innerWidth) - 16;
    const height = (viewport?.height ?? window.innerHeight) - 16;
    const { from, to } = editor.state.selection;
    const start = editor.view.coordsAtPos(from);
    const end = editor.view.coordsAtPos(to);
    const rect = mode === "button" ? toggle.getBoundingClientRect()
      : { left: Math.min(start.left, end.left), right: Math.max(start.right, end.right), top: start.top, bottom: end.bottom };
    const below = y + height - rect.bottom - 6;
    const above = rect.top - y - 6;
    popup.style.maxWidth = width + "px";
    const up = mode === "selection" ? above >= popup.scrollHeight + 2 || above > below : below < popup.scrollHeight + 2 && above > below;
    popup.style.maxHeight = Math.min(height, Math.max(80, up ? above : below)) + "px";
    const w = popup.offsetWidth;
    const h = popup.offsetHeight;
    const left = mode === "button" ? rect.right - w : mode === "selection" ? (rect.left + rect.right - w) / 2 : rect.left;
    const top = up ? rect.top - h - 6 : rect.bottom + 6;
    popup.style.left = Math.max(x, Math.min(x + width - w, left)) + "px";
    popup.style.top = Math.max(y, Math.min(y + height - h, top)) + "px";
  };
  if (popup.showPopover) {
    popup.setAttribute("popover", "manual");
    popup.showPopover();
  }
  place();
  if (mode === "link") popup.querySelector<HTMLInputElement>("input[aria-label='リンク先の URL']")?.focus({ preventScroll: true });
  const observer = new ResizeObserver(place);
  observer.observe(popup);
  observer.observe(editor.view.dom);
  editor.on("selectionUpdate", place);
  window.addEventListener("scroll", place, true);
  window.addEventListener("resize", place);
  viewport?.addEventListener("resize", place);
  viewport?.addEventListener("scroll", place);
  return () => {
    observer.disconnect();
    editor.off("selectionUpdate", place);
    window.removeEventListener("scroll", place, true);
    window.removeEventListener("resize", place);
    viewport?.removeEventListener("resize", place);
    viewport?.removeEventListener("scroll", place);
    popup.hidePopover?.();
  };
}

interface PrepEditorToolsProps {
  editor: Editor;
  label: string;
  inlineTools: ReactNode;
  linkTools: ReactNode;
  dismissLink: () => void;
  insertImage?: () => void;
}

function PhotoIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round">
      <rect x="2" y="3" width="16" height="14" rx="2" />
      <circle cx="7" cy="7.5" r="1.5" />
      <path d="m3 15 4-4 2.5 2.5L14 9l4 4" />
    </svg>
  );
}

export function PrepEditorTools({ editor, label, inlineTools, linkTools, dismissLink, insertImage }: PrepEditorToolsProps) {
  const toggle = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const id = useId();
  const [menu, setMenu] = useState<"slash" | "button" | null>(null);
  const [active, setActive] = useState(0);
  const [selection, setSelection] = useState(false);
  const count = blocks.length + (insertImage ? 1 : 0);
  const mode: Display | null = linkTools ? "link" : menu || (selection ? "selection" : null);
  const open = (source: "slash" | "button") => {
    setActive(0);
    setMenu(source);
  };
  const choose = (i: number) => {
    setMenu(null);
    if (i === blocks.length) insertImage?.();
    else setBlock(editor, i);
  };

  useLayoutEffect(() => {
    if (!editor.isDestroyed && mode && popup.current && toggle.current) return placePopup(popup.current, editor, mode, toggle.current);
  }, [editor, mode]);

  useLayoutEffect(() => {
    if (!menu || editor.isDestroyed) return;
    const dom = editor.view.dom;
    dom.setAttribute("aria-controls", id);
    dom.setAttribute("aria-activedescendant", id + "-" + active);
    popup.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
    return () => {
      dom.removeAttribute("aria-controls");
      dom.removeAttribute("aria-activedescendant");
    };
  }, [editor, id, menu, active]);

  useEffect(() => {
    const sync = () => {
      setSelection(editor.isFocused && !editor.state.selection.empty && !editor.isActive("prepImage"));
      setMenu(null);
    };
    const blur = ({ event }: { event: FocusEvent }) => {
      if (popup.current?.contains(event.relatedTarget as Node)) return;
      setSelection(false);
      setMenu(null);
    };
    editor.on("selectionUpdate", sync).on("focus", sync).on("blur", blur);
    return () => { editor.off("selectionUpdate", sync).off("focus", sync).off("blur", blur); };
  }, [editor]);

  useEffect(() => {
    if (editor.isDestroyed || !toggle.current?.parentElement) return;
    const body = editor.view.dom;
    const root = toggle.current.parentElement;
    const dismiss = () => {
      if (mode === "link") dismissLink();
      setMenu(null);
      setSelection(false);
    };
    const outside = (e: Event) => {
      const target = e.target as Node;
      if (!popup.current?.contains(target) && !toggle.current?.contains(target)) dismiss();
    };
    // 半角 / は空の行だけで受け、文字として挿入・保存しない。URL 入力や IME の変換は横取りしない。
    const slash = (e: Event) => {
      const { empty, $from } = editor.state.selection;
      if (menu || !body.contains(e.target as Node) || !empty || $from.parent.content.size || $from.parent.type.spec.code) return;
      e.preventDefault();
      e.stopPropagation();
      open("slash");
    };
    const beforeInput = (e: InputEvent) => {
      if (!e.isComposing && e.cancelable && e.inputType === "insertText" && e.data === "/") slash(e);
    };
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || editor.view.composing) {
        if (e.key === "Escape") e.stopPropagation();
        return;
      }
      if (mode && e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
        if (!body.contains(e.target as Node)) editor.commands.focus();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "/") return slash(e);
      if (!menu || mode === "link") return;
      if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Enter") choose(active);
        else setActive((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + count) % count);
      } else setMenu(null);
    };
    const compose = () => setMenu(null);
    root.addEventListener("keydown", key, true);
    body.addEventListener("beforeinput", beforeInput, true);
    body.addEventListener("compositionstart", compose);
    if (mode) document.addEventListener("pointerdown", outside, true);
    return () => {
      root.removeEventListener("keydown", key, true);
      body.removeEventListener("beforeinput", beforeInput, true);
      body.removeEventListener("compositionstart", compose);
      document.removeEventListener("pointerdown", outside, true);
    };
  });

  const inline = <div className="prep-format-inline" role="toolbar" aria-label={label + "の文字装飾"} onClick={() => setMenu(null)}>{inlineTools}</div>;
  return (
    <>
      {insertImage && (
        <button
          type="button" className="prep-format-toggle prep-image-toggle" aria-label={label + "に画像を挿入"} title="画像を挿入"
          onMouseDown={(e) => e.preventDefault()} onClick={() => { dismissLink(); choose(blocks.length); }}
        ><PhotoIcon /></button>
      )}
      <button
        className="prep-format-toggle" ref={toggle} type="button" aria-label={label + "の書式"} title="書式を選ぶ（空行の先頭で / ）"
        aria-haspopup="menu" aria-expanded={!!menu} aria-controls={menu ? id : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          if (!editor.isFocused) e.currentTarget.focus({ preventScroll: true });
          dismissLink();
          if (menu) setMenu(null); else open("button");
        }}
      >Aa</button>
      {mode && (
        <div className="prep-format-popup" ref={popup} onMouseDown={(e) => { if ((e.target as HTMLElement).closest("button")) e.preventDefault(); }}>
          {mode === "link" ? linkTools : mode === "selection" ? inline : (
            <>
              <div role="menu" id={id} className="prep-format-menu" aria-label={label + "のブロック"}>
                {blocks.map(([name, icon, type, level], i) => (
                  <button
                    type="button" role="menuitem" key={name} id={id + "-" + i} tabIndex={-1} data-active={i === active}
                    aria-current={type === "paragraph" ? editor.state.selection.$from.depth === 1 && editor.isActive(type) : editor.isActive(type, level ? { level } : {})}
                    onMouseMove={() => setActive(i)} onClick={() => choose(i)}
                  >
                    <span aria-hidden="true">{icon}</span>{name}
                  </button>
                ))}
                {insertImage && (
                  <button
                    type="button" role="menuitem" id={id + "-" + blocks.length} tabIndex={-1} data-active={active === blocks.length}
                    onMouseMove={() => setActive(blocks.length)} onClick={() => choose(blocks.length)}
                  ><span><PhotoIcon /></span>画像</button>
                )}
              </div>
              {mode === "button" && inline}
            </>
          )}
        </div>
      )}
    </>
  );
}
