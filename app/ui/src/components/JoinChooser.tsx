// 会議に参加するボタン（Mac アプリ）。押すと「参加だけする／参加して記録する／参加してボットを呼ぶ」を選ぶ。
// ブラウザ版・記録できない所では、これまでどおりのリンク。
// 予定の詳細は JoinActions：選ばせずに「参加して記録」「参加だけ」「…」を並べる（17.102）。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, isTauri } from "../api";
import { Pop } from "./usePopup";

/** 会議の URL を、ふだんのブラウザで開く */
export function openMeetingUrl(url: string) {
  if (isTauri) void api.openExternal(url).catch(() => {});
  else window.open(url, "_blank", "noopener");
}

/** ボタンの下に出すメニュー。外を押すか Esc で閉じる */
function useMenu() {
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
  return { open, setOpen, box };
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
  const { open, setOpen, box } = useMenu();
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

const COPY_TITLE = "題名・日時・会議 URL・場所を、相手に送れる文でコピーする";

/** 予定の詳細の、参加と共有のボタン。記録できないとき（ブラウザ版・もう記録がある）は「参加」と「共有用にコピー」だけ */
export function JoinActions({
  href,
  note,
  onRecord,
  onRecordHere,
  onCopy,
}: {
  href: string | null | undefined;
  /** ボタンの下に出す、会議の種類と入るアカウント */
  note: string;
  onRecord?: (bot: boolean) => void;
  /** ブラウザ版：会議は開かずに記録だけ始める（会議のタブは先に「参加」で開いておき、共有するタブに選ぶ） */
  onRecordHere?: (bot: boolean) => void;
  onCopy: () => void;
}) {
  const { open, setOpen, box } = useMenu();
  const copy = <button type="button" className="btn btn-sm" title={COPY_TITLE} onClick={onCopy}>共有用にコピー</button>;
  const here = onRecordHere && (
    <button type="button" className="btn btn-sm btn-primary" title="このブラウザで文字起こしする。オンライン会議は、先に「参加」で開いたタブを、共有するタブに選ぶ" onClick={() => onRecordHere(false)}>記録する</button>
  );
  if (!href) return <div className="join-actions">{here}{copy}</div>;
  const record = (bot: boolean) => {
    setOpen(false);
    if (onRecordHere) return onRecordHere(bot);
    openMeetingUrl(href);
    onRecord?.(bot);
  };
  const more = (
    <span className="join-chooser" ref={box}>
      <button type="button" className="btn btn-sm" aria-label="ほかの操作" title="ほかの操作" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)}>…</button>
      {open && (
        <Pop align="left" className="menu join-menu" role="menu" aria-label="ほかの操作">
          <button type="button" role="menuitem" className="menu-item join-item" onClick={() => record(true)}>
            <span>{onRecordHere ? "ボットを呼ぶ" : "参加してボットを呼ぶ"}</span>
            <span className="muted small">ボットが入って録音</span>
          </button>
          <button type="button" role="menuitem" className="menu-item join-item" title={COPY_TITLE} onClick={() => (setOpen(false), onCopy())}>
            <span>共有用にコピー</span>
            <span className="muted small">題名・日時・URL・場所</span>
          </button>
        </Pop>
      )}
    </span>
  );
  return (
    <div className="join-actions">
      {onRecord ? (
        <>
          <button type="button" className="btn btn-sm btn-primary" title="会議を開いて、この Mac で文字起こしする" onClick={() => record(false)}>参加して記録</button>
          <button type="button" className="btn btn-sm" title="会議を開くだけ。記録しない" onClick={() => openMeetingUrl(href)}>参加だけ</button>
          {more}
        </>
      ) : here ? (
        <>
          {here}
          <a className="btn btn-sm" href={href} target="_blank" rel="noreferrer" title="会議を別のタブで開く">参加</a>
          {more}
        </>
      ) : (
        <>
          <a className="btn btn-sm btn-primary" href={href} target="_blank" rel="noreferrer">参加</a>
          {copy}
        </>
      )}
      <span className="join-note muted small">{note}</span>
    </div>
  );
}
