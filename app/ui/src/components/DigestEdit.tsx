// 17.85 要約・議事メモを画面で直す。書きかけのまま離れても（戻る・閉じる・別の会議へ）保存する
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { IssueStatus, MinutesData, SummaryData } from "../types";

type Draft<T> = { value: T; set: (p: Partial<T>) => void };

/** 書きかけの箱。やめる・保存のほかで外れたときは、変えていれば保存する */
function EditFrame<T extends object>({ initial, save, onClose, children }: { initial: T; save: (v: T) => Promise<boolean>; onClose: () => void; children: (d: Draft<T>) => ReactNode }) {
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);
  const latest = useRef({ value, save, open: true });
  latest.current.value = value;
  latest.current.save = save;
  const first = useRef(JSON.stringify(initial));
  const changed = () => JSON.stringify(latest.current.value) !== first.current;
  useEffect(() => {
    const l = latest.current;
    l.open = true;
    return () => {
      if (l.open && changed()) void l.save(l.value);
    };
  }, []);
  const submit = async () => {
    setSaving(true);
    const ok = !changed() || (await save(value));
    setSaving(false);
    // 失敗したら、書いたものを残して開いたままにする
    if (!ok) return;
    latest.current.open = false;
    onClose();
  };
  return (
    <form
      className="digest-edit"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void submit();
        }
      }}
    >
      {children({ value, set: (p) => setValue((v) => ({ ...v, ...p })) })}
      <div className="digest-edit-bar">
        <span className="hint">⌘Enter で保存</span>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            latest.current.open = false;
            onClose();
          }}
        >
          やめる
        </button>
        <button type="submit" className="btn btn-sm btn-primary" disabled={saving}>
          {saving ? "保存しています…" : "保存"}
        </button>
      </div>
    </form>
  );
}

const rowsFor = (s: string, min = 1) => Math.max(min, s.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / 38)), 0));

function Area({ label, value, onChange, min = 2, hideLabel }: { label: string; value: string; onChange: (v: string) => void; min?: number; hideLabel?: boolean }) {
  return (
    <label className="digest-field">
      <span className={hideLabel ? "sr-only" : "digest-label"}>{label}</span>
      <textarea className="textarea" rows={rowsFor(value, min)} value={value} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

function Lines<T extends { text: string }>({ label, items, blank, onChange }: { label: string; items: T[]; blank: () => T; onChange: (l: T[]) => void }) {
  return (
    <fieldset className="digest-lines">
      <legend className="digest-label">{label}</legend>
      {items.map((it, i) => (
        <div className="digest-line" key={i}>
          <textarea className="textarea" rows={rowsFor(it.text)} aria-label={`${label} ${i + 1}`} value={it.text} onChange={(e) => onChange(items.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))} />
          <button type="button" className="todo-del" aria-label={`${label} ${i + 1} を消す`} onClick={() => onChange(items.filter((_, j) => j !== i))}>
            ×
          </button>
        </div>
      ))}
      <button type="button" className="btn btn-sm digest-add" onClick={() => onChange([...items, blank()])}>
        ＋ 足す
      </button>
    </fieldset>
  );
}

const filled = <T extends { text: string }>(l: T[]) => l.map((x) => ({ ...x, text: x.text.trim() })).filter((x) => x.text);

type SummaryPart = Pick<SummaryData, "overview" | "decisions" | "issues">;
export function SummaryEdit({ initial, save, onClose }: { initial: SummaryPart; save: (v: SummaryPart) => Promise<boolean>; onClose: () => void }) {
  const { overview, decisions, issues } = initial;
  return (
    <EditFrame initial={{ overview, decisions, issues }} save={(v) => save({ overview: v.overview.trim(), decisions: filled(v.decisions), issues: filled(v.issues) })} onClose={onClose}>
      {({ value, set }) => (
        <>
          <Area label="概要" value={value.overview} min={3} onChange={(overview) => set({ overview })} />
          <Lines label="決まったこと" items={value.decisions} blank={() => ({ text: "", ms: null })} onChange={(decisions) => set({ decisions })} />
          <Lines label="課題" items={value.issues} blank={() => ({ text: "", ms: null })} onChange={(issues) => set({ issues })} />
        </>
      )}
    </EditFrame>
  );
}

type MinutesPart = Omit<MinutesData, "todos">;
export function MinutesEdit({ initial, save, onClose }: { initial: MinutesData; save: (v: MinutesPart) => Promise<boolean>; onClose: () => void }) {
  const { todos: _, pending, ...rest } = initial;
  return (
    <EditFrame
      initial={{ ...rest, pending: pending.map((text) => ({ text })) }}
      save={(v) =>
        save({
          purpose: v.purpose.trim(),
          decisions: filled(v.decisions),
          topics: v.topics.map((t) => ({ ...t, title: t.title.trim(), body: t.body.trim() })).filter((t) => t.title || t.body),
          pending: filled(v.pending).map((p) => p.text),
          next: v.next.trim(),
        })
      }
      onClose={onClose}
    >
      {({ value, set }) => (
        <>
          <Area label="目的" value={value.purpose} onChange={(purpose) => set({ purpose })} />
          <Lines label="決定事項" items={value.decisions} blank={() => ({ text: "", at: "" })} onChange={(decisions) => set({ decisions })} />
          <fieldset className="digest-lines">
            <legend className="digest-label">論点ごとの議論</legend>
            {value.topics.map((t, i) => {
              const put = (p: Partial<typeof t>) => set({ topics: value.topics.map((x, j) => (j === i ? { ...x, ...p } : x)) });
              return (
                <div className="digest-topic" key={i}>
                  <div className="digest-line">
                    <input className="input" aria-label={`論点 ${i + 1} の題`} value={t.title} onChange={(e) => put({ title: e.target.value })} />
                    <select className="select" aria-label={`論点 ${i + 1} の状態`} value={t.status} onChange={(e) => put({ status: e.target.value as IssueStatus })}>
                      <option value="decided">決定</option>
                      <option value="discussing">結論なし</option>
                      <option value="pending">保留</option>
                    </select>
                    <button type="button" className="todo-del" aria-label={`論点 ${i + 1} を消す`} onClick={() => set({ topics: value.topics.filter((_, j) => j !== i) })}>
                      ×
                    </button>
                  </div>
                  <Area label={`論点 ${i + 1} の内容`} hideLabel value={t.body} onChange={(body) => put({ body })} />
                </div>
              );
            })}
            <button type="button" className="btn btn-sm digest-add" onClick={() => set({ topics: [...value.topics, { title: "", status: "discussing", body: "" }] })}>
              ＋ 足す
            </button>
          </fieldset>
          <Lines label="保留" items={value.pending} blank={() => ({ text: "" })} onChange={(pending) => set({ pending })} />
          <Area label="次回" value={value.next} min={1} onChange={(next) => set({ next })} />
        </>
      )}
    </EditFrame>
  );
}
