// 設定の「会議の見つけ方」（17.13）：ほかのアプリがマイクを使い始めたら、右上で記録するか尋ねる
import type { DetectMode, Settings } from "../types";

const APPS: { key: string; label: string; def: DetectMode }[] = [
  { key: "zoom", label: "Zoom", def: "notify" },
  { key: "teams", label: "Microsoft Teams", def: "notify" },
  { key: "browser", label: "ブラウザ（Google Meet など）", def: "notify" },
  { key: "webex", label: "Webex", def: "notify" },
  { key: "slack", label: "Slack のハドル", def: "notify" },
  { key: "facetime", label: "FaceTime・電話", def: "notify" },
  { key: "line", label: "LINE", def: "notify" },
  { key: "discord", label: "Discord", def: "notify" },
  { key: "other", label: "そのほかのアプリ", def: "off" },
];

const MODES: { v: DetectMode; label: string }[] = [
  { v: "off", label: "知らせない" },
  { v: "notify", label: "知らせる" },
  { v: "auto", label: "自動で記録" },
];

export function DetectSection({ s, set }: { s: Settings; set: <K extends keyof Settings>(k: K, v: Settings[K]) => void }) {
  const on = s.detectEnabled !== false;
  const modes = s.detectModes ?? {};
  const setMode = (key: string, v: DetectMode) => set("detectModes", { ...modes, [key]: v });
  return (
    <section aria-labelledby="detect-h">
      <h2 id="detect-h" className="h2">
        会議の見つけ方
      </h2>
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => set("detectEnabled", e.target.checked)} />
        <span>
          会議が始まったら知らせる
          <span className="hint" style={{ display: "block" }}>
            Zoom・Teams・ブラウザの Meet などがマイクを使い始めたら、画面の右上で「記録しますか？」と尋ねます。myrec を閉じていても、メニューバーにいれば働きます。
          </span>
          <span className="hint" style={{ display: "block" }}>
            どのアプリがマイクを使っているかだけを見ます。記録を始めるまで、音は聞きません。ブラウザでは、会議のタブがあるかを確かめるため、初めにブラウザの操作の許可を求めることがあります。
          </span>
        </span>
      </label>
      {on && (
        <>
          <div className="detect-apps" role="group" aria-label="アプリごとの設定">
            {APPS.map((a) => {
              const cur = (modes[a.key] as DetectMode | undefined) ?? a.def;
              return (
                <div key={a.key} className="detect-app">
                  <span className="detect-app-name">{a.label}</span>
                  <div className="seg" role="radiogroup" aria-label={a.label}>
                    {MODES.map((m) => (
                      <button key={m.v} type="button" role="radio" aria-checked={cur === m.v} onClick={() => setMode(a.key, m.v)}>
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
          <p className="hint" style={{ margin: 0 }}>
            「自動で記録」は、5 秒待ってから記録を始めます（右上の「やめる」で取り消せます）。録音することは、参加者に伝えてください。
          </p>
          <label className="field">
            会議が終わったようなとき
            <select className="select" value={s.detectEnd ?? "ask"} onChange={(e) => set("detectEnd", e.target.value as Settings["detectEnd"])}>
              <option value="ask">止めるか尋ねる（20 秒で止める）</option>
              <option value="auto">すぐ止める</option>
              <option value="off">何もしない</option>
            </select>
          </label>
        </>
      )}
    </section>
  );
}
