// 名前を打つ欄に、会社・人に登録済みの人を候補として出す（参加者の名前・話者名など）。
// 候補はサーバーで探して上位だけ読む。読めない（ログインしていない）ときは候補なしで、ふつうの入力欄として使える。
import { useEffect, useState } from "react";
import { api } from "../api";
import type { DirPerson } from "../types";

export function PersonSuggest({ value, onChange, onPick, placeholder, ariaLabel, autoFocus, maxLength, exclude = [] }: {
  value: string;
  onChange: (text: string) => void;
  /** 候補を選んだとき（名前・メールアドレスを入れるのは呼ぶ側） */
  onPick: (p: DirPerson) => void;
  placeholder?: string;
  ariaLabel: string;
  autoFocus?: boolean;
  maxLength?: number;
  /** 候補に出さない名前 */
  exclude?: string[];
}) {
  const [open, setOpen] = useState(false);
  const [people, setPeople] = useState<DirPerson[]>([]);
  const [active, setActive] = useState(-1);
  const q = value.trim();
  const excludeKey = exclude.join("\n");

  useEffect(() => {
    if (!open || !q) return setPeople([]);
    let alive = true;
    const t = window.setTimeout(() => {
      api.dir.searchPeople(q, 8).then(
        (r) => {
          if (!alive) return;
          const list = r.people.filter((p) => !exclude.includes(p.name) && !(p.name === q && r.people.length === 1));
          setPeople(list);
          setActive(-1);
        },
        () => alive && setPeople([]),
      );
    }, 200);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [q, open, excludeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (p: DirPerson) => {
    onPick(p);
    setPeople([]);
  };
  return (
    <div className="person-suggest">
      <input
        className="input"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open && people.length > 0}
        autoFocus={autoFocus}
        maxLength={maxLength}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (!people.length) return;
          if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.min(people.length - 1, a + 1)));
          else if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(-1, a - 1)));
          // 候補を矢印で選んだときだけ Enter で決める（そのまま Enter なら打った名前のまま）
          else if (e.key === "Enter" && active >= 0 && !e.nativeEvent.isComposing) (e.preventDefault(), pick(people[active]));
          else if (e.key === "Escape") (e.stopPropagation(), e.preventDefault(), setPeople([]));
        }}
      />
      {open && people.length > 0 && (
        <div className="picker-pop" role="listbox" onMouseDown={(e) => e.preventDefault()}>
          <div className="picker-head muted small">会社・人に登録済み</div>
          {people.map((p, i) => (
            <button key={p.id} type="button" role="option" aria-selected={i === active} className={`picker-item${i === active ? " active" : ""}`}
              onMouseEnter={() => setActive(i)} onClick={() => pick(p)}>
              <span className="picker-name">{p.name}</span>
              <span className="muted small">{[p.emails[0], p.companyName].filter(Boolean).join("　")}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
