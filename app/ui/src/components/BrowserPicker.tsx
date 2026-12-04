import { useEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { BrowserApp } from "../types";
import { toast } from "./Toast";

/** Mac：会議中に、相手の声を取り込むブラウザを選ぶ（その場で切り替わる） */
export function BrowserPicker() {
  const [list, setList] = useState<BrowserApp[]>([]);
  const [cur, setCur] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const load = () => {
    api.listBrowsers().then(setList, () => {});
    api.getSettings().then((s) => setCur(s.browser), () => {});
  };
  useEffect(() => {
    load();
    // 自動で切り替わったとき（17.7 の前の「別のブラウザが鳴っている」）も合わせる
    const un = on("settings_changed", load);
    const t = window.setInterval(() => api.listBrowsers().then(setList, () => {}), 15_000);
    return () => {
      un();
      clearInterval(t);
    };
  }, []);
  const choose = async (name: string) => {
    if (name === cur) return;
    const prev = cur;
    setCur(name);
    setBusy(true);
    try {
      await api.chooseCaptureBrowser(name);
      toast(`${name} の音を取り込みます`);
    } catch (e) {
      setCur(prev);
      toast(`切り替えられませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const names = list.length ? list : cur ? [{ name: cur, bundle_prefixes: [], running: true }] : [];
  return (
    <label className="browser-picker" title="会議を開いているブラウザを選ぶと、その音（相手の声）を取り込みます。Zoom・Teams・Webex・FaceTime などの会議アプリの音は、選ばなくてもいつも一緒に取り込みます（Slack・LINE などは通話中だけ）">
      <span className="strip-meta">取り込むブラウザ（会議アプリはいつも）</span>
      <select className="input input-sm" value={cur} disabled={busy || !names.length} onChange={(e) => void choose(e.target.value)} aria-label="取り込むブラウザ">
        {names.map((b) => (
          <option key={b.name} value={b.name}>
            {b.name}
            {b.running ? "" : "（起動していません）"}
          </option>
        ))}
      </select>
    </label>
  );
}
