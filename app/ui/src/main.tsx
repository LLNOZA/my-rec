import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { CallWindow } from "./screens/CallWindow";
import "./styles.css";
import { applyTheme } from "./theme";
import { installImeEnterGuard } from "./ime";
import { installExternalLinks } from "./external";
import { api, isTauri } from "./api";

applyTheme();
// 変換を確定する Enter で、送信・保存が走らないようにする
installImeEnterGuard();
// Mac アプリでは、外のページへのリンク（会議に参加など）をふだんのブラウザで開く
if (isTauri) installExternalLinks((url) => api.openExternal(url).catch(() => {}));

// 会議の見張りの知らせ（17.13）は、右上の小さな窓（ラベル "call-番号"）。試すときは ?call=start などで開く
const tauriLabel = (window as unknown as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label;
const isCallWindow = !!tauriLabel?.startsWith("call-") || new URLSearchParams(location.search).has("call");

createRoot(document.getElementById("root")!).render(<StrictMode>{isCallWindow ? <CallWindow /> : <App />}</StrictMode>);
