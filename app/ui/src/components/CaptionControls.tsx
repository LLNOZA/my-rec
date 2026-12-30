import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { api, errorMessage, on } from "../api";
import type { CaptionStyle } from "../captionFrame";
import { href } from "../router";
import { BrowserPicker } from "./BrowserPicker";
import { copyConsent } from "./Consent";
import { toast } from "./Toast";
import { Pop } from "./usePopup";

type Options = CaptionStyle & { micLocale: "ja-JP" | "en-US" };
type Status = Options & {
  meetingId: string;
  state: "closed" | "ready" | "live" | "hidden" | "ended";
  error?: string;
};
type Action = "open" | "begin" | "hide" | "end" | "style" | "status";
const defaults: Options = { micLocale: "ja-JP", theme: "dark", scale: "normal" };
const titles = { closed: "同時翻訳", ready: "字幕の待機中", live: "字幕を表示中", hidden: "字幕は非表示", ended: "翻訳を終了" };

function control(action: Action, meetingId: string, { micLocale, theme, scale }: Options) {
  return invoke<Status>("caption_control", { action, meetingId, micLocale, theme, scale });
}

const Context = createContext<{
  current: Status | null;
  busy: Action | null;
  run: (action: Action, meetingId: string, options: Options) => void;
} | null>(null);

// 画面を移動しても非表示にできるよう、本体で一度だけ購読する。
export function CaptionProvider({ children }: { children: ReactNode }) {
  const [current, setCurrent] = useState<Status | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const request = useRef(0);
  const previous = useRef<Status | null>(null);
  const event = useRef(0);
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    const connect = async () => {
      const stop = await listen<Status>("caption_state", ({ payload }) => {
        if (!alive) return;
        ++event.current;
        // 同じ状態が字幕更新ごとに通知されても、会議画面全体を描き直さない。
        const last = previous.current;
        if (last?.meetingId === payload.meetingId && last.state === payload.state &&
            last.scale === payload.scale && last.theme === payload.theme &&
            last.micLocale === payload.micLocale && last.error === payload.error) return;
        previous.current = payload;
        setCurrent(payload);
        if (payload.error && payload.error !== last?.error) toast(payload.error);
      }, { target: { kind: "WebviewWindow", label: "main" } });
      if (!alive) return stop();
      off = stop;
      const id = await api.webLiveMeeting();
      if (!id || !alive || event.current || request.current) return;
      const initial = await control("status", id, defaults);
      if (alive && !event.current && !request.current) { previous.current = initial; setCurrent(initial); }
    };
    void connect().catch(() => { if (alive) toast("同時翻訳の状態を確認できませんでした"); });
    return () => { alive = false; off?.(); };
  }, []);

  const run = async (action: Action, meetingId: string, options: Options) => {
    // 隠す操作だけは開始・設定変更の完了を待たない。
    if (busy && action !== "hide") return;
    const seq = ++request.current;
    const before = event.current;
    setBusy(action);
    try {
      const result = await control(action, meetingId, options);
      if (request.current === seq && before === event.current) { previous.current = result; setCurrent(result); }
    } catch (err) {
      if (request.current === seq) toast(errorMessage(err));
    } finally {
      if (request.current === seq) setBusy(null);
    }
  };
  return <Context.Provider value={{ current, busy, run }}>{children}</Context.Provider>;
}

export function useCaptionState(meetingId: string) {
  const ctx = useContext(Context);
  return ctx?.current?.meetingId === meetingId ? ctx.current.state : "closed";
}

function HideButton({ status }: { status: Status }) {
  const ctx = useContext(Context)!;
  return (
    <button type="button" className="btn btn-sm btn-danger-fill" onClick={() => ctx.run("hide", status.meetingId, status)}>
      今すぐ隠す
    </button>
  );
}

export function CaptionBanner({ meetingId }: { meetingId?: string }) {
  const ctx = useContext(Context);
  const status = ctx?.current;
  if (!status || status.meetingId === meetingId || status.state === "closed" || status.state === "ended") return null;
  return (
    <div className="caption-banner">
      <span role="status">{titles[status.state]}</span>
      <a href={href({ name: "meeting", id: status.meetingId })}>会議に戻る</a>
      {status.state === "live" && <HideButton status={status} />}
    </div>
  );
}

function Choice<T extends string>({ label, value, options, disabled, onSelect }: {
  label: string; value: T; options: [T, string][]; disabled: boolean; onSelect: (next: T) => void;
}) {
  return (
    <div className="caption-choice" role="group" aria-label={label}>
      {options.map(([key, name]) => (
        <button key={key} type="button" aria-pressed={key === value} disabled={disabled}
          onClick={() => { if (key !== value) onSelect(key); }}>{name}</button>
      ))}
    </div>
  );
}

export function CaptionControls({ meetingId, engine }: { meetingId: string; engine: string }) {
  const { current, run, busy } = useContext(Context)!;
  const status = current?.meetingId === meetingId ? current : null;
  const state = status?.state ?? "closed";
  const open = state === "ready" || state === "live" || state === "hidden";
  const live = state === "live";
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<Options>(defaults);
  const [enhanced, setEnhanced] = useState(false);
  const holder = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = open && status ? status : draft;
  const japanese = options.micLocale === "ja-JP";
  const adjust = (patch: Partial<Options>) => {
    const next = { ...options, ...patch };
    if (open) run("style", meetingId, next);
    else setDraft(next);
  };

  useEffect(() => {
    if (!expanded) return;
    let alive = true;
    const dismiss = (e: PointerEvent) => {
      if (!holder.current?.contains(e.target as Node)) setExpanded(false);
    };
    document.addEventListener("pointerdown", dismiss);
    void api.speechmaticsStatus().then((s) => {
      if (alive) setEnhanced(s.active && s.meetingId === meetingId);
    }).catch(() => {});
    const off = on("speechmatics_state", (s) => {
      if (s.meetingId === meetingId) setEnhanced(s.active);
    });
    return () => { alive = false; document.removeEventListener("pointerdown", dismiss); off(); };
  }, [expanded, meetingId]);

  return (
    <span className="caption-controls" ref={holder} onKeyDown={(e) => {
      if (e.key !== "Escape" || !expanded) return;
      e.preventDefault();
      setExpanded(false);
      trigger.current?.focus();
    }}>
      <button type="button" ref={trigger} className={`btn btn-sm${live ? " caption-on" : ""}`}
        aria-expanded={expanded} aria-haspopup="dialog" onClick={() => setExpanded(!expanded)}>
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3 6h18v12H3zM6 10h4m3 0h5M6 14h6m3 0h3" />
        </svg>
        {open ? titles[state] : "同時翻訳"} <span aria-hidden="true">▾</span>
      </button>
      {(live || busy === "begin") && status && <HideButton status={status} />}
      {expanded && (
        <Pop className="caption-pop" role="dialog" aria-label="同時翻訳">
          <div className="caption-setting">
            <strong>同時翻訳</strong>
            <button type="button" className="btn btn-sm" disabled={live || !!busy}
              title={live ? "字幕を隠すと言語を変更できます" : "自分と相手の言語を入れ替える"}
              onClick={() => adjust({ micLocale: japanese ? "en-US" : "ja-JP" })}>言語を入れ替え</button>
          </div>
          <div className="caption-setting">
            <span><b className="caption-who">A</b>自分のマイク</span>
            <strong>{japanese ? "日本語" : "English"}</strong>
          </div>
          <div className="caption-setting">
            <span><b className="caption-who other">B</b>相手の音声</span>
            <strong>{japanese ? "English" : "日本語"}</strong>
          </div>
          <BrowserPicker captionMode inPanel disabled={live || !!busy} />
          {enhanced && <p className="error-text">文字起こしを通常のエンジンに戻してから字幕を表示してください。</p>}
          <p>音声認識　{enhanced ? "Speechmatics Enhanced" : engine}　／　翻訳　Claude</p>
          <hr />
          <div className="caption-setting">文字サイズ
            <Choice label="文字サイズ" value={options.scale} disabled={!!busy}
              options={[["small", "小"], ["normal", "標準"], ["large", "大"]]} onSelect={(scale) => adjust({ scale })} />
          </div>
          <div className="caption-setting">背景
            <Choice label="背景" value={options.theme} disabled={!!busy}
              options={[["dark", "黒"], ["light", "白"]]} onSelect={(theme) => adjust({ theme })} />
          </div>
          <hr />
          {!live && <>
            <p>アプリを選ぶと録音対象がすぐ変わります。翻訳中は選んだアプリだけに絞ります。同じブラウザの別タブの音も入ります。Safariは対象外です。</p>
            <p><strong>会議アプリのミュートは連動しません。</strong>私的な会話の前に字幕を隠し、myrecのマイクもミュートしてください。</p>
            <p>表示中の原文を翻訳のためClaudeに送ります。API利用料がかかります。訳文はmyrecに保存しません。</p>
          </>}
          {status?.error && <p className="error-text" role="alert">{status.error}</p>}
          {state === "ended" && <p>会議アプリで共有を停止し、字幕の別窓を閉じてください。</p>}
          {open && !live && <p className="caption-instruction">{state === "ready"
            ? "参加者に翻訳を伝え、会議アプリで「myrec 字幕」の窓だけを共有してから表示を始めてください。"
            : "ここから再開すると、新しく話した内容だけが表示されます。"}</p>}
          {live && <p>「今すぐ隠す」で字幕をすべて消し、翻訳を止めます。録音と文字起こしは続きます。</p>}
          {!live && <button type="button" className="btn btn-md btn-primary caption-start" disabled={!!busy}
            onClick={() => run(open ? "begin" : "open", meetingId, options)}>
            {busy === "open" ? "開いています…" : busy === "begin" ? "準備しています…" :
              state === "ready" ? "字幕を表示" : state === "hidden" ? "ここから再開" : "字幕の別窓を開く"}
          </button>}
          {open && <div className="caption-setting">
            <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => run("open", meetingId, options)}>別窓を手前に</button>
            <button type="button" className="btn btn-sm" onClick={() => void copyConsent(true).then((ok) =>
              toast(ok ? "翻訳の告知文をコピーしました" : "コピーできませんでした"))}>告知文をコピー</button>
            <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => run("end", meetingId, options)}>翻訳を終了</button>
          </div>}
        </Pop>
      )}
    </span>
  );
}
