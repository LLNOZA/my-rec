// ナビの右端：どのアカウントでログインしているか（Google などと同じく、丸い頭文字と名前）。
// 押すと、名前・メール・権限と「アカウント設定」「ログアウト」を出す。
import { useEffect, useRef, useState } from "react";
import { api, isWeb, on } from "../api";
import { navigate } from "../router";
import { Pop } from "./usePopup";
import { askConfirm } from "./askConfirm";

interface Who {
  name: string;
  email: string;
  role: string;
}

/** ログインやログアウトをしたら、これを出す（ナビの表示を取り直す） */
export const ACCOUNT_CHANGED = "myrec-account-changed";
export const notifyAccountChanged = () => window.dispatchEvent(new Event(ACCOUNT_CHANGED));

async function loadWho(): Promise<Who | null> {
  if (isWeb) {
    const { account } = await import("../account");
    const u = await account.me();
    return { name: u.name, email: u.email, role: u.role };
  }
  const s = await api.getSettings();
  if (!s.serverTokenSet) return null;
  // 前の版でログインした Mac は、起動してすぐはアカウントの名前がまだない（/v1/me を取り直すまで）
  return { name: s.accountName || s.accountEmail || "", email: s.accountEmail ?? "", role: s.accountRole ?? "" };
}

function initial(w: Who): string {
  const src = (w.name || w.email).trim();
  return src ? [...src][0].toUpperCase() : "✓";
}
const label = (w: Who) => w.name || "ログイン中";

export function AccountBadge({ onLogout }: { onLogout?: () => void }) {
  const [who, setWho] = useState<Who | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const load = () => loadWho().then(setWho, () => setWho(null));
    load();
    window.addEventListener(ACCOUNT_CHANGED, load);
    const un = on("settings_changed", load);
    return () => {
      window.removeEventListener(ACCOUNT_CHANGED, load);
      un();
    };
  }, []);

  // 外を押すか Esc で閉じる
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open]);

  if (who === undefined) return <div className="acct-badge" aria-hidden="true" />;

  const toSettings = () => {
    setOpen(false);
    navigate({ name: "settings" });
    setTimeout(() => document.getElementById(isWeb ? "w-me" : "acct-h")?.closest("section")?.scrollIntoView({ block: "start" }), 50);
  };

  if (!who) {
    return (
      <div className="acct-badge">
        <button type="button" className="acct-trigger" title="ログインしていません。設定でログイン" onClick={toSettings}>
          <span className="acct-avatar empty" aria-hidden="true">
            ?
          </span>
          <span className="acct-text">
            <b>ログインしていません</b>
            <span className="muted small">押してログイン</span>
          </span>
        </button>
      </div>
    );
  }

  const logout = async () => {
    setOpen(false);
    if (!(await askConfirm(`${who.email || label(who)} からログアウトしますか？`, { ok: "ログアウト" }))) return;
    if (onLogout) {
      onLogout();
      return;
    }
    try {
      await api.logout();
    } finally {
      notifyAccountChanged();
    }
  };

  return (
    <div className="acct-badge" ref={box}>
      {open && (
        <Pop align="left" className="acct-menu" role="menu" aria-label="アカウント">
          <div className="acct-menu-head">
            <span className="acct-avatar lg" aria-hidden="true">
              {initial(who)}
            </span>
            <span className="acct-text">
              <b>{label(who)}</b>
              {who.email && <span className="muted small">{who.email}</span>}
              {who.role === "admin" && <span className="badge badge-on" style={{ alignSelf: "flex-start" }}>管理者</span>}
            </span>
          </div>
          <button type="button" role="menuitem" className="acct-menu-item" onClick={toSettings}>
            アカウント設定
          </button>
          <button type="button" role="menuitem" className="acct-menu-item" onClick={() => void logout()}>
            ログアウト
          </button>
        </Pop>
      )}
      <button type="button" className="acct-trigger" aria-label={`アカウント（${label(who)}）`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)} title={`${label(who)}${who.email ? `（${who.email}）` : ""} でログイン中`}>
        <span className="acct-avatar" aria-hidden="true">
          {initial(who)}
        </span>
        <span className="acct-text">
          <b>{label(who)}</b>
          {who.email && <span className="muted small">{who.email}</span>}
        </span>
      </button>
    </div>
  );
}
