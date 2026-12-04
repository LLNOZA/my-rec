// 設定のサイドメニュー：ページの見出し（section の h2）から目次を作り、押すとそこへ移る。
// 読んでいる場所の見出しを強調する。幅が狭いときは上に横並びで出す。
import { useEffect, useRef, useState } from "react";

interface Item {
  id: string;
  label: string;
}

export function SettingsNav() {
  const ref = useRef<HTMLElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [current, setCurrent] = useState<string | null>(null);

  // 見出しを集める（あとから出る欄もあるので、ページが変わるたびに集め直す）
  useEffect(() => {
    const page = ref.current?.parentElement;
    if (!page) return;
    const collect = () => {
      const hs = [...page.querySelectorAll<HTMLElement>("section > h2[id]")];
      const next = hs.map((h) => ({ id: h.id, label: (h.textContent ?? "").trim() }));
      setItems((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
    };
    collect();
    const mo = new MutationObserver(collect);
    mo.observe(page, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, []);

  // 今読んでいる見出し
  useEffect(() => {
    const page = ref.current?.parentElement;
    if (!page || !items.length) return;
    const root = page.closest(".main-scroll");
    const seen = new Map<string, boolean>();
    const io = new IntersectionObserver(
      (es) => {
        for (const e of es) seen.set((e.target.querySelector("h2[id]") as HTMLElement | null)?.id ?? "", e.isIntersecting);
        const first = items.find((i) => seen.get(i.id));
        if (first) setCurrent(first.id);
      },
      { root, rootMargin: "-10% 0px -55% 0px" },
    );
    for (const i of items) {
      const sec = document.getElementById(i.id)?.closest("section");
      if (sec) io.observe(sec);
    }
    return () => io.disconnect();
  }, [items]);

  // 横並び（狭い幅）のとき、強調している項目が見えるように横へ送る
  useEffect(() => {
    const nav = ref.current;
    const on = nav?.querySelector<HTMLElement>("button.on");
    if (!nav || !on || nav.scrollWidth <= nav.clientWidth) return;
    nav.scrollTo({ left: on.offsetLeft - nav.clientWidth / 2 + on.offsetWidth / 2, behavior: "smooth" });
  }, [current]);

  const go = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.closest("section")?.scrollIntoView({ behavior: "smooth", block: "start" });
    setCurrent(id);
    el.setAttribute("tabindex", "-1");
    el.focus({ preventScroll: true });
  };

  return (
    <nav ref={ref} className="settings-nav" aria-label="設定の項目">
      <ul>
        {items.map((i) => (
          <li key={i.id}>
            <button type="button" className={current === i.id ? "on" : ""} aria-current={current === i.id ? "true" : undefined} onClick={() => go(i.id)}>
              {i.label}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}
