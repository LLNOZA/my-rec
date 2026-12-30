import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./mono-mint/tokens.css";
import "./mono-mint/components.css";
import "./styles.css";
import "./mono-mint/shell.css";
import App from "./App";
import { CallWindow } from "./screens/CallWindow";
import { applyTheme } from "./theme";
import { installImeEnterGuard } from "./ime";
import { installExternalLinks } from "./external";
import { api, isTauri } from "./api";

// 共有字幕の窓では外部フォントを読み込まない。
const fonts = document.createElement("link");
fonts.rel = "stylesheet";
fonts.href = "https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;700&family=IBM+Plex+Mono&display=swap";
document.head.append(fonts);

document.documentElement.classList.add("mm");
applyTheme();
// 変換を確定する Enter で、送信・保存が走らないようにする
installImeEnterGuard();
// Mac アプリでは、外のページへのリンク（会議に参加など）をふだんのブラウザで開く
if (isTauri) installExternalLinks((url) => api.openExternal(url).catch(() => {}));

// 会議の見張りの知らせ（17.13）は、右上の小さな窓（ラベル "call-番号"）。試すときは ?call=start などで開く
export function mountApp(tauriLabel?: string) {
  const isCallWindow = !!tauriLabel?.startsWith("call-") || new URLSearchParams(location.search).has("call");
  createRoot(document.getElementById("root")!).render(<StrictMode>{isCallWindow ? <CallWindow /> : <App />}</StrictMode>);
}
