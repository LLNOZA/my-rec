// 会議のあとに送る・共有する（17.10）：議事メモ（なければ要約・メモ）をコピー、Slack 向け、メールの下書き、読むだけの共有リンク
import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import type { MeetingExtra } from "../types";
import { todoLine } from "../digest";
import { inlineToText } from "../notesMarkdown";
import { toast } from "./Toast";
import { Pop } from "./usePopup";

/** 送る文（Markdown）：議事メモ ＞ 要約 ＞ メモ */
export function shareText(title: string, startedAt: string, extra: MeetingExtra): string | null {
  if (extra.minutes?.text?.trim()) return extra.minutes.text;
  const when = new Date(startedAt).toLocaleString("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const s = extra.summaryData;
  if (s && !(s.manual && !s.todos.length)) {
    // 宿題だけを書いた入れ物（17.85）なら、前からある要約の文を概要に出す
    const overview = s.overview || (s.manual ? extra.summary?.trim() : "");
    const sec = (h: string, items: { text: string; owner?: string | null; due?: string | null }[]) =>
      items.length ? `\n## ${h}\n${items.map((x) => `- ${x.text}${x.owner ? `（${x.owner}${x.due ? `・${x.due}` : ""}）` : ""}`).join("\n")}` : "";
    return [`# ${title}`, when, overview ? `\n## 概要\n${overview}` : "", sec("決まったこと", s.decisions), sec("課題", s.issues), s.todos.length ? `\n## 次にやること\n${s.todos.map(todoLine).join("\n")}` : ""].filter(Boolean).join("\n");
  }
  if (extra.summary?.trim()) return `# ${title}\n${when}\n\n${extra.summary}`;
  if (extra.notes?.trim()) return `# ${title}\n${when}\n\n## メモ\n${extra.notes}`;
  return null;
}

/** Slack 向け：見出しは太字、番号・箇条書きは「•」、チェックは「☐」 */
export function slackText(md: string): string {
  return md
    .split("\n")
    .map((l) => {
      const h = /^#{1,3}\s+(.*)$/.exec(l);
      if (h) return `*${inlineToText(h[1])}*`;
      const c = /^(\s*)-\s+\[( |x)\]\s+(.*)$/i.exec(l);
      if (c) return `${c[1]}${c[2].trim() ? "☑" : "☐"} ${inlineToText(c[3], "*", "~")}`;
      const b = /^(\s*)-\s+(.*)$/.exec(l);
      if (b) return `${b[1]}• ${inlineToText(b[2], "*", "~")}`;
      return inlineToText(l, "*", "~");
    })
    .join("\n");
}

/** メール向け：記号を減らした平文 */
function mailText(md: string): string {
  return md
    .split("\n")
    .map((l) => {
      const h = /^(#{1,3})\s+(.*)$/.exec(l);
      if (h) return `${h[1].length === 1 ? "" : "■ "}${inlineToText(h[2])}`;
      const c = /^(\s*)-\s+\[( |x)\]\s+(.*)$/i.exec(l);
      if (c) return `${c[1]}・${inlineToText(c[3])}${c[2].trim() ? "（済み）" : ""}`;
      const b = /^(\s*)-\s+(.*)$/.exec(l);
      if (b) return `${b[1]}・${inlineToText(b[2])}`;
      return inlineToText(l);
    })
    .join("\n");
}

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast("コピーできませんでした");
  }
}

export function SendMenu({ meetingId, title, startedAt, extra }: { meetingId: string; title: string; startedAt: string; extra: MeetingExtra }) {
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 開いたときに会議を読み直す（作ったばかりの議事メモ・要約・メモも送れるように）
  const [fresh, setFresh] = useState<MeetingExtra | null>(null);
  const ex = fresh ?? extra;
  const text = shareText(title, startedAt, ex);
  // 共有リンクに出るのは議事メモか要約だけ。メモしかない会議では作らせない（17.84）
  const linkable = !!(ex.minutes?.text?.trim() || (ex.summaryData && (!ex.summaryData.manual || ex.summaryData.todos.length)) || ex.summary?.trim());
  useEffect(() => {
    if (!open) return;
    api.getShareLink(meetingId).then(setLink, () => setLink(null));
    api.getMeeting(meetingId).then((d) => setFresh(d.extra ?? {}), () => {});
  }, [open, meetingId]);
  const close = () => setOpen(false);
  const people = (ex.participants ?? []).map((p) => p.email).filter((e): e is string => !!e && /@/.test(e));
  return (
    <div className="more-menu send-menu">
      <button type="button" className="btn btn-sm btn-primary" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        送る・共有
      </button>
      {open && (
        <Pop className="more-pop" role="menu" onKeyDown={(e) => e.key === "Escape" && close()}>
          {!text && <p className="muted small" style={{ margin: "6px 10px" }}>議事メモ（または要約・メモ）ができると送れます。</p>}
          <button type="button" role="menuitem" disabled={!text} onClick={() => (close(), void copy(text!, "コピーしました"))}>
            コピー（Markdown）
          </button>
          <button type="button" role="menuitem" disabled={!text} onClick={() => (close(), void copy(slackText(text!), "Slack 向けにコピーしました。貼り付けてください"))}>
            Slack 向けにコピー
          </button>
          <button
            type="button"
            role="menuitem"
            disabled={!text}
            onClick={() => {
              close();
              const url = `mailto:${people.map(encodeURIComponent).join(",")}?subject=${encodeURIComponent(`【議事メモ】${title}`)}&body=${encodeURIComponent(mailText(text!) + (link ? `\n\n共有ページ：${link}` : ""))}`;
              window.location.href = url;
            }}
            title={people.length ? `宛先：${people.join("、")}` : "宛先は空です"}
          >
            メールの下書きを作る{people.length ? `（参加者 ${people.length}名）` : ""}
          </button>
          <hr />
          {link ? (
            <>
              <button type="button" role="menuitem" onClick={() => (close(), void copy(link, "共有リンクをコピーしました（ログインなしで議事メモ・要約だけ読めます）"))}>
                共有リンクをコピー
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await api.revokeShareLink(meetingId);
                    setLink(null);
                    toast("共有リンクを止めました。前のリンクはもう開けません");
                  } catch (e) {
                    toast(`止められませんでした：${errorMessage(e)}`);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                共有リンクを止める
              </button>
            </>
          ) : (
            <button
              type="button"
              role="menuitem"
              disabled={busy || !linkable}
              title={linkable ? undefined : "議事メモか要約ができると作れます。自分用のメモは共有リンクに出しません"}
              onClick={async () => {
                setBusy(true);
                try {
                  const u = await api.createShareLink(meetingId);
                  setLink(u);
                  if (u) await copy(u, "共有リンクを作ってコピーしました（ログインなしで議事メモ・要約だけ読めます。自分用のメモ・字幕・録音は出ません）");
                } catch (e) {
                  toast(`共有リンクを作れませんでした：${errorMessage(e)}`);
                } finally {
                  setBusy(false);
                  close();
                }
              }}
            >
              共有リンクを作る（読むだけ）
            </button>
          )}
        </Pop>
      )}
    </div>
  );
}
