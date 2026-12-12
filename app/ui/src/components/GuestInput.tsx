// 予定のゲストを足す欄。名前・メール・会社名の一部を打つと、会社・人に登録済みの人（メールアドレスのある人）を候補に出す。
// 候補はサーバーで探して上位だけ読む。ログインしていない・読めないときは候補なしで、メールアドレスの直接入力だけ使える。
import { useEffect, useState } from "react";
import { api } from "../api";

type Option = { name: string; email: string; sub: string };
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export function GuestInput({ taken, onAdd, onInvalid }: {
  /** もう入っているメールアドレス（小文字） */
  taken: string[];
  onAdd: (g: { name: string; email: string }) => void;
  onInvalid: () => void;
}) {
  const [text, setText] = useState("");
  const [options, setOptions] = useState<Option[]>([]);
  const [active, setActive] = useState(-1);
  const [open, setOpen] = useState(false);
  const q = text.trim();
  const takenKey = taken.join(",");

  useEffect(() => {
    if (!open || q.length < 1) return setOptions([]);
    let alive = true;
    const t = window.setTimeout(() => {
      api.dir.searchPeople(q, 8).then(
        (r) => {
          if (!alive) return;
          const out: Option[] = [];
          for (const p of r.people) for (const email of p.emails) {
            if (!taken.includes(email.toLowerCase())) out.push({ name: p.name, email, sub: [email, p.companyName].filter(Boolean).join("　") });
          }
          setOptions(out.slice(0, 8));
          setActive(out.length ? 0 : -1);
        },
        () => alive && setOptions([]),
      );
    }, 200);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, open, takenKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const add = (g: { name: string; email: string }) => {
    onAdd(g);
    setText("");
    setOptions([]);
  };
  /** 打った文字がメールアドレスならそのまま足す */
  const addTyped = (quiet: boolean) => {
    const v = q.replace(/[,、;\s]+$/, "");
    if (!v) return;
    if (!EMAIL_RE.test(v)) return quiet ? undefined : onInvalid();
    if (taken.includes(v.toLowerCase())) return setText("");
    add({ name: v, email: v });
  };

  return (
    <div className="guest-input">
      <input
        className="cal-bare"
        value={text}
        placeholder="ゲストを追加（名前・メールアドレス）"
        role="combobox"
        aria-label="ゲストを追加"
        aria-expanded={open && options.length > 0}
        aria-autocomplete="list"
        onFocus={() => setOpen(true)}
        onChange={(x) => setText(x.target.value)}
        onKeyDown={(x) => {
          if (x.key === "ArrowDown" && options.length) (x.preventDefault(), setActive((a) => Math.min(options.length - 1, a + 1)));
          else if (x.key === "ArrowUp" && options.length) (x.preventDefault(), setActive((a) => Math.max(0, a - 1)));
          else if (x.key === "Enter" && !x.nativeEvent.isComposing) {
            x.preventDefault();
            // メールアドレスを打ち切ったときは、その宛先を優先する
            if (EMAIL_RE.test(q) || active < 0 || !options[active]) addTyped(false);
            else add(options[active]);
          } else if (x.key === "Escape" && options.length) (x.stopPropagation(), setOptions([]));
        }}
        onBlur={() => (setOpen(false), addTyped(true))}
      />
      {open && options.length > 0 && (
        <div className="picker-pop" role="listbox" onMouseDown={(x) => x.preventDefault()}>
          {options.map((o, i) => (
            <button key={o.email} type="button" role="option" aria-selected={i === active} className={`picker-item${i === active ? " active" : ""}`}
              onMouseEnter={() => setActive(i)} onClick={() => add(o)}>
              <span className="picker-name">{o.name}</span>
              <span className="muted small">{o.sub}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
