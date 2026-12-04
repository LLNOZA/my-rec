// 設定「表示」：ライト・ダーク・システムに合わせる
import { useState } from "react";
import { getDarkTone, getTheme, setDarkTone, setTheme, type DarkTone, type Theme } from "../theme";
import { isWeb } from "../api";

const OPTIONS: [Theme, string, string][] = [
  ["system", "システムに合わせる", "Mac やブラウザの設定に合わせて切り替えます"],
  ["light", "ライト", "いつも明るい表示"],
  ["dark", "ダーク", "いつも暗い表示"],
];

export function ThemeSection({ id = "theme-h" }: { id?: string }) {
  const [t, setT] = useState<Theme>(getTheme);
  const [tone, setTone] = useState<DarkTone>(getDarkTone);
  return (
    <section aria-labelledby={id}>
      <h2 id={id} className="h2">
        表示
      </h2>
      <div className="seg theme-seg" role="radiogroup" aria-label="明るさ">
        {OPTIONS.map(([v, label]) => (
          <button
            key={v}
            type="button"
            role="radio"
            aria-checked={t === v}
            aria-selected={t === v}
            onClick={() => {
              setT(v);
              setTheme(v);
            }}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="hint" style={{ margin: 0 }}>
        {OPTIONS.find((o) => o[0] === t)![2]}。{isWeb ? "このブラウザ" : "この Mac "}だけの設定です。
      </p>
      {t !== "light" && (
        <>
          <div className="seg theme-seg" role="radiogroup" aria-label="ダークの色" style={{ marginTop: 12 }}>
            {(
              [
                ["black", "ダーク：黒"],
                ["gray", "ダーク：グレー"],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={tone === v}
                aria-selected={tone === v}
                onClick={() => {
                  setTone(v);
                  setDarkTone(v);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <p className="hint" style={{ margin: 0 }}>
            {tone === "gray" ? "暗いときの地の色をグレーにします。ほかのアプリのウィンドウと見分けやすくなります" : "暗いときの地の色を黒にします"}。会議の知らせ（右上に出る小さな画面）も同じ色になります。
          </p>
        </>
      )}
    </section>
  );
}
