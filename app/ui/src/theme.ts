// 表示の明るさ（ライト・ダーク・システムに合わせる）。この端末（ブラウザ）ごとに覚える。
export type Theme = "system" | "light" | "dark";
const KEY = "myrec.theme";

export function getTheme(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "dark" ? v : "system";
  } catch {
    return "system";
  }
}

export function applyTheme(t: Theme = getTheme()) {
  const root = document.documentElement;
  if (t === "system") delete root.dataset.theme;
  else root.dataset.theme = t;
  const tone = getDarkTone();
  if (tone === "gray") root.dataset.dark = "gray";
  else delete root.dataset.dark;
  const dark = t === "dark" || (t === "system" && window.matchMedia?.("(prefers-color-scheme: dark)").matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.setAttribute("content", dark ? (tone === "gray" ? "#26282a" : "#0b0c0c") : "#ffffff"));
}

/** ダークのときの地の色：黒（はじめ）・グレー（ほかのウィンドウと見分けやすい） */
export type DarkTone = "black" | "gray";
const TONE_KEY = "myrec.darkTone";

export function getDarkTone(): DarkTone {
  try {
    return localStorage.getItem(TONE_KEY) === "gray" ? "gray" : "black";
  } catch {
    return "black";
  }
}

export function setDarkTone(v: DarkTone) {
  try {
    if (v === "black") localStorage.removeItem(TONE_KEY);
    else localStorage.setItem(TONE_KEY, v);
  } catch {
    /* 覚えられない環境：このページの間だけ */
  }
  applyTheme();
}

export function setTheme(t: Theme) {
  try {
    if (t === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch {
    /* 覚えられない環境：このページの間だけ */
  }
  applyTheme(t);
}
