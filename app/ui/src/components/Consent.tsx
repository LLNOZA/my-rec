// 録音の告知（調査レポート P0）：ボットなしで録るので相手からは見えない。始める前に伝えたかを確かめ、告知文をコピーできるようにする。
import { useEffect, useRef, useState } from "react";

export const CONSENT_TEXT = "この会議は、議事録作成のため myrec で録音・文字起こしをしています。";
const SKIP_KEY = "myrec.consentSkip";

function skipped(): boolean {
  try {
    return localStorage.getItem(SKIP_KEY) === "1";
  } catch {
    return false;
  }
}

const TRANSLATION_NOTICE = "この会議では、発言を文字にしてClaudeで日英に翻訳し、字幕を画面共有します。\nWe’ll transcribe the conversation, use Claude to translate between Japanese and English, and share the captions on screen.";

export async function copyConsent(translating = false): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(translating ? CONSENT_TEXT + "\n" + TRANSLATION_NOTICE : CONSENT_TEXT);
    return true;
  } catch {
    return false;
  }
}

/** 開始の前に確かめる。ask() は「伝えたので開始」で true、「やめる」で false（確認しない設定なら即 true） */
export function useConsent(): [JSX.Element, () => Promise<boolean>] {
  const [open, setOpen] = useState(false);
  const resolver = useRef<((ok: boolean) => void) | null>(null);
  const ask = () => {
    if (skipped()) return Promise.resolve(true);
    setOpen(true);
    return new Promise<boolean>((r) => (resolver.current = r));
  };
  const done = (ok: boolean, skip: boolean) => {
    setOpen(false);
    if (ok && skip) {
      try {
        localStorage.setItem(SKIP_KEY, "1");
      } catch {
        /* */
      }
    }
    resolver.current?.(ok);
    resolver.current = null;
  };
  return [<ConsentDialog key="consent" open={open} onDone={done} />, ask];
}

function ConsentDialog({ open, onDone }: { open: boolean; onDone: (ok: boolean, skip: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [skip, setSkip] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      setCopied(false);
      d.showModal();
    }
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="confirm consent" aria-labelledby="consent-title" onCancel={(e) => (e.preventDefault(), onDone(false, false))}>
      <h2 id="consent-title">参加者に録音を伝えましたか？</h2>
      <p>myrec は会議の音声を取り込んで文字にします。ほかの参加者からは見えないので、始める前に一言伝えてください。チャットに貼るなら、この文をどうぞ。</p>
      <div className="consent-text">
        <span>{CONSENT_TEXT}</span>
        <button type="button" className="btn btn-sm" onClick={() => void copyConsent().then((ok) => setCopied(ok))}>
          {copied ? "コピーしました" : "コピー"}
        </button>
      </div>
      <label className="check" style={{ fontSize: 13 }}>
        <input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} />
        <span>次からは確認しない</span>
      </label>
      <div className="dialog-actions">
        <button type="button" className="btn btn-md" onClick={() => onDone(false, false)}>
          やめる
        </button>
        <button type="button" className="btn btn-md btn-primary" onClick={() => onDone(true, skip)} autoFocus>
          伝えたので開始
        </button>
      </div>
    </dialog>
  );
}
