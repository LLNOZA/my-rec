// 欄の配置（17.7）：欄を上下左右どこにでも動かし、仕切りで大きさを変える。配置はこの端末に覚える
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

export type Side = "left" | "right" | "top" | "bottom";
export type DockNode = { t: "pane"; id: string } | { t: "split"; dir: "row" | "col"; frac: number; a: DockNode; b: DockNode };

export interface DockPane {
  id: string;
  title: string;
  /** 見出しの右に出すもの（ボタンなど） */
  actions?: ReactNode;
  body: ReactNode;
}

const MIN_FRAC = 0.12;
const clampFrac = (f: number) => Math.min(1 - MIN_FRAC, Math.max(MIN_FRAC, f));

function ids(n: DockNode): string[] {
  return n.t === "pane" ? [n.id] : [...ids(n.a), ...ids(n.b)];
}

/** 欄を取り除く（その欄だけの枝は詰める） */
export function removePane(n: DockNode, id: string): DockNode | null {
  if (n.t === "pane") return n.id === id ? null : n;
  const a = removePane(n.a, id);
  const b = removePane(n.b, id);
  if (!a) return b;
  if (!b) return a;
  return { ...n, a, b };
}

/** target の欄の side に、欄 id を置く */
export function insertPane(n: DockNode, target: string, id: string, side: Side): DockNode {
  if (n.t === "pane") {
    if (n.id !== target) return n;
    const me: DockNode = { t: "pane", id };
    const dir = side === "left" || side === "right" ? "row" : "col";
    const first = side === "left" || side === "top";
    return { t: "split", dir, frac: 0.5, a: first ? me : n, b: first ? n : me };
  }
  return { ...n, a: insertPane(n.a, target, id, side), b: insertPane(n.b, target, id, side) };
}

/** 見えている欄だけの木（隠した欄は詰める。木にない欄は端に足す） */
function visibleTree(n: DockNode, visible: string[], fallback: (missing: string, tree: DockNode | null) => DockNode | null): DockNode | null {
  let t: DockNode | null = n;
  for (const id of ids(n)) if (!visible.includes(id) && t) t = removePane(t, id);
  for (const id of visible) if (!t || !ids(t).includes(id)) t = fallback(id, t);
  return t;
}

function load(key: string, initial: DockNode): DockNode {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    if (v && (v.t === "pane" || v.t === "split")) return v as DockNode;
  } catch {
    /* 壊れていたら既定に戻す */
  }
  return initial;
}

/**
 * 欄を並べる。各欄の見出しの「⠿」をドラッグして、別の欄の上下左右に落とすと、そこへ移る。
 * 仕切りはドラッグ（または矢印キー）で動かし、ダブルクリックで半分ずつに戻す。
 * 幅 900px 以下では、木を使わず order の順に縦に積む。
 */
export function Dock({ storageKey, initial, panes, order, place, resetKey }: { storageKey: string; initial: DockNode; panes: DockPane[]; order: string[]; place: (id: string, tree: DockNode | null) => DockNode | null; resetKey?: number }) {
  const [tree, setTreeState] = useState<DockNode>(() => load(storageKey, initial));
  const setTree = useCallback(
    (t: DockNode) => {
      setTreeState(t);
      try {
        localStorage.setItem(storageKey, JSON.stringify(t));
      } catch {
        /* 覚えられなくても動く */
      }
    },
    [storageKey],
  );
  // 幅 900px 以下では、欄を縦に積むだけにする（同じ欄を二度描かないよう、どちらか一方だけ）
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.matchMedia("(max-width: 900px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 900px)");
    const f = () => setNarrow(mq.matches);
    mq.addEventListener("change", f);
    return () => mq.removeEventListener("change", f);
  }, []);
  const byId = new Map(panes.map((p) => [p.id, p]));
  const visible = panes.map((p) => p.id);
  // 隠した欄はいまの木から外し、木にない欄は place で決めた場所に足す（動かしたときに、その形を覚える）
  const shown = visibleTree(tree, visible, place);
  useEffect(() => {
    if (resetKey) setTree(initial);
  }, [resetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- ドラッグで欄を動かす（Tauri のファイルのドロップとぶつからないよう、ポインターで追う）----
  const [drag, setDrag] = useState<{ id: string; target: string | null; side: Side | null; x: number; y: number } | null>(null);
  const zoneOf = (x: number, y: number): { target: string; side: Side } | null => {
    const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-dock-pane]");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const dx = (x - r.left) / r.width - 0.5;
    const dy = (y - r.top) / r.height - 0.5;
    const side: Side = Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? "left" : "right") : dy < 0 ? "top" : "bottom";
    return { target: el.dataset.dockPane!, side };
  };
  const startDrag = (id: string, e: React.PointerEvent) => {
    e.preventDefault();
    try {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* 捕まえられなくても動かせる */
    }
    setDrag({ id, target: null, side: null, x: e.clientX, y: e.clientY });
    document.body.classList.add("dock-dragging");
  };
  const moveDrag = (e: React.PointerEvent) => {
    if (!drag) return;
    const z = zoneOf(e.clientX, e.clientY);
    setDrag({ ...drag, x: e.clientX, y: e.clientY, target: z && z.target !== drag.id ? z.target : null, side: z && z.target !== drag.id ? z.side : null });
  };
  const endDrag = () => {
    document.body.classList.remove("dock-dragging");
    if (drag?.target && drag.side && shown) {
      const without = removePane(shown, drag.id);
      if (without) setTree(insertPane(without, drag.target, drag.id, drag.side));
    }
    setDrag(null);
  };
  const keyMove = (id: string, e: React.KeyboardEvent) => {
    // キーボード：⠿ にフォーカスして Alt+矢印で、となりの欄の向こう側へ移す
    const map: Record<string, Side> = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "top", ArrowDown: "bottom" };
    const side = map[e.key];
    if (!side || !e.altKey || !shown) return;
    e.preventDefault();
    const order2 = ids(shown);
    const i = order2.indexOf(id);
    const target = side === "left" || side === "top" ? order2[i - 1] : order2[i + 1];
    if (!target) return;
    const without = removePane(shown, id);
    if (without) setTree(insertPane(without, target, id, side));
  };

  // ---- 仕切り ----
  const resize = useRef<{ path: string; frac: number; size: number; origin: number } | null>(null);
  const setFrac = (path: string, frac: number) => {
    if (!shown) return;
    const upd = (n: DockNode, p: string): DockNode => {
      if (n.t === "pane") return n;
      if (p === "") return { ...n, frac: clampFrac(frac) };
      return p[0] === "a" ? { ...n, a: upd(n.a, p.slice(1)) } : { ...n, b: upd(n.b, p.slice(1)) };
    };
    setTree(upd(shown, path));
  };

  const render = (n: DockNode, path: string): ReactNode => {
    if (n.t === "pane") {
      const p = byId.get(n.id);
      if (!p) return null;
      const over = drag && drag.target === n.id ? drag.side : null;
      return (
        <section className="dock-pane" data-dock-pane={n.id} aria-label={p.title}>
          <div className="dock-head">
            <button
              type="button"
              className="dock-grip"
              aria-label={`「${p.title}」を動かす（ドラッグ、または Alt+矢印）`}
              title="ドラッグして、ほかの欄の上下左右に置けます"
              onPointerDown={(e) => startDrag(n.id, e)}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onKeyDown={(e) => keyMove(n.id, e)}
            >
              ⠿
            </button>
            <h2 className="dock-title">{p.title}</h2>
            <span style={{ flex: 1 }} />
            {p.actions}
          </div>
          <div className="dock-body">{p.body}</div>
          {over && <div className={`dock-drop dock-drop-${over}`} aria-hidden="true" />}
          {drag?.id === n.id && <div className="dock-lifted" aria-hidden="true" />}
        </section>
      );
    }
    const pct = `${(n.frac * 100).toFixed(2)}%`;
    return (
      <div className={`dock-split dock-${n.dir}`} data-path={path}>
        <div className="dock-cell" style={{ flex: `0 0 calc(${pct} - 0.5px)` }}>
          {render(n.a, path + "a")}
        </div>
        <div
          className={`splitter ${n.dir === "row" ? "splitter-v" : "splitter-h"}`}
          role="separator"
          aria-orientation={n.dir === "row" ? "vertical" : "horizontal"}
          aria-label="欄の仕切り"
          tabIndex={0}
          title="ドラッグで大きさを変えられます（ダブルクリックで半分ずつ）"
          onPointerDown={(e) => {
            e.preventDefault();
            try {
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      /* 捕まえられなくても動かせる */
    }
            const box = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
            const size = n.dir === "row" ? box.width : box.height;
            resize.current = { path, frac: n.frac, size: size || 1, origin: n.dir === "row" ? e.clientX : e.clientY };
            document.body.classList.add(n.dir === "row" ? "resizing-v" : "resizing-h");
          }}
          onPointerMove={(e) => {
            const r = resize.current;
            if (!r || r.path !== path) return;
            setFrac(path, r.frac + ((n.dir === "row" ? e.clientX : e.clientY) - r.origin) / r.size);
          }}
          onPointerUp={() => {
            resize.current = null;
            document.body.classList.remove("resizing-v", "resizing-h");
          }}
          onDoubleClick={() => setFrac(path, 0.5)}
          onKeyDown={(e) => {
            const k = n.dir === "row" ? { a: "ArrowLeft", b: "ArrowRight" } : { a: "ArrowUp", b: "ArrowDown" };
            if (e.key !== k.a && e.key !== k.b) return;
            e.preventDefault();
            setFrac(path, n.frac + (e.key === k.a ? -1 : 1) * (e.shiftKey ? 0.08 : 0.02));
          }}
        />
        <div className="dock-cell" style={{ flex: "1 1 0" }}>
          {render(n.b, path + "b")}
        </div>
      </div>
    );
  };

  return (
    <div className="dock">
      {!narrow && <div className="dock-wide">{shown && render(shown, "")}</div>}
      {narrow && (
      <div className="dock-narrow">
        {order
          .filter((id) => byId.has(id))
          .map((id) => {
            const p = byId.get(id)!;
            return (
              <Fragment key={id}>
                <section className="dock-pane" aria-label={p.title}>
                  <div className="dock-head">
                    <h2 className="dock-title">{p.title}</h2>
                    <span style={{ flex: 1 }} />
                    {p.actions}
                  </div>
                  <div className="dock-body">{p.body}</div>
                </section>
              </Fragment>
            );
          })}
      </div>
      )}
      {drag && (
        <div className="dock-ghost" style={{ left: drag.x + 12, top: drag.y + 12 }} aria-hidden="true">
          {byId.get(drag.id)?.title}
          {drag.target ? ` → ${byId.get(drag.target)?.title}の${{ left: "左", right: "右", top: "上", bottom: "下" }[drag.side!]}` : ""}
        </div>
      )}
    </div>
  );
}
