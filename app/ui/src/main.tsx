// 共有用WebViewでは本体の画面・認証・履歴・通知のコードを読み込まない。
// ラベルの取得に失敗したネイティブ窓も、本体を表示せず空のままにする。
const host = window as Window & {
  __MYREC_CAPTION__?: boolean;
  __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } };
};
const label = host.__TAURI_INTERNALS__?.metadata?.currentWindow?.label;
if (host.__MYREC_CAPTION__ || label?.startsWith("caption-")) {
  document.title = "myrec 字幕";
  void import("./screens/CaptionWindow");
} else if (!("__TAURI_INTERNALS__" in host) || label === "main" || label?.startsWith("call-")) {
  void import("./mountApp").then(({ mountApp }) => mountApp(label));
}
