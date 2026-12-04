// 設定「アップデート」（16章、Mac アプリだけ）：新しい版を確かめて、入れ替えて再起動する
import { useEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { UpdateState } from "../types";
import { hm } from "../format";

export function UpdateSection({ auto, onAuto, id = "upd-h" }: { auto: boolean; onAuto: (v: boolean) => void; id?: string }) {
  const [u, setU] = useState<UpdateState | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.getUpdateState().then(setU, () => setU(null));
    return on("update_state", setU);
  }, []);
  if (!u) return null;
  const busy = u.state === "checking" || u.state === "downloading";
  return (
    <section aria-labelledby={id} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id={id} className="h2">
        アップデート
      </h2>
      <p style={{ margin: 0, fontSize: 14 }}>
        今の版：<span className="mono">{u.current}</span>
        {u.state === "available" && u.version ? (
          <>
            　→　新しい版：<span className="mono">{u.version}</span>
          </>
        ) : null}
      </p>
      {u.state === "available" && u.notes ? <p className="hint" style={{ margin: 0, whiteSpace: "pre-wrap" }}>{u.notes}</p> : null}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {u.state === "available" || u.state === "downloading" ? (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => {
              setError(null);
              api.installUpdate().catch((e) => setError(errorMessage(e)));
            }}
          >
            {u.state === "downloading" ? "入れ替えています…" : "更新して再起動"}
          </button>
        ) : (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={() => {
              setError(null);
              api.checkUpdate().then(setU, (e) => setError(errorMessage(e)));
            }}
          >
            {u.state === "checking" ? "確かめています…" : "更新を確かめる"}
          </button>
        )}
        <span className="muted small" aria-live="polite">
          {u.state === "idle" && u.checkedAt ? `最新です（${hm(u.checkedAt)} に確認）` : u.state === "error" ? (u.message ?? "確かめられませんでした") : ""}
        </span>
      </div>
      {error && (
        <p className="hint" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      <label className="check">
        <input type="checkbox" checked={auto} onChange={(e) => onAuto(e.target.checked)} />
        <span>
          新しい版を自動で確かめる
          <span className="hint" style={{ display: "block" }}>
            起動時と 6 時間ごとに確かめ、あれば知らせます。入れ替えるのは「更新して再起動」を押したときだけです。記録中は入れ替えません。
          </span>
        </span>
      </label>
    </section>
  );
}
