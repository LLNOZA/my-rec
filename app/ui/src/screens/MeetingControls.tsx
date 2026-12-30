import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../components/Icon";

export type MeetingPanel = "mic" | "import" | "bot" | "record" | "today" | "fields";
type Props = {
  historyOpen: boolean;
  toggle: () => void;
  open: (panel: MeetingPanel) => void;
  start: () => void;
  busy: "tr" | "bot" | null;
  startHint: string;
};

export function MeetingControls({ historyOpen, toggle, open, start, busy, startHint }: Props) {
  // 初回の描画でヘッダーと会議画面が同時に作られる。
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const [fold, setFold] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setActions(document.getElementById("meeting-actions"));
    setFold(document.getElementById("meeting-history-toggle"));
  }, []);
  const foldLabel = historyOpen ? "一覧を閉じる" : "一覧を表示";
  return (
    <>
      {fold && createPortal(
        <button type="button" className="mm-btn mm-ghost mm-sm mh-toggle" aria-controls="mh-history" aria-expanded={historyOpen}
          aria-label={foldLabel} title={foldLabel} onClick={toggle}>
          <Icon name="panel-left" />
        </button>, fold)}
      {actions && createPortal(
        <div className="mh-actions" role="group" aria-label="会議の操作">
          <button type="button" className="mm-btn mm-ghost" aria-label="音声の確認" title="音声の確認" onClick={() => open("mic")}>
            <Icon name="mic" /><span>音声の確認</span>
          </button>
          <button type="button" className="mm-btn mm-ghost" aria-label="取り込む" title="録音・文字起こしを取り込む" onClick={() => open("import")}>
            <Icon name="upload" /><span>取り込む</span>
          </button>
          <button type="button" className="mm-btn mm-secondary" aria-label="録音ボットを呼ぶ" title="録音ボットを呼ぶ" onClick={() => open("bot")} disabled={busy !== null}>
            <Icon name="bot" /><span>録音ボット<span>を呼ぶ</span></span>
          </button>
          <div className="mh-start">
            <button type="button" className="mm-btn mm-primary" title={startHint} onClick={start}
              disabled={busy !== null} aria-busy={busy === "tr"} aria-label={busy === "tr" ? "開始しています…" : "今すぐ記録"}>
              <Icon name="audio-lines" /><span>{busy === "tr" ? "開始中…" : <><span>今すぐ</span>記録</>}</span>
            </button>
            <button type="button" className="mm-btn mm-primary" title="会議名・録り方を指定" aria-label="会議名・録り方を指定"
              aria-haspopup="dialog" disabled={busy !== null} onClick={() => open("record")}>
              <Icon name="chevron-down" />
            </button>
          </div>
        </div>, actions)}
    </>
  );
}

export function MeetingDialog({ title, wide, close, children }: {
  title: string; wide?: boolean; close: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!;
    box.showModal();
    box.querySelector<HTMLElement>("[data-initial]")?.focus();
    return () => box.close();
  }, []);
  return (
    <dialog ref={ref} className={`mm-dialog mh-dialog${wide ? " mh-wide" : ""}`} aria-label={title}
      onCancel={(e) => { e.preventDefault(); close(); }}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        const r = e.currentTarget.getBoundingClientRect();
        if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
      }}>
      <div className="mh-line">
        <h2>{title}</h2>
        <button type="button" className="mm-btn mm-ghost mm-sm" aria-label="閉じる" onClick={close}><Icon name="x" /></button>
      </div>
      {children}
    </dialog>
  );
}
