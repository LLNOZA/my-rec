import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Node } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { PrepFile } from "../types";
import { errorMessage } from "../editorUtils";
import { toast } from "./Toast";

export interface PrepImages {
  files: PrepFile[];
  add: (file: File) => Promise<PrepFile>;
  src: (id: string) => Promise<string>;
}

export const PrepImagesContext = createContext<PrepImages | undefined>(undefined);
export const imageAccept = "image/png,image/jpeg,image/gif,image/webp";
const types = new Set(imageAccept.split(","));
const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{8,40}$/.test(id);

function validSource(url: string, file: PrepFile) {
  if (url.startsWith("data:" + file.type + ";base64,") || url.startsWith("blob:")) return true;
  const parts = /^(?:https:\/\/[a-z0-9.:-]+)?\/v1\/files\/preps\/[a-z0-9_-]+\/([a-z0-9_-]+)\?[^\s]+$/i.exec(url);
  return parts?.[1] === file.id;
}

// 表示用の URL はこのビューだけで持つ。別の予定から貼られた参照では取得もしない。
function ImageView({ node, editor, selected, deleteNode, getPos }: NodeViewProps) {
  const images = useContext(PrepImagesContext);
  const id = node.attrs.id;
  const file = validId(id) ? images?.files.find((f) => f.id === id && types.has(f.type)) : undefined;
  const [loaded, setLoaded] = useState<{ id: string; src: string | null }>();
  const [retry, setRetry] = useState(0);
  const [preview, setPreview] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const src = file && loaded && loaded.id === id ? loaded.src : undefined;
  useEffect(() => {
    if (!file || !images) return;
    let active = true;
    setLoaded(undefined);
    void images.src(file.id).then((url) => {
      if (active) setLoaded({ id, src: validSource(url, file) ? url : null });
    }, () => { if (active) setLoaded({ id, src: null }); });
    return () => { active = false; };
    // 書き込みに伴う親の再描画だけでは取得し直さない。
  }, [id, file?.type, retry]);

  return (
    <NodeViewWrapper as="span" className={"prep-image" + (selected ? " selected" : "")} contentEditable={false} data-prep-image={id}>
      {src && file ? (
        <>
          <img
            className="prep-image-thumb" src={src} alt={file.name} draggable={false} referrerPolicy="no-referrer"
            onContextMenu={(e) => e.preventDefault()}
            onError={() => setLoaded({ id, src: null })}
            onClick={() => {
              const pos = getPos();
              if (pos != null) editor.chain().focus().setNodeSelection(pos).run();
            }}
          />
          <dialog ref={dialog} className="prep-image-preview" aria-label={file.name} onClose={() => setPreview(false)}
            onKeyDown={(e) => e.stopPropagation()} onClick={(e) => { if (e.target === e.currentTarget) dialog.current?.close(); }}>
            {preview && <img src={src} alt={file.name} draggable={false} referrerPolicy="no-referrer" onContextMenu={(e) => e.preventDefault()} />}
            <button type="button" className="btn btn-sm" onClick={() => dialog.current?.close()}>閉じる</button>
          </dialog>
        </>
      ) : (
        <span className="prep-image-message">
          {!file ? "資料に画像がありません" : src === null ? (
            <>画像を表示できません <button type="button" className="btn-link" onClick={() => setRetry((n) => n + 1)}>再試行</button></>
          ) : "画像を読み込み中…"}
        </span>
      )}
      <span className="prep-image-actions" onMouseDown={(e) => e.preventDefault()}>
        {src && <button type="button" aria-label="画像を拡大" title="画像を拡大" onClick={() => { setPreview(true); dialog.current?.showModal(); }}>⤢</button>}
        <button type="button" aria-label="本文から画像を外す" title="本文から外す（資料には残ります）" onClick={() => { deleteNode(); editor.commands.focus(); }}>×</button>
      </span>
    </NodeViewWrapper>
  );
}

// アップロードの目印は保存する文書に含めず、編集中の文字の増減に合わせて動かす。
const pending = new PluginKey<DecorationSet>("prepUploads");
export const PrepImage = Node.create({
  name: "prepImage",
  inline: true, group: "inline", atom: true, selectable: true,
  addAttributes: () => ({ id: { default: null } }),
  // 参照は Markdown の保存・復元専用。コピーした HTML には URL も ID も含めない。
  renderHTML: () => ["span", {}, "（画像）"],
  addNodeView: () => ReactNodeViewRenderer(ImageView),
  addProseMirrorPlugins: () => [new Plugin({
    key: pending,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, old) {
        if (tr.getMeta("preventUpdate")) return DecorationSet.empty;
        let set = old.map(tr.mapping, tr.doc);
        const action = tr.getMeta(pending);
        if (action?.remove) set = set.remove(set.find(undefined, undefined, (s) => s.token === action.remove));
        if (action?.add) return set.add(tr.doc, [action.add]);
        return set;
      },
    },
    props: { decorations: (state) => pending.getState(state) },
  })],
});

export async function insertPrepImages(view: EditorView, images: PrepImages, files: File[], pos = view.state.selection.from) {
  const $pos = view.state.doc.resolve(pos);
  const type = view.state.schema.nodes.prepImage;
  if (!$pos.parent.canReplaceWith($pos.index(), $pos.index(), type)) return toast("本文の中に画像を挿入してください");
  const mark = document.createElement("span");
  mark.className = "prep-image-pending";
  mark.setAttribute("role", "status");
  mark.textContent = "画像を追加中…";
  const token = {};
  const add = Decoration.widget(pos, mark, { token, side: -1 });
  view.dispatch(view.state.tr.setMeta(pending, { add }));
  const locate = () => !view.isDestroyed && view.dom.isConnected
    ? pending.getState(view.state)?.find(undefined, undefined, (s) => s.token === token)[0]?.from : undefined;
  try {
    for (const file of files) {
      if (locate() == null) return;
      if (!types.has(file.type)) {
        toast("PNG・JPEG・GIF・WebP の画像を選んでください");
        continue;
      }
      try {
        const saved = await images.add(file);
        const at = locate();
        if (at == null) return;
        if (!validId(saved.id) || !types.has(saved.type)) throw new Error("対応していない画像です");
        const tr = view.state.tr.insert(at, type.create({ id: saved.id }));
        // 複数のファイルを選んだときは順番どおりに並べる。
        if (files.length > 1) tr.setMeta(pending, { remove: token, add: Decoration.widget(at + 1, mark, { token, side: -1 }) });
        if (view.hasFocus()) tr.scrollIntoView();
        view.dispatch(tr);
      } catch (err) {
        if (locate() != null) toast("画像を追加できませんでした。 " + errorMessage(err));
      }
    }
  } finally {
    if (locate() != null) view.dispatch(view.state.tr.setMeta(pending, { remove: token }));
  }
}
