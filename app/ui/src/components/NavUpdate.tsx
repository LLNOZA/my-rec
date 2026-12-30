// 上部メニュー：アプリの版と、更新の確認（Mac アプリだけ）。押すとその場で確かめ、新しい版があれば「更新して再起動」
import { useEffect, useState } from "react";
import { api, errorMessage, isTauri, on } from "../api";
import type { UpdateState } from "../types";
import { toast } from "./Toast";

export function NavUpdate() {
  const [u, setU] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!isTauri) return;
    api.getUpdateState().then(setU, () => setU(null));
    return on("update_state", setU);
  }, []);
  if (!isTauri || !u) return null;
  const busy = u.state === "checking" || u.state === "downloading";
  if (u.state === "available" || u.state === "downloading") {
    return (
      <button
        type="button"
        className="nav-update available"
        disabled={busy}
        onClick={() => api.installUpdate().catch((e) => toast(`更新できませんでした：${errorMessage(e)}`))}
        title={u.state === "downloading" ? "入れ替えています…" : `${u.version} に更新して再起動　${u.notes ?? ""}`}
      >
        <span className="nav-update-dot" aria-hidden="true" />
        <span>{u.state === "downloading" ? "入れ替えています…" : `${u.version} に更新して再起動`}</span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className="nav-update"
      disabled={busy}
      onClick={() =>
        api.checkUpdate().then(
          (x) => {
            setU(x);
            if (x.state === "idle") toast(`最新です（${x.current}）`);
            if (x.state === "error") toast(x.message ?? "確かめられませんでした");
          },
          (e) => toast(errorMessage(e)),
        )
      }
      title={`v${u.current} ・ 新しい版があるか確かめる`}
    >
      <span className="mono">v{u.current}</span>
      <span>{u.state === "checking" ? "確かめています…" : "更新を確かめる"}</span>
    </button>
  );
}
