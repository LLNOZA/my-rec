// 開いたメニュー（⋯・書き出す・送る・表示する項目・アカウント）を、親の枠で見切れないように出す。
// 画面全体に対して位置を決め（position: fixed）、ボタンの下（足りなければ上）に置き、画面の端からはみ出さないようにする。
// パネル（ドック）は中身を枠で切るため、ふつうの absolute だとメニューが見切れていた。
import { createElement, useLayoutEffect, useRef, type HTMLAttributes } from "react";

const GAP = 6;
const MARGIN = 8;

/** ref をメニューの要素に付ける。open の間、親（ボタンを含む要素）に合わせて位置を決め直す */
export function usePopup<T extends HTMLElement>(open: boolean, align: "right" | "left" = "right") {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    const place = () => {
      const anchor = el.parentElement;
      if (!anchor) return;
      const a = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      el.style.position = "fixed";
      el.style.zIndex = "1000";
      el.style.right = "auto";
      el.style.bottom = "auto";
      el.style.maxHeight = "";
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      let left = align === "right" ? a.right - w : a.left;
      left = Math.max(MARGIN, Math.min(left, vw - w - MARGIN));
      const below = vh - a.bottom - GAP - MARGIN;
      const above = a.top - GAP - MARGIN;
      let top: number;
      if (h <= below || below >= above) {
        top = a.bottom + GAP;
        if (h > below) el.style.maxHeight = `${Math.max(120, below)}px`;
      } else {
        const room = Math.min(h, above);
        if (h > above) el.style.maxHeight = `${Math.max(120, above)}px`;
        top = a.top - GAP - room;
      }
      el.style.top = `${Math.max(MARGIN, top)}px`;
      el.style.left = `${left}px`;
      el.style.overflowY = el.style.maxHeight ? "auto" : "";
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      ro.disconnect();
    };
  }, [open, align]);
  return ref;
}

/** usePopup を付けた div。開いている間だけ描く所（{open && <Pop …>}）や、<details> の中で使う */
export function Pop({ align = "right", ...props }: HTMLAttributes<HTMLDivElement> & { align?: "right" | "left" }) {
  const ref = usePopup<HTMLDivElement>(true, align);
  return createElement("div", { ...props, ref });
}
