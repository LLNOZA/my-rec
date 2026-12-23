import type { Notice, NoticeKind } from "../types";

const AREA: Record<NoticeKind, string> = {
  permission: "アプリ",
  recovered: "アプリ",
  upload: "録音",
  track_failed: "文字起こし",
  reconnecting: "文字起こし",
  echo: "文字起こし",
  engine_unavailable: "文字起こし",
  openai_key: "文字起こし",
  bot_waiting: "録音ボット",
  bot_failed: "録音ボット",
  ingesting: "録音ボット",
  upcoming: "カレンダー",
  silence_mic: "録音",
  silence_all: "録音",
  browser_no_audio: "録音",
  browser_silent_after_change: "録音",
  browser_switched: "録音",
  title_failed: "会議名",
  vocab_seeded: "単語登録",
  minutes_failed: "議事メモ",
  dismissed: "アプリ",
};
const ERROR_KINDS: NoticeKind[] = ["minutes_failed", "title_failed", "silence_mic", "silence_all", "upload", "track_failed", "bot_failed", "engine_unavailable", "openai_key"];

interface Props {
  notices: Notice[];
  busy: string | null;
  onAction: (notice: Notice, actionId: string) => void;
}

/** 状態とエラーのカード。メイン領域の上に積む */
export function NoticeStack({ notices, busy, onAction }: Props) {
  if (notices.length === 0) return null;
  return (
    <section className="notices" aria-label="お知らせ" aria-live="polite">
      {notices.map((n) => {
        const browserAudio = n.kind === "browser_no_audio" || n.kind === "browser_silent_after_change";
        const isErr = browserAudio || ERROR_KINDS.includes(n.kind);
        return (
          <article key={n.id} className={browserAudio ? "card notice notice-browser-audio" : "card notice"} role={isErr ? "alert" : undefined} aria-labelledby={`notice-${n.id}`}>
            <div className="notice-head">
              <span className="badge badge-meta">{AREA[n.kind] ?? "アプリ"}</span>
              <button type="button" className="notice-close" aria-label="閉じる" disabled={busy === n.id} onClick={() => onAction(n, "dismiss")}>
                ×
              </button>
            </div>
            <h2 id={`notice-${n.id}`} className={`notice-title${isErr ? " err" : ""}`}>
              {n.title}
            </h2>
            <p className="notice-body">{n.body}</p>
            {n.actions.length > 0 && (
              <div className="notice-actions">
                {n.actions.map((a) => (
                  <button
                    key={a.id}
                    type="button"
                    className="btn btn-md"
                    disabled={busy === n.id}
                    onClick={() => onAction(n, a.id)}
                  >
                    {a.label}
                  </button>
                ))}
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}
