// 会議の見張り（17.13）の知らせ。画面の右上の小さな窓（ラベル "call-番号"）にだけ出す。
// 前面のアプリからフォーカスを奪わない窓なので、キー操作は受けない。ボタンはマウスで押す。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, isTauri, on } from "../api";
import type { CallPrompt } from "../types";

const CONSENT = "本日の会議は、議事録を作るために記録・文字起こしさせていただきます。よろしいでしょうか。";
const W = 372;

function hm(iso: string) {
  const d = new Date(iso);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

async function fitWindow(h: number) {
  if (!isTauri) return;
  try {
    const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setSize(new LogicalSize(W, Math.ceil(h)));
  } catch {
    /* 大きさを変えられなくても出す */
  }
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

export function CallWindow() {
  const [p, setP] = useState<CallPrompt | null>(null);
  const [left, setLeft] = useState(0);
  const [hover, setHover] = useState(false);
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  // 知らせが替わったら、数え直す（知らせと残り秒を一緒に替え、0 のまま数え始めないようにする）
  const show = (x: CallPrompt | null) => {
    setMenu(false);
    setCopied(false);
    setBusy(false);
    setLeft(x ? ((x.type === "start" && !x.auto) || x.type === "join" ? (x.showFor ?? 15) : (x.countdown ?? 0)) : 0);
    setP(x);
  };
  useEffect(() => {
    document.documentElement.classList.add("call-window");
    void api.callPromptState().then(show).catch(() => {});
    return on("call_prompt", show);
  }, []);

  const act = (action: string) => {
    if (!p || busy) return;
    setBusy(true);
    void api.callPromptAction(p.id, action).catch(() => setBusy(false));
  };

  // 1 秒ずつ減らす。マウスを載せているあいだと、メニューを開いているあいだは止める
  useEffect(() => {
    if (!p || p.type === "error" || hover || menu || busy) return;
    if (left <= 0) {
      if (p.type === "end") act("stop");
      else if (p.auto) act("start");
      else act("timeout");
      return;
    }
    const t = window.setTimeout(() => setLeft((x) => x - 1), 1000);
    return () => window.clearTimeout(t);
  }, [p, left, hover, menu, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => void fitWindow(el.getBoundingClientRect().height + 16));
    ro.observe(el);
    return () => ro.disconnect();
  }, [p?.id]);

  if (!p) return null;
  const countdown = p.type === "end" || (p.type === "start" && p.auto);

  return (
    <div className="callwin" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <div className="callwin-box" ref={boxRef} role="alertdialog" aria-labelledby="callwin-title">
        <div className="callwin-head">
          <span className={`callwin-icon ${p.type}`} aria-hidden="true">
            {p.type === "end" ? "■" : p.type === "error" ? "!" : p.type === "join" ? "▶" : "●"}
          </span>
          <div className="callwin-text">
            <p className="callwin-title" id="callwin-title">
              {p.title}
            </p>
            <p className="callwin-body">{p.body}</p>
            {p.event && (
              <p className="callwin-event">
                予定：{hm(p.event.start)}〜{hm(p.event.end)}　{p.event.title}
              </p>
            )}
          </div>
          {p.type === "start" && (
            <button type="button" className="callwin-more" aria-label="ほかの操作" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
              ⋯
            </button>
          )}
          {p.type !== "start" && (
            <button type="button" className="callwin-more" aria-label="閉じる" onClick={() => act(p.type === "end" ? "keep" : p.type === "join" ? "timeout" : "dismiss")}>
              ×
            </button>
          )}
        </div>
        {menu && (
          <div className="callwin-menu" role="menu">
            <button type="button" role="menuitem" onClick={() => act("auto_app")}>
              {p.app} では、いつも自動で記録する
            </button>
            <button type="button" role="menuitem" onClick={() => act("mute_app")}>
              {p.app} では知らせない
            </button>
            <button type="button" role="menuitem" onClick={() => act("settings")}>
              設定を開く
            </button>
          </div>
        )}
        <div className="callwin-actions">
          {p.type === "start" && (
            <>
              <button type="button" className="btn btn-md btn-primary" disabled={busy} onClick={() => act("start")}>
                {p.auto ? `記録する（${left}）` : "記録する"}
              </button>
              <button type="button" className="btn btn-md" disabled={busy} onClick={() => act("dismiss")}>
                {p.auto ? "やめる" : "今回はしない"}
              </button>
            </>
          )}
          {p.type === "end" && (
            <>
              <button type="button" className="btn btn-md btn-primary" disabled={busy} onClick={() => act("stop")}>
                止めて保存（{left}）
              </button>
              <button type="button" className="btn btn-md" disabled={busy} onClick={() => act("keep")}>
                続ける
              </button>
            </>
          )}
          {p.type === "join" && (
            <div className="callwin-join">
              <button type="button" className="btn btn-md btn-primary" disabled={busy} onClick={() => act("join_bot")}>
                参加してボットを呼ぶ
              </button>
              <button type="button" className="btn btn-md" disabled={busy} onClick={() => act("join_record")}>
                参加して文字起こしする
              </button>
              <button type="button" className="btn btn-md" disabled={busy} onClick={() => act("join")}>
                参加だけする
              </button>
            </div>
          )}
          {p.type === "error" && (
            <>
              <button type="button" className="btn btn-md btn-primary" onClick={() => act("open")}>
                myrec を開く
              </button>
              <button type="button" className="btn btn-md" onClick={() => act("dismiss")}>
                閉じる
              </button>
            </>
          )}
        </div>
        {p.type === "start" && (
          <p className="callwin-foot">
            記録することを、参加者に伝えましょう。
            <button
              type="button"
              className="callwin-link"
              onClick={() =>
                void copy(CONSENT).then((ok) => {
                  setCopied(ok);
                })
              }
            >
              {copied ? "コピーしました" : "伝える一言をコピー"}
            </button>
          </p>
        )}
        {countdown && hover && <p className="callwin-paused">マウスを載せているあいだは待ちます</p>}
      </div>
    </div>
  );
}
