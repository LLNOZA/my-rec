// 会議に参加するボタン（Mac アプリ）。押すと「参加だけする／参加して記録する／参加してボットを呼ぶ」を選ぶ。
// ブラウザ版・記録できない所では、これまでどおりのリンク。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, isTauri } from "../api";
import { Pop } from "./usePopup";

/** 会議の URL を、ふだんのブラウザで開く */
export function openMeetingUrl(url: string) {
  if (isTauri) void api.openExternal(url).catch(() => {});
  else window.open(url, "_blank", "noopener");
}

export function JoinChooser({
  href,
  className,
  title,
  children,
  onRecord,
  canBot = true,
}: {
  /** 開ける URL（安全でないと判断されたものは空） */
  href: string | null | undefined;
  className: string;
  title?: string | null;
  children: ReactNode;
  /** 記録を始める（bot：録音ボットを呼ぶ）。ないときは選ばせずに開く */
  onRecord?: (bot: boolean) => void;
  canBot?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const out = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", out, true);
    document.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("mousedown", out, true);
      document.removeEventListener("keydown", esc, true);
    };
  }, [open]);
  if (!href) return null;
  if (!onRecord) {
    return (
      <a className={className} href={href} target="_blank" rel="noreferrer" title={title ?? undefined}>
        {children}
      </a>
    );
  }
  const url = href;
  const pick = (rec: null | boolean) => {
    setOpen(false);
    openMeetingUrl(url);
    if (rec !== null) onRecord(rec);
  };
  return (
    <span className="join-chooser" ref={box}>
      <button type="button" className={className} title={title ?? undefined} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {children}
      </button>
      {open && (
        <Pop align="left" className="menu join-menu" role="menu" aria-label="参加のしかた">
          <button type="button" role="menuitem" className="menu-item join-item" onClick={() => pick(false)}>
            <span>参加して記録する</span>
            <span className="muted small">この Mac で文字起こし</span>
          </button>
          {canBot && (
            <button type="button" role="menuitem" className="menu-item join-item" onClick={() => pick(true)}>
              <span>参加してボットを呼ぶ</span>
              <span className="muted small">ボットが入って録音</span>
            </button>
          )}
          <button type="button" role="menuitem" className="menu-item join-item" onClick={() => pick(null)}>
            <span>参加だけする</span>
            <span className="muted small">記録しない</span>
          </button>
        </Pop>
      )}
    </span>
  );
}
