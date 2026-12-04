// 13章 ユーザー管理：自分のアカウント（パスワードの変更）と、管理者向けのユーザー一覧
import { useEffect, useState } from "react";
import { account } from "../account";
import { errorMessage } from "../api";
import type { AccountUser } from "../types";
import { askConfirm } from "../components/askConfirm";

const ROLE: Record<AccountUser["role"], string> = { admin: "管理者", member: "メンバー" };

export function useMe(): AccountUser | null | "error" {
  const [me, setMe] = useState<AccountUser | null | "error">(null);
  useEffect(() => {
    account.me().then(setMe, () => setMe("error"));
  }, []);
  return me;
}

/** 自分のアカウント：名前・メール・権限と、パスワードの変更 */
export function AccountCard({ me }: { me: AccountUser }) {
  const [open, setOpen] = useState(false);
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const change = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await account.changePassword(cur, next);
      setCur("");
      setNext("");
      setOpen(false);
      setMsg({ ok: true, text: "パスワードを変えました" });
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-labelledby="w-me" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id="w-me" className="h2">
        アカウント
      </h2>
      <div className="card user-row">
        <span className="user-main">
          <b>{me.name}</b>
          <span className="muted small">{me.email}</span>
        </span>
        <span className={`badge${me.role === "admin" ? " badge-on" : ""}`}>{ROLE[me.role]}</span>
      </div>
      {open ? (
        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10, padding: 14 }}>
          <label className="field">
            今のパスワード
            <input className="input" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
          </label>
          <label className="field">
            新しいパスワード（8 文字以上）
            <input className="input" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
          </label>
          <div className="test-row">
            <button type="button" className="btn btn-md btn-primary" onClick={() => void change()} disabled={busy || !cur || next.length < 8}>
              {busy ? "変えています…" : "パスワードを変える"}
            </button>
            <button type="button" className="btn btn-md" onClick={() => setOpen(false)}>
              やめる
            </button>
          </div>
        </div>
      ) : (
        <div className="test-row">
          <button type="button" className="btn btn-md" onClick={() => setOpen(true)}>
            パスワードを変える
          </button>
        </div>
      )}
      {msg && (
        <p className={msg.ok ? "result-ok" : "error-text"} role="status" style={{ margin: 0 }}>
          {msg.text}
        </p>
      )}
    </section>
  );
}

/** 管理者向け：ユーザーの一覧・追加・権限・停止・パスワードの決め直し */
export function UserAdmin({ me }: { me: AccountUser }) {
  const [users, setUsers] = useState<AccountUser[] | null | "error">(null);
  const [form, setForm] = useState({ email: "", name: "", password: "", role: "member" as AccountUser["role"] });
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = () => account.listUsers().then(setUsers, () => setUsers("error"));
  useEffect(() => {
    void load();
  }, []);

  const run = async (key: string, f: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    setMsg(null);
    try {
      await f();
      setMsg({ ok: true, text: ok });
      await load();
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(null);
    }
  };

  const add = () =>
    run(
      "add",
      async () => {
        await account.createUser({ ...form, email: form.email.trim(), name: form.name.trim() });
        setForm({ email: "", name: "", password: "", role: "member" });
        setAdding(false);
      },
      `${form.email.trim()} を追加しました。メールアドレスと初めのパスワードを本人に伝えてください。`,
    );

  const resetPassword = (u: AccountUser) => {
    const pw = window.prompt(`${u.name}（${u.email}）の新しいパスワード（8 文字以上）`);
    if (!pw) return;
    void run(`pw-${u.id}`, () => account.updateUser(u.id, { password: pw }), `${u.name} のパスワードを決め直しました。本人に伝えてください。`);
  };

  return (
    <section aria-labelledby="w-users" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id="w-users" className="h2">
        ユーザー管理
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        会議・字幕・録音ボット・音声は、ユーザーごとに分かれます。OpenAI と Recall のキーはチームで共通で、管理者だけが変えられます。
      </p>
      {users === null && <p className="muted">読み込んでいます…</p>}
      {users === "error" && <p className="error-text">ユーザーの一覧を読めませんでした。</p>}
      {Array.isArray(users) && (
        <div className="card user-list">
          {users.map((u) => (
            <div key={u.id} className={`user-row${u.disabled ? " disabled" : ""}`}>
              <span className="user-main">
                <b>
                  {u.name}
                  {u.id === me.id && <span className="muted small">（自分）</span>}
                </b>
                <span className="muted small">{u.email}</span>
              </span>
              <span className={`badge${u.role === "admin" ? " badge-on" : ""}`}>{u.disabled ? "停止中" : ROLE[u.role]}</span>
              {u.id !== me.id && (
                <span className="user-actions">
                  {!u.disabled && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy !== null}
                      onClick={() => void run(`role-${u.id}`, () => account.updateUser(u.id, { role: u.role === "admin" ? "member" : "admin" }), u.role === "admin" ? `${u.name} をメンバーにしました` : `${u.name} を管理者にしました`)}
                    >
                      {u.role === "admin" ? "メンバーにする" : "管理者にする"}
                    </button>
                  )}
                  <button type="button" className="btn btn-sm" disabled={busy !== null} onClick={() => resetPassword(u)}>
                    パスワードを決め直す
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={busy !== null}
                    onClick={async () => {
                      if (!u.disabled && !(await askConfirm(`${u.name} を止めますか？ログイン中の端末もすべて使えなくなります。会議のデータは消えません。`, { ok: "止める", danger: true }))) return;
                      void run(`dis-${u.id}`, () => account.updateUser(u.id, { disabled: !u.disabled }), u.disabled ? `${u.name} を使えるようにしました` : `${u.name} を止めました`);
                    }}
                  >
                    {u.disabled ? "使えるようにする" : "止める"}
                  </button>
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {adding ? (
        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10, padding: 14 }}>
          <div className="grid-2">
            <label className="field">
              メールアドレス
              <input className="input" type="email" autoComplete="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="name@example.com" />
            </label>
            <label className="field">
              名前
              <input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="山田 花子" />
            </label>
            <label className="field">
              初めのパスワード（8 文字以上）
              <input className="input" type="text" autoComplete="off" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
            </label>
            <label className="field">
              権限
              <select className="select" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as AccountUser["role"] })}>
                <option value="member">メンバー</option>
                <option value="admin">管理者（ユーザーとキーを管理できる）</option>
              </select>
            </label>
          </div>
          <div className="test-row">
            <button type="button" className="btn btn-md btn-primary" onClick={() => void add()} disabled={busy !== null || !form.email.trim() || form.password.length < 8}>
              {busy === "add" ? "追加しています…" : "追加する"}
            </button>
            <button type="button" className="btn btn-md" onClick={() => setAdding(false)}>
              やめる
            </button>
          </div>
        </div>
      ) : (
        <div className="test-row">
          <button type="button" className="btn btn-md" onClick={() => setAdding(true)}>
            ユーザーを追加
          </button>
        </div>
      )}
      {msg && (
        <p className={msg.ok ? "result-ok" : "error-text"} role="status" style={{ margin: 0 }}>
          {msg.text}
        </p>
      )}
    </section>
  );
}
