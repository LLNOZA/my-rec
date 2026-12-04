// Mac アプリのログイン（CONTRACTS.md 11章・13章）：メールとパスワードでサーバーにつなぐ。つながると同期・録音ボット・サーバーの OpenAI キーが使える。
import { useState } from "react";
import { api, errorMessage } from "../api";
import { notifyAccountChanged } from "./AccountBadge";
import type { Settings } from "../types";

// 既定のサーバー。ビルド時にリポジトリ直下の .env.local の MYREC_SERVER_URL から入る（vite.config.ts）。空もありうる
export const DEFAULT_SERVER_URL: string = __MYREC_SERVER_URL__;

export function AccountSection({ s, onChange }: { s: Settings; onChange: (s: Settings) => void }) {
  const connected = !!s.serverUrl && s.serverTokenSet;
  const [pw, setPw] = useState("");
  const [email, setEmail] = useState("");
  const [url, setUrl] = useState(s.serverUrl || DEFAULT_SERVER_URL);
  const [showUrl, setShowUrl] = useState(!DEFAULT_SERVER_URL);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const login = async () => {
    if (!pw || busy) return;
    setBusy(true);
    setErr(null);
    try {
      onChange(await api.login(url.trim() || null, email.trim() || null, pw));
      setPw("");
      notifyAccountChanged();
    } catch (er) {
      setErr(errorMessage(er));
    } finally {
      setBusy(false);
    }
  };
  const logout = async () => {
    setBusy(true);
    try {
      onChange(await api.logout());
      notifyAccountChanged();
    } catch (er) {
      setErr(errorMessage(er));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="acct-h" className="acct">
      <h2 id="acct-h" className="h2">
        アカウント
      </h2>
      {connected ? (
        <div className="card acct-card">
          <span className="perm-dot ok" aria-hidden="true" />
          <span className="acct-info">
            <b>
              {s.accountName ? `${s.accountName} でログイン中` : "ログイン中"}
              {s.accountRole === "admin" && <span className="badge badge-on" style={{ marginLeft: 8 }}>管理者</span>}
            </b>
            {s.accountEmail && <span className="muted small">{s.accountEmail}</span>}
            <span className="muted small mono">{s.serverUrl}</span>
          </span>
          <button type="button" className="btn btn-md" onClick={() => void logout()} disabled={busy}>
            ログアウト
          </button>
        </div>
      ) : (
        <div className="card acct-card acct-form" role="group" aria-label="ログイン">
          <p className="hint" style={{ margin: 0, flexBasis: "100%" }}>
            ログインすると、ほかの Mac やブラウザ版との同期、録音ボット、チームの OpenAI のキーが使えます。ログインしなくても、Mac 内蔵での文字起こしはできます。アカウントは管理者が作ります。
          </p>
          {showUrl && (
            <label className="field" style={{ flexBasis: "100%" }}>
              サーバーの URL
              <input className="input mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} />
            </label>
          )}
          <label className="field acct-pw">
            メールアドレス
            <input
              className="input"
              type="text"
              inputMode="email"
              autoComplete="username"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setErr(null);
              }}
              placeholder="you@example.com"
            />
          </label>
          <label className="field acct-pw">
            パスワード
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              value={pw}
              onChange={(e) => {
                setPw(e.target.value);
                setErr(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void login();
                }
              }}
              aria-invalid={!!err}
            />
          </label>
          <button type="button" className="btn btn-md btn-primary" onClick={() => void login()} disabled={busy || !pw}>
            {busy ? "確かめています…" : "ログイン"}
          </button>
          <button type="button" className="btn-link" onClick={() => setShowUrl((v) => !v)}>
            {showUrl ? "URL を閉じる" : "別のサーバーにつなぐ"}
          </button>
          {err && (
            <p className="error-text" role="alert" style={{ margin: 0, flexBasis: "100%" }}>
              {err}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
