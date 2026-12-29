// Mac アプリの窓（WKWebView）は、新しいタブ（target="_blank"）・window.open を開けない。
// 押しても何も起きなかった（会議に参加・Google カレンダーで開く・メモのリンクなど）。
// アプリでは、外のページへのリンクをふだんのブラウザで開く。

/** ふだんのブラウザで開くリンクか（http/https/mailto/tel。アプリの中の画面へのリンクは除く） */
export function externalHref(href: string | null | undefined, base = location.href): string | null {
  if (!href) return null;
  let u: URL;
  try {
    u = new URL(href, base);
  } catch {
    return null;
  }
  if (u.protocol === "mailto:" || u.protocol === "tel:") return u.href;
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  // 同じ場所（アプリの中の画面）は、そのまま動かす
  if (u.origin === new URL(base).origin) return null;
  return u.href;
}

export function installExternalLinks(open: (url: string) => unknown) {
  document.addEventListener(
    "click",
    (ev) => {
      if (ev.defaultPrevented || ev.button !== 0) return;
      const a = (ev.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      // 編集中のメモのリンクは、開く・変えるを選べるよう、メモの欄に任せる
      if (!a || a.hasAttribute("download") || a.closest(".memo-body")) return;
      const url = externalHref(a.getAttribute("href"));
      if (!url) return;
      ev.preventDefault();
      void open(url);
    },
    true,
  );
  // メモのリンクの「開く」などが使う window.open も、ふだんのブラウザへ
  const orig = window.open.bind(window);
  window.open = ((url?: string | URL, target?: string, features?: string) => {
    const ext = externalHref(url ? String(url) : null);
    if (ext) {
      void open(ext);
      return null;
    }
    return orig(url, target, features);
  }) as typeof window.open;
}
