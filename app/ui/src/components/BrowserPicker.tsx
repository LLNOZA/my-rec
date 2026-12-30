import { useEffect, useRef, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { BrowserApp } from "../types";
import { toast } from "./Toast";

/** Mac：会議中に、相手の声を取り込むアプリを選ぶ（その場で切り替わる） */
export function BrowserPicker({ captionMode = false, inPanel = false, disabled = false }: { captionMode?: boolean; inPanel?: boolean; disabled?: boolean }) {
  const [list, setList] = useState<BrowserApp[]>([]);
  const [cur, setCur] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const alive = useRef(false);
  const changing = useRef(false);
  const load = () => {
    const request = ++generation.current;
    Promise.all([api.listBrowsers(), api.currentAudioTarget()]).then(([apps, target]) => {
      if (!alive.current || request !== generation.current || changing.current) return;
      setList(apps);
      setCur(target ?? "");
    }, (e) => {
      if (alive.current && request === generation.current && !changing.current) {
        setCur("");
        toast(`音声対象を確認できませんでした：${errorMessage(e)}`);
      }
    });
  };
  useEffect(() => {
    alive.current = true;
    load();
    // 自動で切り替わったとき（17.7 の前の「別のブラウザが鳴っている」）も合わせる
    const un = on("audio_target_changed", load);
    const unRun = on("meeting_changed", load);
    const t = inPanel ? undefined : window.setInterval(load, 15_000);
    return () => {
      alive.current = false;
      ++generation.current;
      un();
      unRun();
      clearInterval(t);
    };
  }, [inPanel]);
  const choose = async (name: string) => {
    if (changing.current || !cur.trim() || !name.trim() || name === cur) return;
    changing.current = true;
    ++generation.current;
    setBusy(true);
    try {
      await api.chooseCaptureBrowser(name);
      if (alive.current) toast(`${name} の音を取り込みます`);
    } catch (e) {
      if (alive.current) toast(`切り替えられませんでした：${errorMessage(e)}`);
    } finally {
      changing.current = false;
      if (alive.current) { setBusy(false); load(); }
    }
  };
  const names = cur && !list.some((b) => b.name === cur)
    ? [{ name: cur, bundle_prefixes: [], running: true }, ...list] : list;
  return (
    <label className="browser-picker" title={captionMode ? "字幕の表示中は選んだアプリの音だけを取り込みます" : "会議を開いているアプリを選ぶと、その音（相手の声）を取り込みます。Zoom・Teams・Webex・FaceTime などの会議アプリの音は、選ばなくてもいつも一緒に取り込みます（Slack・LINE などは通話中だけ）"}>
      <span className="strip-meta">{captionMode ? "相手の音声を取り込むアプリ" : "今回の音声対象（＋会議アプリ）"}</span>
      <select className="input input-sm" value={cur} disabled={disabled || busy || !cur.trim() || !names.length} onChange={(e) => void choose(e.target.value)} aria-label={inPanel ? "字幕の音声対象" : "今回の音声対象"}>
        {!cur && <option value="">録音対象は未確定</option>}
        {names.map((b) => (
          <option key={b.name} value={b.name} disabled={captionMode && b.name === "Safari"}>
            {b.name}
            {b.running ? "" : "（起動していません）"}
          </option>
        ))}
      </select>
    </label>
  );
}
