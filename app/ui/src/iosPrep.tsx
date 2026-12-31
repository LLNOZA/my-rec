// iPhone のローカル WebView 内で使用。認証や予定・会議の読み書きは Swift 側に限定する。
import { createRoot } from "react-dom/client";
import { useState } from "react";
import "./mono-mint/tokens.css";
import "./mono-mint/components.css";
import "./styles.css";
import MemoEditor from "./components/MemoEditor";
import { ToastHost } from "./components/Toast";
import { installImeEnterGuard } from "./ime";
import type { PrepFile } from "./types";
import "./iosPrep.css";

type Snapshot = { text: string; files: PrepFile[]; label: string; limit?: number; dark: boolean; revision: number };
declare global {
  interface Window {
    webkit: { messageHandlers: { prep: { postMessage: (payload: unknown) => Promise<unknown> } } };
    updatePrep: (s: Snapshot) => void;
  }
}
async function request<T>(op: string, values = {}) {
  return await window.webkit.messageHandlers.prep.postMessage({ op, ...values }) as T;
}
const root = createRoot(document.getElementById("root")!);
installImeEnterGuard();
let revision = 0;
let latestText = "";
window.updatePrep = snapshot => {
  document.documentElement.dataset.theme = snapshot.dark ? "dark" : "light";
  if (snapshot.revision >= revision) latestText = snapshot.text;
  root.render(<Field snapshot={snapshot} />);
};

function Field({ snapshot }: { snapshot: Snapshot }) {
  const [busy, setBusy] = useState(false);
  const { label, limit, files } = snapshot;
  return <>
    <MemoEditor prepLabel={label} placeholder={label + "を入力"} value={latestText} maxLength={limit}
      onChange={next => {
        latestText = next;
        void request("edit", { text: next, revision: ++revision });
      }}
      prepImages={{
        files, src: id => request<string>("source", { id }),
        add: async file => {
          if (file.size > 20 * 1024 * 1024) throw new Error("画像は 20MB までです");
          if (limit && latestText.length + 34 > limit) throw new Error("画像を入れるには本文を少し短くしてください");
          setBusy(true);
          try {
            const data = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result).split(",")[1]);
              reader.onerror = () => reject(new Error("画像を読み込めませんでした"));
              reader.readAsDataURL(file);
            });
            return await request<PrepFile>("add", { name: file.name, data });
          } finally { setBusy(false); }
        },
      }}
    />
    {busy && <progress aria-label="画像を追加中" />}
    <ToastHost />
  </>;
}
