import { useEffect, useState } from "react";

/** 知らせに付けるボタン（「元に戻す」など） */
export interface ToastAction {
  label: string;
  onClick: () => void;
}
type Msg = { text: string; action?: ToastAction };
type Listener = (m: Msg) => void;
const listeners = new Set<Listener>();

/** 画面下に短い知らせを出す（コピーしました など）。action を付けると、少し長く出してボタンを付ける */
export function toast(msg: string, action?: ToastAction) {
  listeners.forEach((l) => l({ text: msg, action }));
}

export function ToastHost() {
  const [msg, setMsg] = useState<Msg | null>(null);
  useEffect(() => {
    let t: number | undefined;
    const l: Listener = (m) => {
      setMsg(m);
      clearTimeout(t);
      t = window.setTimeout(() => setMsg(null), m.action ? 8000 : 2600);
    };
    listeners.add(l);
    return () => {
      listeners.delete(l);
      clearTimeout(t);
    };
  }, []);
  return (
    <div role="status" aria-live="polite">
      {msg && (
        <div className="toast">
          {msg.text}
          {msg.action && (
            <button
              type="button"
              className="toast-action"
              onClick={() => {
                msg.action?.onClick();
                setMsg(null);
              }}
            >
              {msg.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
