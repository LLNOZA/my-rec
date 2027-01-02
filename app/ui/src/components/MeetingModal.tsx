import { useEffect, useRef } from "react";
import { MeetingScreen } from "../screens/MeetingScreen";
import { inEvent } from "../eventPlace";
import { closeMeetingModal, expandMeetingModal, switchMeetingInModal } from "../router";

/** 入力中（字幕の手直し・題名・検索など）は、キーを横取りしない */
function typing(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

/** 一覧・カレンダーの上に重ねて出す会議の詳細。Esc・外側・×で閉じ、↑↓で前後の会議へ */
export function MeetingModal({ id, ids }: { id: string; ids: string[] }) {
  const panel = useRef<HTMLDivElement>(null);
  const i = ids.indexOf(id);
  const prev = i > 0 ? ids[i - 1] : null;
  const next = i >= 0 && i < ids.length - 1 ? ids[i + 1] : null;

  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
  }, [id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typing(e.target) || inEvent(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      // 開いているメニュー・確認の窓は、先にそちらが Esc で閉じる
      if (e.key === "Escape" && !document.querySelector(".menu, dialog[open]")) {
        e.preventDefault();
        closeMeetingModal();
      } else if (e.key === "ArrowUp" && prev) {
        e.preventDefault();
        switchMeetingInModal(prev);
      } else if (e.key === "ArrowDown" && next) {
        e.preventDefault();
        switchMeetingInModal(next);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prev, next]);

  return (
    <div
      className="mm-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeMeetingModal();
      }}
    >
      <div ref={panel} className="mm-panel" role="dialog" aria-modal="true" aria-label="会議の詳細" tabIndex={-1}>
        <div className="mm-bar">
          <button type="button" className="btn btn-sm btn-icon" aria-label="前の会議（↑）" title="前の会議（↑）" disabled={!prev} onClick={() => prev && switchMeetingInModal(prev)}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 10l5-5 5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          <button type="button" className="btn btn-sm btn-icon" aria-label="次の会議（↓）" title="次の会議（↓）" disabled={!next} onClick={() => next && switchMeetingInModal(next)}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 6l5 5 5-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
          {i >= 0 && ids.length > 1 && (
            <span className="small muted mono">
              {i + 1} / {ids.length}
            </span>
          )}
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn-sm" onClick={expandMeetingModal}>
            全画面で開く
          </button>
          <button type="button" className="btn btn-sm btn-icon" aria-label="閉じる（Esc）" title="閉じる（Esc）" onClick={closeMeetingModal}>
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
          </button>
        </div>
        <MeetingScreen key={id} id={id} />
      </div>
    </div>
  );
}
