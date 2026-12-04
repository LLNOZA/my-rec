// キャプチャ（17.8）：会議中に、選んだウィンドウ（Mac）やタブ・ウィンドウ（ブラウザ版）を撮って、字幕の流れの中に挟む
import { useEffect, useRef, useState } from "react";
import { api, audioSrc, errorMessage, isWeb, on } from "../api";
import type { CaptureItem, CaptureTarget } from "../types";
import { clock } from "../format";
import { toast } from "./Toast";


/** 会議中の「📷 キャプチャ」と、撮る対象の表示・選び直し */
export function CaptureControls({ meetingId }: { meetingId: string }) {
  const [target, setTarget] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [perm, setPerm] = useState(false);
  const afterPick = useRef(false);

  const shoot = async () => {
    setBusy(true);
    try {
      await api.captureNow(meetingId);
      toast("キャプチャを残しました");
    } catch (e) {
      const m = errorMessage(e);
      if (m.startsWith("no_target")) {
        afterPick.current = true;
        void pick();
      } else if (m.startsWith("permission")) setPerm(true);
      else toast(`撮れませんでした：${m}`);
    } finally {
      setBusy(false);
    }
  };
  const pick = async () => {
    if (isWeb) {
      try {
        const r = await api.pickCaptureSurface();
        setTarget(r.label);
        if (afterPick.current) {
          afterPick.current = false;
          void shoot();
        }
      } catch (e) {
        afterPick.current = false;
        toast(errorMessage(e));
      }
    } else setPicking(true);
  };
  // ⌃⌥S で撮れなかったとき（対象が未選択・許可がない）
  useEffect(
    () =>
      on("capture_failed", (e) => {
        if (e.meetingId !== meetingId) return;
        if (e.message.startsWith("no_target")) {
          afterPick.current = true;
          void pick();
        } else if (e.message.startsWith("permission")) setPerm(true);
        else toast(`撮れませんでした：${e.message}`);
      }),
    [meetingId], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // ブラウザ版：このページを見ているときの ⌃⌥S
  useEffect(() => {
    if (!isWeb) return;
    const f = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.altKey && (e.key === "s" || e.key === "S" || e.code === "KeyS")) {
        e.preventDefault();
        void shoot();
      }
    };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, [meetingId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!isWeb) api.listCaptureTargets().then((r) => r.current && setTarget(label(r.current)), () => {});
  }, []);

  return (
    <span className="capture-ctl">
      <button type="button" className="btn btn-sm" onClick={() => void shoot()} disabled={busy} title="選んだウィンドウ（タブ）を撮って、字幕の流れに残します（⌃⌥S）">
        📷 キャプチャ
      </button>
      <button type="button" className="btn btn-sm capture-target" onClick={() => void pick()} title="撮る対象を選ぶ">
        {target ? `対象：${target}` : "対象を選ぶ"}
      </button>
      {picking && (
        <TargetPicker
          onClose={() => ((afterPick.current = false), setPicking(false))}
          onPicked={(t) => {
            setTarget(label(t));
            setPicking(false);
            if (afterPick.current) {
              afterPick.current = false;
              void shoot();
            }
          }}
          onPermission={() => (setPicking(false), setPerm(true))}
        />
      )}
      {perm && <PermissionDialog onClose={() => setPerm(false)} onGranted={() => (setPerm(false), toast("画面収録が許可されました。もう一度撮ってください"))} />}
    </span>
  );
}

/** Mac：画面収録の許可がないとき。macOS に尋ねさせる → システム設定 → 開き直す、の順に案内する */
function PermissionDialog({ onClose, onGranted }: { onClose: () => void; onGranted: () => void }) {
  const [step, setStep] = useState<"first" | "asked">("first");
  const [busy, setBusy] = useState(false);
  // showModal で出す（いちばん手前の層に出るので、親の枠で見切れない）
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const request = async () => {
    setBusy(true);
    try {
      if (await api.screenAccess(true)) return onGranted();
      setStep("asked");
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const check = async () => {
    setBusy(true);
    try {
      if (await api.screenAccess(false)) onGranted();
      else toast("まだ許可されていません。システム設定で myrec をオンにしたら、myrec を開き直してください");
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <dialog ref={ref} className="confirm cap-perm" aria-labelledby="cap-perm-h" onCancel={(e) => (e.preventDefault(), onClose())}>
      <h2 id="cap-perm-h">画面収録の許可が必要です</h2>
      {step === "first" ? (
        <p>画面を撮るには、macOS の「画面収録」で myrec を許可します。「許可を求める」を押すと macOS が尋ねてくるので、許可してください。</p>
      ) : (
        <>
          <p>
            システム設定の「プライバシーとセキュリティ」→「画面収録とシステムオーディオ録音」の<b>上の段（画面とシステムオーディオ収録）</b>で、<b>myrec</b> をオンにしてください。
          </p>
          <p className="muted small" style={{ margin: 0 }}>
            「myrec 音声」（または古い版の「myrec」がもう1つ）は音声を取るためのもので、こちらは画面とは別です。オンにしたら、myrec を開き直すと撮れるようになります（記録中の会議はいったん終わります）。
          </p>
        </>
      )}
      <div className="dialog-actions" style={{ flexWrap: "wrap" }}>
        <button type="button" className="btn btn-md" onClick={onClose}>
          閉じる
        </button>
        {step === "first" ? (
          <button type="button" className="btn btn-md btn-primary" disabled={busy} onClick={() => void request()}>
            許可を求める
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-md" onClick={() => void api.openPrivacy("audio")}>
              システム設定を開く
            </button>
            <button type="button" className="btn btn-md" disabled={busy} onClick={() => void check()}>
              許可を確かめる
            </button>
            <button type="button" className="btn btn-md btn-primary" onClick={() => void api.relaunchApp()}>
              myrec を開き直す
            </button>
          </>
        )}
      </div>
    </dialog>
  );
}

const label = (t: CaptureTarget) => (t.kind === "display" ? t.title : `${t.app}${t.title ? `（${t.title}）` : ""}`);

/** Mac：撮る対象（ウィンドウ・画面）を選ぶ */
function TargetPicker({ onClose, onPicked, onPermission }: { onClose: () => void; onPicked: (t: CaptureTarget) => void; onPermission: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [list, setList] = useState<CaptureTarget[] | null>(null);
  const [current, setCurrent] = useState<CaptureTarget | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    ref.current?.showModal();
    api.listCaptureTargets().then(
      (r) => (setList(r.targets), setCurrent(r.current)),
      (e) => {
        const m = errorMessage(e);
        if (m.startsWith("permission")) onPermission();
        else setError(m);
      },
    );
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const choose = async (t: CaptureTarget) => {
    await api.setCaptureTarget(t);
    onPicked(t);
  };
  const windows = (list ?? []).filter((t) => t.kind === "window");
  const displays = (list ?? []).filter((t) => t.kind === "display");
  return (
    <dialog ref={ref} className="confirm cap-picker" aria-labelledby="cap-pick-h" onCancel={(e) => (e.preventDefault(), onClose())}>
      <h2 id="cap-pick-h">撮る対象を選ぶ</h2>
      <p className="muted small" style={{ margin: 0 }}>
        会議のアプリ（Zoom・Teams）、ブラウザ、資料（Keynote・PowerPoint）などのウィンドウ、または画面全体。ほかのウィンドウに隠れていても撮れます（最小化していると撮れません）。
      </p>
      {error && <p className="error-text">{error}</p>}
      {!list && !error && <p className="muted small">読み込んでいます…</p>}
      {list && (
        <div className="cap-list" role="listbox" aria-label="撮る対象">
          {windows.map((t) => (
            <button key={`w${t.id}`} type="button" role="option" aria-selected={current?.kind === "window" && current.id === t.id} className="cap-opt" onClick={() => void choose(t)}>
              <b>{t.app}</b>
              <span className="muted">{t.title || "（名前のないウィンドウ）"}</span>
              <span className="muted small mono">
                {t.width}×{t.height}
                {t.onScreen ? "" : " ・ 別のデスクトップ"}
              </span>
            </button>
          ))}
          {displays.map((t) => (
            <button key={`d${t.id}`} type="button" role="option" aria-selected={current?.kind === "display" && current.id === t.id} className="cap-opt" onClick={() => void choose(t)}>
              <b>{t.title}</b>
              <span className="muted small">通知やほかのウィンドウも写ります</span>
            </button>
          ))}
          {list.length === 0 && <p className="muted small">撮れるウィンドウがありません。会議のアプリを開いてから選んでください。</p>}
        </div>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn btn-md" onClick={onClose}>
          やめる
        </button>
      </div>
    </dialog>
  );
}

/** 撮った画像。押すと大きく見る */
export function CaptureImage({ meetingId, item, start, compact }: { meetingId: string; item: CaptureItem; start: Date; compact?: boolean }) {
  const [src, setSrc] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  const dlg = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    let alive = true;
    api.captureSrc(meetingId, item.file).then(
      (r) => alive && setSrc(r?.path ? audioSrc(r.path) : (r?.url ?? null)),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [meetingId, item.file]);
  useEffect(() => {
    if (big) dlg.current?.showModal();
  }, [big]);
  return (
    <figure className={`cap-fig${compact ? " compact" : ""}`}>
      <button type="button" className="cap-thumb" onClick={() => setBig(true)} aria-label={`${clock(start, item.ms)} のキャプチャを大きく見る`}>
        {src ? <img src={src} alt={`${clock(start, item.ms)} のキャプチャ${item.source ? `（${item.source}）` : ""}`} loading="lazy" /> : <span className="cap-ph">画像を読み込んでいます…</span>}
      </button>
      <figcaption className="muted small">
        <span className="mono">{clock(start, item.ms)}</span> のキャプチャ{item.source ? ` ・ ${item.source}` : ""}
      </figcaption>
      {big && (
        <dialog ref={dlg} className="cap-big" onClose={() => setBig(false)} onClick={(e) => e.target === dlg.current && dlg.current?.close()} aria-label="キャプチャ">
          {src && <img src={src} alt="" />}
          <div className="cap-big-bar">
            <span className="small">
              <span className="mono">{clock(start, item.ms)}</span>
              {item.source ? ` ・ ${item.source}` : ""}
            </span>
            <span style={{ flex: 1 }} />
            {src && (
              <a className="btn btn-sm" href={src} download={item.file} target="_blank" rel="noreferrer">
                保存
              </a>
            )}
            <button type="button" className="btn btn-sm" onClick={() => dlg.current?.close()}>
              閉じる
            </button>
          </div>
        </dialog>
      )}
    </figure>
  );
}

/** 会議のキャプチャの一覧（増えたら追う） */
export function useCaptures(meetingId: string, initial: CaptureItem[] | undefined): CaptureItem[] {
  const [list, setList] = useState<CaptureItem[]>(initial ?? []);
  useEffect(() => setList(initial ?? []), [meetingId, initial?.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => on("captures_changed", (e) => e.meetingId === meetingId && setList(e.captures)), [meetingId]);
  return list;
}

/** クリップボード・ドロップの中の画像を取り出す */
export function imageFromTransfer(dt: DataTransfer | null): File | null {
  if (!dt) return null;
  for (const it of Array.from(dt.items ?? [])) {
    if (it.kind === "file" && it.type.startsWith("image/")) return it.getAsFile();
  }
  for (const f of Array.from(dt.files ?? [])) if (f.type.startsWith("image/")) return f;
  return null;
}

const KEEP_SIDE = 3200;
const MAX_SIDE = 2560;

/** 自分で撮った画像を会議に貼る。PNG で大きすぎなければそのまま、それ以外は JPEG にして縮める */
export async function pasteCapture(meetingId: string, file: File): Promise<void> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((ok, ng) => {
      const i = new Image();
      i.onload = () => ok(i);
      i.onerror = () => ng(new Error("画像を読めませんでした"));
      i.src = url;
    });
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    let b64: string;
    let size = { w, h };
    if ((file.type === "image/png" || file.type === "image/jpeg") && Math.max(w, h) <= KEEP_SIDE && file.size <= 8 * 1024 * 1024) {
      const buf = new Uint8Array(await file.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      b64 = btoa(bin);
    } else {
      const k = Math.min(1, MAX_SIDE / Math.max(w, h));
      size = { w: Math.round(w * k), h: Math.round(h * k) };
      const c = document.createElement("canvas");
      c.width = size.w;
      c.height = size.h;
      const g = c.getContext("2d");
      if (!g) throw new Error("画像を変換できませんでした");
      g.fillStyle = "#fff";
      g.fillRect(0, 0, size.w, size.h);
      g.drawImage(img, 0, 0, size.w, size.h);
      b64 = c.toDataURL("image/jpeg", 0.9).split(",")[1] ?? "";
    }
    await api.addCaptureImage(meetingId, b64, size.w, size.h);
    toast("画像を貼り付けました");
  } catch (e) {
    toast(`画像を貼り付けられませんでした：${errorMessage(e)}`);
  } finally {
    URL.revokeObjectURL(url);
  }
}
