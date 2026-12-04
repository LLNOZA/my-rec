import { useState } from "react";
import { Sparkle } from "../components/Sparkle";
import { BrandLogo } from "../components/BrandLogo";

/** ブラウザ版のログイン：メールとパスワード（または端末トークン） */
export function WebLogin({ onPassword, onToken }: { onPassword: (email: string, pw: string) => Promise<string | null>; onToken: (token: string) => Promise<string | null> }) {
  const [mode, setMode] = useState<"password" | "token">("password");
  const [email, setEmail] = useState("");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const v = mode === "password" ? value : value.trim();
    if (!v) return;
    setBusy(true);
    setErr(null);
    const msg = await (mode === "password" ? onPassword(email, v) : onToken(v));
    if (msg) setErr(msg);
    setBusy(false);
  };
  return (
    <main className="main-scroll" style={{ display: "grid", placeItems: "center", minHeight: "100vh" }}>
      <form className="card" onSubmit={submit} style={{ width: "min(440px, calc(100vw - 32px))", padding: 20, display: "flex", flexDirection: "column", gap: 14 }}>
        <BrandLogo className="login-brand" />
        <h1 className="h2" style={{ margin: 0 }}>
          ブラウザで会議を見る
        </h1>
        <p className="hint" style={{ margin: 0 }}>
          Mac アプリで同期した会議の字幕を見たり直したりでき、録音ボットも呼べます。
        </p>
        {mode === "password" && (
          <label className="field">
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
              autoFocus
            />
          </label>
        )}
        <label className="field">
          {mode === "password" ? "パスワード" : "端末トークン"}
          <input
            key={mode}
            className={mode === "token" ? "input mono" : "input"}
            type="password"
            autoComplete={mode === "password" ? "current-password" : "off"}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setErr(null);
            }}
            placeholder={mode === "token" ? "myrec_…" : ""}
            aria-invalid={!!err}
            autoFocus={mode === "token"}
          />
        </label>
        {err && (
          <p className="error-text" role="alert" style={{ margin: 0 }}>
            {err}
          </p>
        )}
        <button type="submit" className="btn btn-primary" disabled={busy || !value}>
          <Sparkle />
          {busy ? "確かめています…" : "ログイン"}
        </button>
        <button
          type="button"
          className="btn btn-md"
          style={{ alignSelf: "flex-start", border: "none", background: "none", padding: 0, fontSize: 13 }}
          onClick={() => {
            setMode(mode === "password" ? "token" : "password");
            setValue("");
            setErr(null);
          }}
        >
          {mode === "password" ? "端末トークンで入る" : "パスワードで入る"}
        </button>
      </form>
    </main>
  );
}
