// 会社・人を選ぶ入力。全件を並べず、打った文字でサーバーに探させて上位だけ出す（何千件あっても重くならない）。
// 何も打っていないときは、おすすめ（会社：メールのドメイン・会議の相手から）を理由つきで出す。
import { useEffect, useId, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import type { DirCompany, DirPerson } from "../types";
import { usePopup } from "./usePopup";

export type Picked = { id: string; name: string };
export type PickItem = { id: string; name: string; sub: string; reason?: string };
type Item = PickItem;
const LIMIT = 20;

export const companyItem = (c: DirCompany, reason?: string): Item => ({
  id: c.id, name: c.name, reason,
  sub: [c.domains[0], `人 ${c.people}・会議 ${c.meetings}`].filter(Boolean).join("　"),
});
export const personItem = (p: DirPerson, reason?: string): Item => ({
  id: p.id, name: p.name, reason,
  sub: [p.emails[0], p.companyName].filter(Boolean).join("　"),
});

export function DirPicker({ kind, value, onChange, suggest, exclude = [], placeholder, allowNone = false, label, autoFocus = false, onClose, inputId, disabled, floating = false }: {
  kind: "company" | "person";
  value: Picked | null;
  onChange: (v: Picked | null) => void;
  /** 何も打っていないときに出すおすすめ */
  suggest?: () => Promise<Item[]>;
  exclude?: string[];
  placeholder?: string;
  /** 「（なし）」を選べるようにする */
  allowNone?: boolean;
  label: string;
  inputId?: string;
  disabled?: boolean;
  /** スクロールする予定詳細では、見える側に候補を出す。 */
  floating?: boolean;
  autoFocus?: boolean;
  /** Escape で閉じたとき */
  onClose?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [items, setItems] = useState<Item[] | null>(null);
  const [more, setMore] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const excludeKey = exclude.join(",");

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const query = q.trim();
    const t = window.setTimeout(async () => {
      try {
        let list: Item[], total: number;
        if (!query) {
          list = suggest ? await suggest() : [];
          total = list.length;
        } else if (kind === "company") {
          const r = await api.dir.searchCompanies(query, LIMIT + exclude.length);
          list = r.companies.map((c) => companyItem(c));
          total = r.total;
        } else {
          const r = await api.dir.searchPeople(query, LIMIT + exclude.length);
          list = r.people.map((p) => personItem(p));
          total = r.total;
        }
        if (!alive) return;
        const shown = list.filter((x) => !exclude.includes(x.id)).slice(0, LIMIT);
        setItems(shown);
        setMore(Math.max(0, total - list.length));
        setError(null);
        setActive(0);
      } catch (e) {
        if (alive) setError(errorMessage(e));
      }
    }, query ? 200 : 0);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [open, q, kind, excludeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const options: (Item | null)[] = [...(allowNone && !q.trim() && value ? [null] : []), ...(items ?? [])];
  const expanded = open && (!floating || !!q.trim() || !!items?.length || !!error);
  const popup = usePopup<HTMLDivElement>(floating && expanded, "left");
  const pick = (it: Item | null) => {
    onChange(it ? { id: it.id, name: it.name } : null);
    setOpen(false);
    setQ("");
    inputRef.current?.blur();
  };
  const what = kind === "company" ? "会社" : "人";

  return (
    <div className="picker">
      <input
        ref={inputRef}
        id={inputId}
        disabled={disabled}
        autoFocus={autoFocus}
        className="input"
        role="combobox"
        aria-label={label}
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={expanded && options.length ? listId + "-" + active : undefined}
        aria-autocomplete="list"
        value={open ? q : value?.name ?? ""}
        placeholder={open && !floating ? `${what}の名前${kind === "company" ? "・ドメイン" : "・メール"}で探す` : placeholder ?? (allowNone ? "（なし）" : `${what}を探す…`)}
        onFocus={() => { setOpen(true); setItems(null); setError(null); setMore(0); }}
        onBlur={() => { setOpen(false); if (floating) setQ(""); }}
        onChange={(e) => {
          // 次の検索中に Enter で前の候補を紐づけない。
          setQ(e.target.value); setItems(null); setActive(0); setMore(0); setError(null);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && options.length) {
            e.preventDefault();
            const next = Math.min(options.length - 1, Math.max(0, active + (e.key === "ArrowDown" ? 1 : -1)));
            setActive(next);
            document.getElementById(listId + "-" + next)?.scrollIntoView({ block: "nearest" });
          }
          else if (e.key === "Enter" && expanded && options.length) (e.preventDefault(), pick(options[active] ?? null));
          else if (e.key === "Escape") (e.stopPropagation(), setOpen(false), inputRef.current?.blur(), onClose?.());
        }}
      />
      {expanded && (
        <div ref={popup} className="picker-pop" id={listId} role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {!q.trim() && suggest && items && items.length > 0 && <div className="picker-head muted small">おすすめ</div>}
          {options.map((it, i) => (
            <button key={it?.id ?? "-none"} id={listId + "-" + i} tabIndex={-1} type="button" role="option" aria-selected={i === active} className={`picker-item${i === active ? " active" : ""}`}
              onMouseEnter={() => setActive(i)} onClick={() => pick(it)}>
              {it ? (
                <>
                  <span className="picker-name">{it.name}</span>
                  {it.reason && <span className="picker-reason small">{it.reason}</span>}
                  {it.sub && <span className="muted small">{it.sub}</span>}
                </>
              ) : (
                <span className="muted">（なし）にする</span>
              )}
            </button>
          ))}
          {error && <p className="picker-note small" role="alert">{error}</p>}
          {!error && items === null && <p className="picker-note muted small">探しています…</p>}
          {!error && items && items.length === 0 && (
            <p className="picker-note muted small">{q.trim() ? `「${q.trim()}」に合う${what}はありません` : `名前を打つと、${what}を探せます`}</p>
          )}
          {!error && more > 0 && <p className="picker-note muted small">ほか {more} 件。もう少し打って絞り込んでください</p>}
        </div>
      )}
    </div>
  );
}
