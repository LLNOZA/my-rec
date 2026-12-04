// 17.14 会議の中で単語を登録すると、AI が字幕の聞き間違い（テアトル → 手当る など）を探して直す。
// 自動で直したとき（記録中の 1 分ごと・会議の終わり）も、知らせに「元に戻す」を付ける。
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, isWeb, on } from "../api";
import { toast } from "./Toast";
import { Pop } from "./usePopup";

function undo(meetingId: string, batch: string) {
  api.undoTermFixes(meetingId, batch).then(
    (n) => toast(n ? `${n} か所を元に戻しました` : "戻す所はありませんでした"),
    (e) => toast(errorMessage(e)),
  );
}

/** 会議の画面に置く：AI が直したら知らせる */
export function useTermFixToasts(meetingId: string) {
  useEffect(() => {
    if (isWeb) return;
    return on("terms_fixed", (e) => {
      if (e.meetingId !== meetingId || !e.count) return;
      const words = [...new Set(e.pairs.map((p) => `「${p.to}」`))].join("");
      toast(`AI が ${words}の聞き間違いを ${e.count} か所直しました`, { label: "元に戻す", onClick: () => undo(meetingId, e.batch) });
    });
  }, [meetingId]);
}

/** 字幕の欄の「単語を登録」 */
export function TermButton({ meetingId }: { meetingId: string }) {
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    // 字幕で選んでいる文字があれば入れておく（直してから登録できる）
    const sel = window.getSelection()?.toString().trim() ?? "";
    if (sel && sel.length <= 50 && !sel.includes("\n")) setTerm(sel);
    window.setTimeout(() => input.current?.focus(), 0);
    const f = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && !busy && setOpen(false);
    document.addEventListener("mousedown", f);
    return () => document.removeEventListener("mousedown", f);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  if (isWeb) return null;
  const submit = async () => {
    const t = term.trim();
    if (!t || busy) return;
    setBusy(true);
    try {
      const r = await api.addTermInMeeting(meetingId, t);
      setOpen(false);
      setTerm("");
      // 直した所があれば terms_fixed の知らせが出る
      if (!r.fixed) toast(`「${r.term}」を${r.added ? "登録しました" : "見直しました"}。直す所はありませんでした`);
    } catch (e) {
      toast(`字幕を見直せませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="more-menu" ref={box}>
      <button type="button" className="btn btn-sm" aria-expanded={open} onClick={() => setOpen((o) => !o)} title="社名・人名など、正しく文字にならない言葉を登録すると、AI が字幕の聞き間違いを直します">
        単語を登録
      </button>
      {open && (
        <Pop className="more-pop term-pop" role="dialog" aria-label="単語を登録">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <label className="field" style={{ fontWeight: 400 }}>
              <span className="small">正しい表記（社名・製品名・人名など）</span>
              <input ref={input} className="input" value={term} maxLength={50} onChange={(e) => setTerm(e.target.value)} placeholder="例：テアトル" disabled={busy} onKeyDown={(e) => e.key === "Escape" && setOpen(false)} />
            </label>
            <p className="muted small" style={{ margin: "6px 0 8px" }}>
              AI がこの会議の字幕から聞き間違い（「手当る」など）を探して直します。次の会議からも効きます。
            </p>
            <button type="submit" className="btn btn-sm btn-primary" disabled={!term.trim() || busy} style={{ width: "100%" }}>
              {busy ? "AI が字幕を見直しています…" : "登録して直す"}
            </button>
          </form>
        </Pop>
      )}
    </div>
  );
}
