import { useRef, useState } from "react";
import { clock } from "../format";
import type { Todo } from "../digest";
import { toast } from "./Toast";

type Change = (change: (l: Todo[]) => Todo[]) => Promise<boolean>;
const same = (a: Todo, b: Todo) => a.text === b.text && (a.owner || null) === (b.owner || null) && (a.due || null) === (b.due || null);
/** 並びが変わっていても、押した宿題を見つける（別の端末で足された・消されたとき） */
const at = (l: Todo[], i: number, t: Todo) => (l[i] && same(l[i], t) ? i : l.findIndex((x) => same(x, t)));

/** 次にやること（17.85）：完了・直す・担当・期限・足す・消す。AI が拾ったものも自分で足したものも同じ扱い */
export function TodoList({ todos, change, people, start, onJump, canAdd = true }: { todos: Todo[]; change: Change; people: string[]; canAdd?: boolean; start?: Date; onJump?: (ms: number) => void }) {
  const [editing, setEditing] = useState<number | null>(null);
  const [text, setText] = useState("");
  const patch = (i: number, t: Todo, p: Partial<Todo>) =>
    change((l) => {
      const k = at(l, i, t);
      return k < 0 ? l : l.map((x, j) => (j === k ? { ...x, ...p, touched: true } : x));
    });
  const remove = (i: number, t: Todo) => {
    void change((l) => {
      const k = at(l, i, t);
      return k < 0 ? l : l.filter((_, j) => j !== k);
    }).then((ok) => ok && toast("消しました", { label: "元に戻す", onClick: () => void change((l) => [...l.slice(0, i), { ...t, touched: true }, ...l.slice(i)]) }));
  };
  const add = () => {
    const v = text.trim();
    if (!v) return;
    setText("");
    void change((l) => [...l, { text: v, owner: null, due: null, ms: null, touched: true }]).then((ok) => !ok && setText((cur) => cur || v));
  };
  return (
    <div className="todo-list">
      {todos.length > 0 && (
        <ul>
          {todos.map((t, i) =>
            editing === i ? (
              <TodoEditor
                key={i}
                todo={t}
                people={people}
                onDone={(p) => {
                  setEditing(null);
                  if (p) void patch(i, t, p);
                }}
              />
            ) : (
              <li key={i} className={`todo-row${t.done ? " done" : ""}`}>
                <input type="checkbox" checked={!!t.done} aria-label={`「${t.text}」を完了にする`} onChange={(e) => void patch(i, t, { done: e.target.checked })} />
                <button type="button" className="todo-text" title="押すと、内容・担当・期限を直せます" onClick={() => setEditing(i)}>
                  <span className="t">{t.text}</span>
                  {t.owner && <span className="todo-tag">{t.owner}</span>}
                  {t.due && <span className="todo-tag due">{t.due}</span>}
                  {t.tentative && <span className="badge badge-meta">要確認</span>}
                </button>
                {t.ms != null && start && onJump && (
                  <button type="button" className="ask-time" title="この場面の字幕へ" onClick={() => onJump(t.ms!)}>
                    {clock(start, t.ms).slice(0, 5)}
                  </button>
                )}
                <button type="button" className="todo-del" aria-label={`「${t.text}」を消す`} title="消す" onClick={() => remove(i, t)}>
                  ×
                </button>
              </li>
            ),
          )}
        </ul>
      )}
      {canAdd && <form
        className="todo-add"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <span aria-hidden="true">＋</span>
        <input value={text} maxLength={500} placeholder="やることを足す（Enter で追加）" aria-label="次にやることを足す" onChange={(e) => setText(e.target.value)} onBlur={add} />
      </form>}
    </div>
  );
}

function TodoEditor({ todo, people, onDone }: { todo: Todo; people: string[]; onDone: (p: Partial<Todo> | null) => void }) {
  const [v, setV] = useState({ text: todo.text, owner: todo.owner ?? "", due: todo.due ?? "" });
  const ended = useRef(false);
  const finish = (save: boolean) => {
    if (ended.current) return;
    ended.current = true;
    const p = { text: v.text.trim() || todo.text, owner: v.owner.trim() || null, due: v.due.trim() || null };
    // 自分で直したら、内容は確かめたものとみなす
    onDone(save && !same(p, todo) ? { ...p, tentative: false } : null);
  };
  return (
    <li className="todo-edit">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          finish(true);
        }}
        onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && finish(true)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.stopPropagation();
          finish(false);
        }}
      >
        <input className="input" autoFocus aria-label="内容" maxLength={500} value={v.text} onChange={(e) => setV({ ...v, text: e.target.value })} />
        <input className="input" aria-label="担当" placeholder="担当" maxLength={60} list="todo-people" value={v.owner} onChange={(e) => setV({ ...v, owner: e.target.value })} />
        <input className="input" aria-label="期限" placeholder="期限（1/8、金曜 など）" maxLength={60} value={v.due} onChange={(e) => setV({ ...v, due: e.target.value })} />
        <button type="submit" className="btn btn-sm">
          保存
        </button>
        <datalist id="todo-people">
          {people.map((p) => (
            <option key={p} value={p} />
          ))}
        </datalist>
      </form>
    </li>
  );
}
