// 会議中と会議のあとで共通の欄の配置（17.10）
import { insertPane, type DockNode } from "./Dock";

/** 最初の配置：左にメモ（上）と AI に聞く（下）、右に小さな字幕 */
export const DOCK_INITIAL: DockNode = {
  t: "split",
  dir: "row",
  frac: 0.76,
  a: { t: "split", dir: "col", frac: 0.7, a: { t: "pane", id: "memo" }, b: { t: "pane", id: "ask" } },
  b: { t: "pane", id: "caps" },
};
/** 木にない欄を出すときの場所：論点・カンペ／ブレスト（17.50）はメモの右、字幕は右端、ほかは下 */
export function placePane(id: string, tree: DockNode | null): DockNode | null {
  const me: DockNode = { t: "pane", id };
  if (!tree) return me;
  const has = (n: DockNode, x: string): boolean => (n.t === "pane" ? n.id === x : has(n.a, x) || has(n.b, x));
  if ((id === "issues" || id === "assist") && has(tree, "memo")) return insertPane(tree, "memo", id, "right");
  if (id === "caps") return { t: "split", dir: "row", frac: 0.76, a: tree, b: me };
  return { t: "split", dir: "col", frac: 0.7, a: tree, b: me };
}

