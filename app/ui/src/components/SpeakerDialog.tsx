import { useEffect, useRef, useState } from "react";
import type { Speaker } from "../types";

/** 字幕の話者のまとまり：同じ話者（自分／ブラウザ音声）で、同じ名前の発言 */
export interface SpeakerGroup {
  key: string;
  speaker: Speaker;
  /** 今の話者名（直していなければ null） */
  name: string | null;
  /** 画面に出す名前 */
  label: string;
  count: number;
}

// ---- ほかの会議でも使う名前（17.2）。この端末に覚える ----
const ALIAS_KEY = "myrec.speakerAliases";
export function loadAliases(): Record<string, string> {
  try {
    const v = JSON.parse(localStorage.getItem(ALIAS_KEY) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, string>) : {};
  } catch {
    return {};
  }
}
export function saveAlias(from: string, to: string | null) {
  try {
    const a = loadAliases();
    if (to) a[from] = to;
    else delete a[from];
    localStorage.setItem(ALIAS_KEY, JSON.stringify(a));
  } catch {
    /* 覚えられなくても、この会議の名前は直っている */
  }
}
/** 覚えてよい話者か：「ブラウザ音声」（相手がまとめて入る）は会議ごとに違うので覚えない */
export const canRemember = (g: SpeakerGroup) => g.speaker === "me" || !!g.name;

interface Props {
  group: SpeakerGroup | null;
  /** 名前の候補（参加者・ほかの話者名） */
  suggestions: string[];
  onSave: (g: SpeakerGroup, to: string, remember: boolean) => Promise<void>;
  onClose: () => void;
}

export function SpeakerDialog({ group, suggestions, onSave, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (group) {
      setName(group.name ?? "");
      setRemember(canRemember(group));
      if (!d.open) d.showModal();
    } else if (d.open) d.close();
  }, [group]);
  if (!group) return <dialog ref={ref} className="confirm" />;
  const save = async (to: string) => {
    setBusy(true);
    try {
      await onSave(group, to.trim(), remember && canRemember(group));
      onClose();
    } finally {
      setBusy(false);
    }
  };
  const opts = [...new Set(suggestions.filter((s) => s && s !== group.label))];
  return (
    <dialog
      ref={ref}
      className="confirm speaker-dialog"
      aria-labelledby="spk-title"
      onCancel={(e) => (e.preventDefault(), onClose())}
      onKeyDown={(e) => e.key === "Escape" && e.stopPropagation()}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim() && name.trim() !== group.label) void save(name);
        }}
      >
        <h2 id="spk-title">話者名を直す</h2>
        <p>
          「{group.label}」の発言 {group.count}件を、まとめて新しい名前にします。書き出しと要約にも使います。
        </p>
        <label className="field">
          新しい名前
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} list="spk-suggest" maxLength={60} autoFocus placeholder="例：佐藤 花子" />
          <datalist id="spk-suggest">
            {opts.map((o) => (
              <option key={o} value={o} />
            ))}
          </datalist>
        </label>
        {opts.length > 0 && (
          <div className="spk-picks" role="group" aria-label="候補">
            {opts.slice(0, 8).map((o) => (
              <button key={o} type="button" className="btn btn-sm" aria-pressed={name === o} onClick={() => setName(o)}>
                {o}
              </button>
            ))}
          </div>
        )}
        {canRemember(group) && (
          <label className="check spk-remember">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            ほかの会議でも「{group.label}」をこの名前にする（この端末で覚えます）
          </label>
        )}
        <div className="dialog-actions">
          {group.name && (
            <button type="button" className="btn btn-md spk-reset" onClick={() => void save("")} disabled={busy}>
              元の名前に戻す
            </button>
          )}
          <button type="button" className="btn btn-md" onClick={onClose}>
            やめる
          </button>
          <button type="submit" className="btn btn-md btn-primary" disabled={busy || !name.trim() || name.trim() === group.label}>
            {busy ? "直しています…" : "直す"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
