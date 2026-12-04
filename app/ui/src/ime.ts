// 日本語入力の「変換を確定する Enter」で、送信・保存が走らないようにする（アプリ全体）。
// Mac アプリの WebKit（Safari と同じ）は、確定の Enter を「変換中ではない Enter」（isComposing=false、keyCode 13）として
// compositionend の直後に届けることがある。そのため isComposing だけでは見分けられない。
// 変換中（isComposing・keyCode 229）か、変換を終えた直後（compositionend から 80ms 以内）の Enter は、
// 画面のどの処理にも届けない（文字の確定そのものは妨げない）。
let lastCompositionEnd = -1e9;
let composing = false;

export function isImeEnter(e: KeyboardEvent): boolean {
  if (e.key !== "Enter" && e.keyCode !== 13 && e.keyCode !== 229) return false;
  return e.isComposing || composing || e.keyCode === 229 || performance.now() - lastCompositionEnd < 80;
}

export function installImeEnterGuard() {
  window.addEventListener("compositionstart", () => (composing = true), true);
  window.addEventListener(
    "compositionend",
    () => {
      composing = false;
      lastCompositionEnd = performance.now();
    },
    true,
  );
  window.addEventListener(
    "keydown",
    (e) => {
      if (isImeEnter(e)) e.stopImmediatePropagation();
    },
    true,
  );
}
