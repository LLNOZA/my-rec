// 17.84 会議のメモの読み込み・自動保存と、リッチテキスト欄（会議中と会議のあとで共通）
import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { api, errorMessage, on } from "../api";
import { appendNote, notesSaver, type NotesSaver } from "../notesSaver";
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

/** メモの末尾に足して、戻せるようにする（17.88） */
export function putIntoMemo(meetingId: string, text: string) {
  const undo = appendNote(meetingId, text);
  if (undo) toast("メモに入れました", { label: "元に戻す", onClick: undo });
  else toast("メモに入れられませんでした。メモの欄を出してから、もう一度押してください");
}

const ACTION = "決まったことと、次にやること（担当と期限が分かれば添えて、チェックで）をまとめる";
const RECIPES: Record<"live" | "done", [label: string, instruction: string][]> = {
  live: [
    ["ここまでをまとめる", "ここまでの話を、話題ごとの見出しと箇条書きでまとめる"],
    ["決まったこと・やること", `ここまでで${ACTION}`],
    ["直近の話だけ", "直近 5 分ほどの話だけを、箇条書きでまとめる"],
  ],
  done: [
    ["議事録にする", "会議全体を議事録としてまとめる。話題ごとの見出しと要点、決まったこと、次にやること（チェックで。担当と期限が分かれば添える）"],
    ["決まったこと・やること", ACTION],
    ["相手の要望・懸念", "相手の要望・懸念・宿題にされたことをまとめる"],
    ["数字・日付・固有名詞", "話に出た金額・数量・日付・会社名・人名・製品名を、何の話かが分かるように並べる"],
  ],
};

/** AI でメモを書く（17.88）：形を選ぶか、書いてほしいことを打つと、字幕をもとにした下書きがメモの末尾に入る */
export function MemoAI({ meetingId, live, disabled }: { meetingId: string; live: boolean; disabled?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [text, setText] = useState("");
  const run = async (label: string, instruction: string) => {
    if (busy || !instruction.trim()) return;
    setBusy(label);
    try {
      putIntoMemo(meetingId, await api.draftMemo(meetingId, instruction.trim()));
      setText("");
    } catch (e) {
      toast(`AI でメモを書けませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(null);
    }
  };
  return (
    <form
      className="memo-ai"
      aria-label="AI でメモを書く"
      onSubmit={(e) => {
        e.preventDefault();
        void run("指示", text);
      }}
    >
      <span className="memo-ai-label">AI で書く</span>
      {RECIPES[live ? "live" : "done"].map(([label, instruction]) => (
        <button key={label} type="button" className="btn btn-sm" disabled={disabled || !!busy} title="字幕をもとに Claude が書いて、メモの末尾に足します" onClick={() => void run(label, instruction)}>
          {busy === label ? "書いています…" : label}
        </button>
      ))}
      <input className="input" value={text} maxLength={2000} disabled={disabled || !!busy} placeholder={disabled ? "字幕ができると使えます" : busy === "指示" ? "書いています…" : "書いてほしいことを打って Enter"} aria-label="AI に書いてほしいこと" onChange={(e) => setText(e.target.value)} />
    </form>
  );
}
