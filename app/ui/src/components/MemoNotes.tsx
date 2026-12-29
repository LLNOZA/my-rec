// 17.84 会議のメモの読み込み・自動保存と、リッチテキスト欄（会議中と会議のあとで共通）
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { api, errorMessage, on } from "../api";
import { notesSaver, type NotesSaver } from "../notesSaver";
import type { MemoEditorProps } from "./MemoEditor";
import { toast } from "./Toast";

const Editor = lazy(() => import("./MemoEditor"));

export function MemoEditor(p: MemoEditorProps) {
  return (
    <Suspense fallback={<div className="memo-ed" aria-busy="true"><div className="memo-body">{p.value}</div></div>}>
      <Editor {...p} />
    </Suspense>
  );
}

/** 会議のメモ：読み込み・自動保存・ほかの端末からの取り込み */
export function useMeetingNotes(meetingId: string, initial: string): NotesSaver {
  const [saver] = useState(() => {
    const s = notesSaver(meetingId, initial, (v) => api.setMeetingExtra(meetingId, "notes", v));
    s.onError = (e) => toast(`メモを保存できませんでした：${errorMessage(e)}`);
    return s;
  });
  useSyncExternalStore(saver.subscribe, () => `${saver.state}\n${saver.value}`);
  // 会議を読み直して、メモが変わっていたら取り込む（MCP からの書き足しなど）
  useEffect(() => saver.receive(initial, true), [initial]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const off = on("extra_changed", (e) => {
      if (e.meetingId === meetingId && e.key === "notes" && e._remote) saver.receive(typeof e.value === "string" ? e.value : "");
    });
    // 画面を離れる・窓を隠す・つながり直したときは、待たずに保存する
    const now = () => void saver.flush();
    const hidden = () => document.visibilityState === "hidden" && now();
    window.addEventListener("pagehide", now);
    window.addEventListener("online", now);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      off();
      window.removeEventListener("pagehide", now);
      window.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", hidden);
      now();
    };
  }, [meetingId, saver]);
  return saver;
}

export function NotesState({ notes }: { notes: NotesSaver }) {
  if (notes.state === "error")
    return (
      <span className="memo-state error-text small" role="alert">
        保存できていません（自動でやり直します）
        <button type="button" className="btn btn-sm" onClick={() => void notes.flush()}>
          いま保存
        </button>
      </span>
    );
  return (
    <span className="memo-state muted small" aria-live="polite">
      {notes.state === "saved" ? (notes.value ? "保存済み" : "") : notes.state === "saving" ? "保存しています…" : "入力中"}
    </span>
  );
}
