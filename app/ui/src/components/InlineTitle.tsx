// 会議名をその場で直す（Notion のように、押すとそのまま書き換えられる）。Enter か外を押すと保存、Esc で戻す
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";

export interface InlineTitleHandle {
  focus: () => void;
}

export const InlineTitle = forwardRef<InlineTitleHandle, {
  value: string;
  onSave: (title: string) => Promise<void>;
  className?: string;
  label?: string;
}>(function InlineTitle({ value, onSave, className, label = "会議名" }, ref) {
  const [draft, setDraft] = useState(value);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const editing = useRef(false);

  // 外で変わったら（同期など）、書いている途中でなければ合わせる
  useEffect(() => {
    if (!editing.current) setDraft(value);
  }, [value]);

  useImperativeHandle(ref, () => ({
    focus: () => {
      input.current?.focus();
      input.current?.select();
    },
  }));

  const commit = async () => {
    editing.current = false;
    const t = draft.trim();
    if (!t) {
      setDraft(value);
      return;
    }
    if (t === value) {
      setDraft(value);
      return;
    }
    setSaving(true);
    try {
      await onSave(t);
      setDraft(t);
    } catch {
      setDraft(value);
    } finally {
      setSaving(false);
    }
  };

  return (
    <input
      ref={input}
      className={`inline-title ${className ?? ""}`}
      aria-label={label}
      title="押すと名前を変えられます"
      value={draft}
      disabled={saving}
      size={Math.max(4, [...draft].reduce((n, ch) => n + (ch.charCodeAt(0) > 0xff ? 2 : 1), 0) + 1)}
      onFocus={() => (editing.current = true)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return; // 変換の確定の Enter では保存しない
        if (e.key === "Enter") {
          e.preventDefault();
          input.current?.blur();
        } else if (e.key === "Escape") {
          e.preventDefault();
          editing.current = false;
          setDraft(value);
          // 戻した値で blur しても保存しない
          requestAnimationFrame(() => input.current?.blur());
        }
      }}
    />
  );
});
