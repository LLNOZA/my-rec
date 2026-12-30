import { useCallback, useEffect, useRef, useState } from "react";
import { api, isWeb, on } from "../api";
import type { EventMap, Speaker, SpeechmaticsStatus } from "../types";
import { ACCOUNT_CHANGED } from "./AccountBadge";
import { canImportKey, keyLocation, keyRevision, verificationLabel } from "../speechmaticsKey";
import { engineLabel } from "../format";
import { askConfirm } from "./askConfirm";
import { toast } from "./Toast";

const enhanced = engineLabel("speechmatics");
const disclosure = "切り替え後の音声だけを、マイクと会議アプリ・ブラウザの2系統に分けて Speechmatics に送信します。利用時間に応じて料金がかかります。";

type Partials = Partial<Record<Speaker, EventMap["speechmatics_partial"]>>;

// 未確定の文字列はここだけで保持。発言一覧、印、AI への入力には渡さない。
export function useSpeechmaticsPartials(meetingId: string, runId?: string) {
  const [lines, setLines] = useState<Partials>({});
  useEffect(() => {
    setLines({});
    if (!runId) return;
    const offPartial = on("speechmatics_partial", (e) => {
      if (e.meetingId === meetingId) setLines((prev) => ({ ...prev, [e.speaker]: e.text ? e : undefined }));
    });
    const offState = on("speechmatics_state", (e) => {
      if (e.meetingId === meetingId && !e.active) setLines({});
    });
    return () => { offPartial(); offState(); };
  }, [meetingId, runId]);
  return lines;
}

function useStatus(meetingId?: string) {
  const [status, setStatus] = useState<SpeechmaticsStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  const session = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++seq.current;
    try {
      const current = await api.speechmaticsStatus();
      if (request !== seq.current) return null;
      setFailed(false);
      setStatus(current);
      return current;
    } catch {
      if (request === seq.current) setFailed(true);
      return null;
    }
  }, []);
  useEffect(() => {
    const update = () => { void refresh(); };
    const visible = () => { if (!document.hidden) update(); };
    const account = () => {
      ++session.current;
      setStatus(null);
      update();
    };
    const storage = (e: StorageEvent) => {
      if (isWeb && (e.key === "myrec.webToken" || e.key === null)) account();
    };
    const off = meetingId && on("speechmatics_state", (e) => {
      if (e.meetingId !== meetingId) return;
      setStatus((prev) => prev && { ...prev, active: e.active });
      update();
    });
    window.addEventListener("focus", update);
    window.addEventListener(ACCOUNT_CHANGED, account);
    window.addEventListener("storage", storage);
    document.addEventListener("visibilitychange", visible);
    update();
    return () => {
      ++seq.current;
      ++session.current;
      if (off) off();
      window.removeEventListener("focus", update);
      window.removeEventListener(ACCOUNT_CHANGED, account);
      window.removeEventListener("storage", storage);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [meetingId, refresh]);
  return { status, failed, refresh, session };
}

// 応答や例外にキーが混ざっても画面に出さない。保存の成否と接続結果は別に扱う。
async function verifyKey() {
  try {
    const result = await api.testSpeechmaticsKey();
    return typeof result?.ok === "boolean" ? result.ok : null;
  } catch {
    return null;
  }
}

// キーは入力欄から保存処理へ直接渡す。設定の自動保存・同期・エラー表示に含めない。
function KeyInput({ configured, disabled, input, onFilled }: {
  configured: boolean;
  disabled: boolean;
  input: React.RefObject<HTMLInputElement>;
  onFilled: (filled: boolean) => void;
}) {
  return (
    <label className="field">
      Speechmatics API キー
      <input ref={input} className="input mono" type="password" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
        disabled={disabled} placeholder={configured ? "変更するときだけ入力" : "API キーを入力"}
        onChange={(e) => onFilled(!!e.target.value.trim())}
        onPaste={(e) => e.stopPropagation()}
        onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }} />
    </label>
  );
}

function RetryStatus({ retry }: { retry: () => void }) {
  return <button type="button" className="btn btn-sm" onClick={retry}>Speechmatics の状態を再確認</button>;
}

type KeyAction = "save" | "test" | "delete" | "import";

export function SpeechmaticsSettings() {
  const { status, failed, refresh, session } = useStatus();
  const input = useRef<HTMLInputElement>(null);
  const editing = useRef<string | null>(null);
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState<KeyAction | null>(null);
  const [notice, setNotice] = useState<{ revision: string | null; text: string } | null>(null);
  const [tested, setTested] = useState<{ revision: string; ok: boolean } | null>(null);
  const unavailable = failed || !!status?.syncError;
  const revision = status && keyRevision(status);
  const source = status?.scope;
  const setMessage = (text: string, latest?: SpeechmaticsStatus | null) =>
    setNotice(text ? { text, revision: latest ? keyRevision(latest) : revision } : null);
  useEffect(() => {
    // ログイン先が変わった場合だけ破棄する。同じアカウントの再取得では入力を保つ。
    editing.current = null;
    setFilled(false);
    setMessage("");
    setTested(null);
    setBusy(null);
  }, [source]);
  const change = async (action: KeyAction) => {
    if (!status || busy || unavailable) return;
    const account = session.current;
    const current = () => session.current === account;
    const removing = action === "delete";
    const copying = action === "import";
    const writing = action !== "test";
    setBusy(action);
    setMessage("");
    try {
      if (removing && !await askConfirm(status.scope === "account"
        ? "同じ myrec アカウントのブラウザ版とすべての Mac から登録を削除します。Mac に別途保存したローカルキーは残ります。"
        : "この Mac のキーチェーンから myrec 専用のキーを削除します。",
        { title: "Speechmatics のキーを削除しますか？", ok: "削除する", danger: true })) return;
      if (copying && !await askConfirm("この Mac の myrec 専用キーを、ログイン中のアカウントに登録します。元のキーはこの Mac に残ります。",
        { title: "アカウントにコピーしますか？", ok: "コピーして接続を確認" })) return;
      if (!current()) return;
      // 入力・削除確認の間に別端末で更新されていれば、自動で上書きしない。
      const latest = await refresh();
      if (!current() || !latest || latest.syncError) return;
      if (keyRevision(latest) !== (editing.current ?? revision) || (copying && !canImportKey(latest))) {
        editing.current = action === "save" ? keyRevision(latest) : null;
        setMessage("登録状況が変わりました。変更は行っていません。最新の状態を確認して、もう一度操作してください。", latest);
        return;
      }
      if (writing) {
        if (copying) await api.importSpeechmaticsKey();
        else {
          const key = removing ? null : input.current?.value.trim();
          if (key === undefined || key === "") return;
          await api.setSpeechmaticsKey(key);
        }
        if (!current()) return;
        if (input.current) input.current.value = "";
        editing.current = null;
        setFilled(false);
        setTested(null);
      }
      const ok = removing ? null : await verifyKey();
      if (!current()) return;
      const saved = await refresh();
      if (!current()) return;
      if (saved && ok !== null) setTested({ revision: keyRevision(saved), ok });
      if (removing) setMessage("登録を削除しました。", saved);
      else {
        const prefix = copying ? "コピーしました。" : writing ? "保存しました。" : "";
        setMessage(prefix + (ok === true ? "接続を確認しました。" : ok === false
          ? "認証を確認できませんでした。キーと接続状況を確認してください。"
          : "接続結果を取得できませんでした。もう一度「接続を確認」を押してください。"), saved);
      }
    } catch {
      if (!current()) return;
      const latest = await refresh();
      if (current()) setMessage("変更結果を確認できませんでした。登録状況と接続先を確認してください。", latest);
    } finally {
      if (current()) setBusy(null);
    }
  };
  const verified = status?.verified ?? (tested?.revision === revision ? tested.ok : null);
  const title = isWeb ? "w-speechmatics" : "speechmatics-h";
  return (
    <section className="speech-settings" aria-labelledby={title}>
      <h2 className="h2" id={title}>Speechmatics</h2>
      <p className="hint">
        Mac 版の会議中に文字起こしのエンジン名を押すと、{enhanced} に切り替えられます。{disclosure}
      </p>
      {unavailable && <div className="test-row">
        <span className="error-text" role="alert">登録状況を取得できませんでした。接続とログイン状態を確認してください。</span>
        <RetryStatus retry={refresh} />
      </div>}
      {!status && !failed && <span className="hint">登録状況を確認しています…</span>}
      {status && <>
        <div className="test-row" aria-live="polite">
          <strong>{source === "account" ? "myrec アカウント" : "この Mac のみ"}</strong>
          {!unavailable && <span className="badge">{status.configured ? "登録済み" : "未登録"}</span>}
          {!unavailable && status.configured &&
            <span className={`badge${verified === true ? " badge-on" : verified === false ? " badge-err" : ""}`}>{verificationLabel(verified)}</span>}
        </div>
        <p className="hint">{keyLocation(status)} 保存したキーの値は表示されません。</p>
        <div className="speech-key-row">
          <KeyInput key={source} configured={status.configured} disabled={!!busy} input={input} onFilled={(v) => {
            editing.current = v ? editing.current ?? revision : null;
            setFilled(v);
            setMessage("");
          }} />
          <button type="button" className="btn btn-md btn-primary" disabled={!filled || !!busy || unavailable} onClick={() => void change("save")}>
            {busy === "save" ? "保存・確認中…" : status.configured ? "変更して接続を確認" : "保存して接続を確認"}
          </button>
        </div>
        {status.configured && <div className="test-row">
          <button type="button" className="btn btn-md" disabled={filled || !!busy || unavailable} onClick={() => void change("test")}>
            {busy === "test" ? "確認中…" : "接続を確認"}
          </button>
          <button type="button" className="btn btn-md btn-danger" disabled={filled || !!busy || unavailable} onClick={() => void change("delete")}>キーを削除</button>
        </div>}
        {canImportKey(status) && <div className="test-row">
          <button type="button" className="btn btn-md" disabled={filled || !!busy || unavailable} onClick={() => void change("import")}>
            {busy === "import" ? "コピー・確認中…" : "この Mac のキーをアカウントにコピー"}
          </button>
          <span className="hint">この Mac の myrec 専用キーは自動では同期しません。</span>
        </div>}
        {notice?.revision === revision && <span role="status" className="small">{notice.text}</span>}
      </>}
    </section>
  );
}

export function SpeechmaticsSwitch({ meetingId, original, disabled }: {
  meetingId: string;
  original: string;
  disabled: boolean;
}) {
  const { status, failed, refresh, session } = useStatus(meetingId);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [existing, setExisting] = useState(false);
  const switching = useRef(false);
  const mounted = useRef(false);
  const active = !!status?.active;
  const local = status?.meetingId === meetingId;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // 自動復帰が起きたら、開いていた「戻す」を「切り替える」に変えてしまわない。
  useEffect(() => { setOpen(false); }, [local, disabled, active]);
  useEffect(() => {
    const d = dialog.current;
    if (open && d) {
      d.showModal();
      return () => d.close();
    }
  }, [open]);

  const show = async () => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      const latest = active ? status : await refresh();
      if (!mounted.current || !latest || latest.meetingId !== meetingId || latest.active !== active) return;
      setError("");
      setFilled(false);
      setExisting(!latest.syncError && !latest.configured && latest.hasExisting);
      setOpen(true);
    } finally {
      setBusy(false);
    }
  };

  const change = async () => {
    if (switching.current || !local || disabled) return;
    const account = session.current;
    const current = () => mounted.current && session.current === account;
    switching.current = true;
    setBusy(true);
    setError("");
    let saving = false;
    try {
      if (!active && !existing) {
        const latest = await refresh();
        if (!current() || !latest || latest.syncError) {
          if (current()) setError("キーの登録状況を確認できませんでした。");
          return;
        }
        if (latest.meetingId !== meetingId || latest.active || keyRevision(latest) !== keyRevision(status) || (filled && latest.configured)) {
          setError("登録状況が変わりました。画面を開き直して確認してください。");
          return;
        }
        if (!latest.configured) {
          const key = input.current?.value.trim();
          if (!key) return;
          saving = true;
          await api.setSpeechmaticsKey(key);
          if (!current()) return;
          if (input.current) input.current.value = "";
          setFilled(false);
          saving = false;
          const ok = await verifyKey();
          if (!current()) return;
          if (!ok) {
            setError("キーは保存しましたが、認証を確認できませんでした。設定の Speechmatics で接続を確認してください。");
            return;
          }
        }
      }
      await api.switchSpeechmatics(meetingId, !active, !active && existing);
      if (!current()) return;
      setOpen(false);
      toast(active ? `${original}に戻しました` : `${enhanced} に切り替えました`);
    } catch {
      if (current()) setError(saving ? "キーの保存結果を確認できませんでした。" : "文字起こしを切り替えられませんでした。接続とキーを確認してください。");
    } finally {
      if (current()) await refresh();
      switching.current = false;
      setBusy(false);
    }
  };

  if (failed && !open && !active) return <RetryStatus retry={refresh} />;
  if (!local) return <span className="strip-meta engine">{status ? original : "確認中…"}</span>;
  const name = active ? enhanced : original;
  const needsKey = !active && !existing && !status.syncError && (!status.configured || filled);
  return (
    <>
      <button type="button" className={`btn btn-sm speech-switch${active ? " on" : ""}`} disabled={busy || disabled}
        title="文字起こしエンジンを切り替える" aria-haspopup="dialog"
        onClick={() => void show()}>
        {busy ? "切り替え中…" : name} <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <dialog ref={dialog} className="confirm speech-dialog" aria-labelledby="speech-title"
          onCancel={(e) => { e.preventDefault(); if (!busy) setOpen(false); }}
          onKeyDown={(e) => e.stopPropagation()}>
          <h2 id="speech-title">{active ? `${original}に戻しますか？` : enhanced}</h2>
          {active ? (
            <p>Speechmatics への音声送信を止め、ここから先は {original}で文字起こしを続けます。</p>
          ) : (
            <>
              <p>{disclosure} 同じボタンから {original}に戻せます。</p>
              {status.hasExisting && <label className="field">
                使用するキー
                <select className="select" value={existing ? "existing" : "myrec"} disabled={busy}
                  onChange={(e) => { setExisting(e.target.value === "existing"); setFilled(false); setError(""); }}>
                  <option value="myrec">{status.syncError ? "myrec の登録状況を確認できません" : status.configured ? "myrec の登録済みキー" : "myrec に新しく登録"}</option>
                  <option value="existing">この Mac の既存キーを今回だけ使う</option>
                </select>
              </label>}
              {needsKey && <KeyInput configured={false} input={input} onFilled={setFilled} disabled={busy} />}
              <span className="hint">
                {existing ? "キーチェーンの「Speechmatics - Codex API」を使います。myrec には保存しません。"
                  : status.syncError ? "アカウントのキーを確認できませんでした。接続とログイン状態を確認してください。"
                  : status.configured ? `登録済み（${verificationLabel(status.verified)}）。変更・削除は「設定」の「Speechmatics」から行えます。`
                  : keyLocation(status)}
              </span>
            </>
          )}
          {error && <div className="error-text" role="alert">{error}</div>}
          <div className="dialog-actions">
            <button type="button" className="btn btn-md" onClick={() => setOpen(false)} disabled={busy}>やめる</button>
            <button type="button" className="btn btn-md btn-primary" onClick={() => void change()} disabled={busy || (needsKey && !filled) || (!active && !existing && !!status.syncError)}>
              {busy ? "切り替え中…" : active ? `${original}に戻す` : needsKey ? "保存して切り替える" : "切り替える"}
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}
