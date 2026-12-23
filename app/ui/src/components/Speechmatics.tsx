import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { EventMap, Speaker, SpeechmaticsStatus } from "../types";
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
  const refresh = useCallback(async () => {
    const request = ++seq.current;
    setFailed(false);
    try {
      const current = await api.speechmaticsStatus();
      if (request === seq.current) setStatus(current);
    } catch {
      if (request === seq.current) setFailed(true);
    }
  }, []);
  useEffect(() => {
    const off = meetingId && on("speechmatics_state", (e) => {
      if (e.meetingId !== meetingId) return;
      setStatus((prev) => prev && { ...prev, active: e.active });
      void refresh();
    });
    void refresh();
    return () => { ++seq.current; if (off) off(); };
  }, [meetingId, refresh]);
  return { status, failed, refresh };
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
      <input ref={input} className="input mono" type="password" autoComplete="off" spellCheck={false}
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

export function SpeechmaticsSettings() {
  const { status, failed, refresh } = useStatus();
  const input = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const save = async (remove: boolean) => {
    const key = remove ? null : input.current?.value.trim();
    if (busy || key === undefined || key === "") return;
    setBusy(true);
    setMessage("");
    try {
      if (remove && !(await askConfirm("この Mac のキーチェーンから myrec 専用の Speechmatics API キーを削除します。", { title: "キーの登録を解除しますか？", ok: "解除する", danger: true }))) return;
      await api.setSpeechmaticsKey(key);
      if (input.current) input.current.value = "";
      setFilled(false);
      setMessage(remove ? "登録を解除しました" : "キーを保存しました");
      await refresh();
    } catch {
      setMessage("キーを変更できませんでした。キーチェーンへのアクセスを確認してください。");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="engine-opt">
      <div>
        <span className="name">{enhanced}（会議中の切り替え用）</span>
        <span className="desc">会議中にエンジン名を押すと切り替えられます。{disclosure}</span>
      </div>
      {failed ? <RetryStatus retry={refresh} /> : !status ? <span className="hint">確認しています…</span> : (
        <>
          <div className="speech-key-row">
            <KeyInput configured={status.configured} disabled={busy} input={input} onFilled={(v) => { setFilled(v); setMessage(""); }} />
            <button type="button" className="btn btn-md" disabled={!filled || busy} onClick={() => void save(false)}>
              {status.configured ? "キーを変更" : "キーを保存"}
            </button>
          </div>
          <div className="test-row">
            <span className="hint">この Mac のキーチェーンに myrec 専用として保存します。</span>
            <span className="badge">{status.configured ? "登録済み" : "未登録"}</span>
            {status.configured && <button type="button" className="btn-link" disabled={busy} onClick={() => void save(true)}>登録を解除</button>}
          </div>
          {message && <span role="status" className="small">{message}</span>}
        </>
      )}
    </div>
  );
}

export function SpeechmaticsSwitch({ meetingId, original, disabled }: {
  meetingId: string;
  original: string;
  disabled: boolean;
}) {
  const { status, failed, refresh } = useStatus(meetingId);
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

  const change = async () => {
    if (switching.current || !local || disabled) return;
    switching.current = true;
    setBusy(true);
    setError("");
    let saving = !active && !existing && !status.configured;
    try {
      if (saving) {
        const key = input.current?.value.trim();
        if (!key) return;
        await api.setSpeechmaticsKey(key);
        if (!mounted.current) return;
        if (input.current) input.current.value = "";
        setFilled(false);
        saving = false;
      }
      await api.switchSpeechmatics(meetingId, !active, !active && existing);
      setOpen(false);
      toast(active ? `${original}に戻しました` : `${enhanced} に切り替えました`);
    } catch (e) {
      setError(saving ? "キーを保存できませんでした。キーチェーンへのアクセスを確認してください。" : errorMessage(e));
    } finally {
      if (mounted.current) await refresh();
      switching.current = false;
      setBusy(false);
    }
  };

  if (failed && !open) return <RetryStatus retry={refresh} />;
  if (!local) return <span className="strip-meta engine">{status ? original : "確認中…"}</span>;
  const name = active ? enhanced : original;
  const needsKey = !active && !existing && !status.configured;
  return (
    <>
      <button type="button" className={`btn btn-sm speech-switch${active ? " on" : ""}`} disabled={busy || disabled}
        title="文字起こしエンジンを切り替える" aria-haspopup="dialog"
        onClick={() => { setError(""); setFilled(false); setExisting(!status.configured && status.hasExisting); setOpen(true); }}>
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
                  <option value="myrec">{status.configured ? "myrec の登録済みキー" : "myrec に新しく登録"}</option>
                  <option value="existing">この Mac の既存キーを今回だけ使う</option>
                </select>
              </label>}
              {needsKey && <KeyInput configured={false} input={input} onFilled={setFilled} disabled={busy} />}
              <span className="hint">
                {existing ? "キーチェーンの「Speechmatics - Codex API」を使います。myrec には保存しません。"
                  : status.configured ? "キーの変更・解除は「設定」の「文字起こし」から行えます。" : "この Mac のキーチェーンに myrec 専用として保存します。"}
              </span>
            </>
          )}
          {error && <div className="error-text" role="alert">{error}</div>}
          <div className="dialog-actions">
            <button type="button" className="btn btn-md" onClick={() => setOpen(false)} disabled={busy}>やめる</button>
            <button type="button" className="btn btn-md btn-primary" onClick={() => void change()} disabled={busy || (needsKey && !filled)}>
              {busy ? "切り替え中…" : active ? `${original}に戻す` : needsKey ? "保存して切り替える" : "切り替える"}
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}
