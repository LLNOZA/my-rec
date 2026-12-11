// 17.70 録画の保存先：Google ドライブのフォルダを選ぶと、会議ボットの録画とクラウドに置く録音が、そのフォルダに会議ごとに入る。
// 前に Cloudflare（R2）に置いた分は「Google ドライブに移す」で、サーバーが裏で 1 つずつ移す。Mac とブラウザ版の設定で同じものを使う。
import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import type { StorageStatus } from "../types";

type Folder = { id: string; name: string; kind: "root" | "shared" | "folder" };

function gb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function StorageSection({ id = "storage-h" }: { id?: string }) {
  const [st, setSt] = useState<StorageStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [account, setAccount] = useState("");
  // たどってきたフォルダ（先頭は一覧のいちばん上：マイドライブと共有ドライブ）
  const [trail, setTrail] = useState<{ id: string; name: string }[]>([]);
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [url, setUrl] = useState("");
  const [connecting, setConnecting] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await api.storage.status();
      setSt(s);
      setErr(null);
      setAccount((a) => (a && s.accounts.some((x) => x.id === a) ? a : (s.drive?.accountId ?? s.accounts[0]?.id ?? "")));
    } catch (e) {
      setErr(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Google のページでつないで戻ってきたら、読み直す
  useEffect(() => {
    if (!connecting) return;
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [connecting, load]);

  // 移している間は、進み具合を読み直す
  useEffect(() => {
    if (!st?.drive?.moving) return;
    const t = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(t);
  }, [st?.drive?.moving, load]);

  const openFolder = useCallback(
    async (acc: string, parent?: { id: string; name: string }) => {
      setFolders(null);
      try {
        const r = await api.storage.folders(acc, parent?.id);
        setFolders(r.folders);
        setErr(null);
      } catch (e) {
        setErr(errorMessage(e));
        setFolders([]);
      }
    },
    [],
  );

  useEffect(() => {
    if (picking && account) void openFolder(account, trail[trail.length - 1]);
  }, [picking, account, trail, openFolder]);

  const run = async (f: () => Promise<StorageStatus | void>) => {
    setBusy(true);
    try {
      const s = await f();
      if (s) setSt((cur) => ({ ...(cur as StorageStatus), ...s }));
      setErr(null);
      return true;
    } catch (e) {
      setErr(errorMessage(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    await run(async () => {
      const r = await api.storage.connect();
      if (!r.url.startsWith("https://accounts.google.com/")) throw new Error("つなぐページの URL が正しくありません");
      setConnecting(true);
      await api.openExternal(r.url);
    });
  };

  const choose = async (folder: string) => {
    if (await run(() => api.storage.setFolder(account, folder))) {
      setPicking(false);
      setTrail([]);
      setUrl("");
      void load();
    }
  };

  if (!st) {
    return (
      <section aria-labelledby={id}>
        <h2 id={id} className="h2">
          録画の保存先
        </h2>
        {err ? <p className="error-text">{err}</p> : <p className="muted">読み込んでいます…</p>}
      </section>
    );
  }

  const here = trail[trail.length - 1];
  const d = st.drive;

  return (
    <section aria-labelledby={id} className="storage">
      <h2 id={id} className="h2">
        録画の保存先
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        会議ボットの録画と、クラウドに置く録音の置き場です。Google ドライブのフォルダを選ぶと、これからのファイルはそのフォルダの中に会議ごとのフォルダを作って入ります。アプリでの再生は今までどおりです。
      </p>

      <div className="row-between usage">
        <span className="usage-label">今の保存先</span>
        <span className="usage-value">
          {d ? (
            <>
              Google ドライブ「
              <a href={d.url} onClick={(e) => (e.preventDefault(), void api.openExternal(d.url))}>
                {d.folderName}
              </a>
              」
              <span className="muted small">（{st.accounts.find((a) => a.id === d.accountId)?.email ?? "つないだアカウント"}）</span>
            </>
          ) : (
            "Cloudflare（R2）"
          )}
        </span>
      </div>

      {(st.left.files > 0 || d) && (
        <div className="row-between usage" aria-live="polite">
          <span className="usage-label">Cloudflare に残っている分</span>
          <span className="usage-value">
            {st.left.files > 0 ? `${st.left.files} 件（${gb(st.left.bytes)}）` : "なし"}
            {d?.moving && <span className="muted small">　Google ドライブに移しています…（移した分 {d.movedFiles} 件・{gb(d.movedBytes)}）</span>}
          </span>
        </div>
      )}
      {d?.lastError && !d.moving && <p className="error-text" style={{ margin: 0 }}>移せなかったファイルがあります：{d.lastError}</p>}

      {!st.googleConfigured ? (
        <p className="muted" style={{ margin: 0 }}>
          Google ドライブを使うには、管理者がブラウザ版の設定の「Google カレンダー」でクライアント ID とシークレットを入れる必要があります。
        </p>
      ) : (
        <div className="test-row" style={{ flexWrap: "wrap" }}>
          {!picking && (
            <button type="button" className="btn btn-md" disabled={busy} onClick={() => (st.accounts.length ? setPicking(true) : void connect())}>
              {d ? "フォルダを替える" : st.accounts.length ? "Google ドライブのフォルダを選ぶ" : "Google ドライブとつなぐ"}
            </button>
          )}
          {d && st.left.files > 0 && !d.moving && (
            <button type="button" className="btn btn-md" disabled={busy} onClick={() => void run(() => api.storage.move(true))}>
              Google ドライブに移す
            </button>
          )}
          {d?.moving && (
            <button type="button" className="btn btn-md" disabled={busy} onClick={() => void run(() => api.storage.move(false))}>
              移すのを止める
            </button>
          )}
          {d && !picking && (
            <button type="button" className="btn btn-md" disabled={busy} onClick={() => void run(() => api.storage.clear())}>
              Cloudflare に戻す
            </button>
          )}
          {connecting && !st.accounts.length && (
            <span className="muted small">ブラウザで Google ドライブへのアクセスを許可したら、この画面に戻ってください。</span>
          )}
        </div>
      )}

      {picking && (
        <div className="drive-picker">
          <div className="test-row" style={{ flexWrap: "wrap" }}>
            {st.accounts.length > 1 ? (
              <select
                className="select"
                value={account}
                aria-label="Google アカウント"
                onChange={(e) => {
                  setAccount(e.target.value);
                  setTrail([]);
                }}
              >
                {st.accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.email}
                  </option>
                ))}
              </select>
            ) : (
              <span className="muted small">{st.accounts[0]?.email}</span>
            )}
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void connect()}>
              ほかのアカウントをつなぐ
            </button>
          </div>

          <nav className="drive-trail" aria-label="今いるフォルダ">
            <button type="button" className="link-btn" onClick={() => setTrail([])}>
              ドライブ
            </button>
            {trail.map((t, i) => (
              <span key={t.id}>
                <span className="muted"> / </span>
                <button type="button" className="link-btn" onClick={() => setTrail(trail.slice(0, i + 1))}>
                  {t.name}
                </button>
              </span>
            ))}
          </nav>

          <ul className="drive-list" aria-label="フォルダ">
            {folders === null ? (
              <li className="muted">読み込んでいます…</li>
            ) : folders.length === 0 ? (
              <li className="muted">中にフォルダはありません</li>
            ) : (
              folders.map((f) => (
                <li key={f.id}>
                  <button type="button" onClick={() => setTrail([...trail, { id: f.id, name: f.name }])}>
                    <span aria-hidden="true">{f.kind === "shared" ? "🗄" : "📁"}</span> {f.name}
                  </button>
                </li>
              ))
            )}
          </ul>

          <div className="test-row" style={{ flexWrap: "wrap" }}>
            <button type="button" className="btn btn-primary btn-md" disabled={busy || !here} onClick={() => here && void choose(here.id)}>
              {here ? `「${here.name}」に保存する` : "フォルダを開いてから選んでください"}
            </button>
            <button
              type="button"
              className="btn btn-md"
              onClick={() => {
                setPicking(false);
                setTrail([]);
              }}
            >
              やめる
            </button>
          </div>
          <label className="field">
            または、フォルダの URL を貼る
            <span className="test-row">
              <input className="input" value={url} placeholder="https://drive.google.com/drive/folders/…" onChange={(e) => setUrl(e.target.value)} />
              <button type="button" className="btn btn-md" disabled={busy || !url.trim()} onClick={() => void choose(url.trim())}>
                このフォルダにする
              </button>
            </span>
          </label>
          <p className="hint" style={{ margin: 0 }}>
            選んだあと、Cloudflare に残っている分は自動で Google ドライブに移します。移すあいだも再生はできます。
          </p>
        </div>
      )}

      {err && <p className="error-text" style={{ margin: 0 }}>{err}</p>}
    </section>
  );
}
