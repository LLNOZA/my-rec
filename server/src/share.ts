// 議事メモの共有リンク（17.10）：会議の議事メモ（なければ要約）を、ログインなしで読めるページにする。
// 自分用のメモ・字幕・録音・録画は出さない。リンクは止められる（止めたら同じ URL は二度と開けない）。
import type { SqlDb } from "./sql.ts";

const KEY = (t: string) => `share:${t}`;
const OF = (uid: string, mid: string) => `share-of:${uid}:${mid}`;

function put(db: SqlDb, key: string, value: string, now: string) {
  db.prepare("INSERT INTO app_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at").run(key, value, now);
}
function get(db: SqlDb, key: string): string | null {
  const r = db.prepare("SELECT value FROM app_config WHERE key = ?").get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

export function shareOf(db: SqlDb, uid: string, meetingId: string): string | null {
  return get(db, OF(uid, meetingId));
}

export function createShare(db: SqlDb, uid: string, meetingId: string, now: string): string {
  const cur = shareOf(db, uid, meetingId);
  if (cur) return cur;
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  put(db, KEY(token), JSON.stringify({ uid, meetingId, createdAt: now }), now);
  put(db, OF(uid, meetingId), token, now);
  return token;
}

export function revokeShare(db: SqlDb, uid: string, meetingId: string) {
  const t = shareOf(db, uid, meetingId);
  if (!t) return;
  db.prepare("DELETE FROM app_config WHERE key = ? OR key = ?").run(KEY(t), OF(uid, meetingId));
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 議事メモの Markdown（見出し・箇条書き・番号・チェック）を HTML にする。ほかの記法は文字のまま */
export function mdToHtml(md: string): string {
  const out: string[] = [];
  let list: "ul" | "ol" | null = null;
  const close = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of md.split("\n")) {
    const line = raw.trimEnd();
    let m: RegExpExecArray | null;
    if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) {
      close();
      const lv = Math.min(3, m[1].length) + 1;
      out.push(`<h${lv}>${esc(m[2])}</h${lv}>`);
    } else if ((m = /^\s*-\s+\[( |x)\]\s+(.*)$/i.exec(line))) {
      if (list !== "ul") (close(), out.push('<ul class="todo">'), (list = "ul"));
      out.push(`<li><span class="box" aria-hidden="true">${m[1].trim() ? "☑" : "☐"}</span>${esc(m[2])}</li>`);
    } else if ((m = /^\s*[-・]\s+(.*)$/.exec(line))) {
      if (list !== "ul") (close(), out.push("<ul>"), (list = "ul"));
      out.push(`<li>${esc(m[1])}</li>`);
    } else if ((m = /^\s*\d+\.\s+(.*)$/.exec(line))) {
      if (list !== "ol") (close(), out.push("<ol>"), (list = "ol"));
      out.push(`<li>${esc(m[1])}</li>`);
    } else if (!line.trim()) {
      close();
    } else {
      close();
      out.push(`<p>${esc(line)}</p>`);
    }
  }
  close();
  return out.join("\n");
}

/** 会議の文書から、共有ページに出す Markdown を作る：議事メモ ＞ 要約。自分用のメモは、ほかになくても出さない（17.84） */
export function shareMarkdown(doc: any): { title: string; md: string } | null {
  const title = String(doc?.meeting?.title ?? "会議");
  if (typeof doc?.minutes?.text === "string" && doc.minutes.text.trim()) return { title, md: doc.minutes.text };
  const s = doc?.summaryData;
  if (s && typeof s === "object" && !(s.manual && !s.todos?.length)) {
    const parts: string[] = [`# ${title}`];
    const overview = s.overview || (s.manual && typeof doc.summary === "string" ? doc.summary.trim() : "");
    if (overview) parts.push(`\n## 概要\n${overview}`);
    const box = (x: any) => ({ ...x, text: `[${x?.done ? "x" : " "}] ${x?.text}` });
    const sec = (h: string, items: any[]) => (Array.isArray(items) && items.length ? `\n## ${h}\n${items.map((x) => `- ${x.text}${x.owner ? `（${x.owner}${x.due ? `・${x.due}` : ""}）` : ""}`).join("\n")}` : "");
    parts.push(sec("決まったこと", s.decisions), sec("課題", s.issues), sec("次にやること", Array.isArray(s.todos) ? s.todos.map(box) : []));
    return { title, md: parts.filter(Boolean).join("\n") };
  }
  if (typeof doc?.summary === "string" && doc.summary.trim()) return { title, md: `# ${title}\n\n${doc.summary}` };
  return null;
}

export function sharePage(db: SqlDb, token: string): Response {
  const notFound = () => new Response(page("見つかりません", "<p>このリンクは止められたか、正しくありません。</p>"), { status: 404, headers: HEADERS });
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return notFound();
  const v = get(db, KEY(token));
  if (!v) return notFound();
  let ref: { uid: string; meetingId: string };
  try {
    ref = JSON.parse(v);
  } catch {
    return notFound();
  }
  const row = db.prepare("SELECT data FROM sync_docs WHERE id = ? AND user_id = ? AND deleted = 0").get(ref.meetingId, ref.uid) as { data: string | null } | undefined;
  if (!row?.data) return notFound();
  let doc: any;
  try {
    doc = JSON.parse(row.data);
  } catch {
    return notFound();
  }
  const sm = shareMarkdown(doc);
  if (!sm) return new Response(page(doc?.meeting?.title ?? "会議", "<p>まだ議事メモがありません。</p>"), { status: 200, headers: HEADERS });
  const when = typeof doc?.meeting?.startedAt === "string" ? new Date(Date.parse(doc.meeting.startedAt) + 9 * 3600_000).toISOString().slice(0, 16).replace("T", " ") : "";
  return new Response(page(sm.title, `${when ? `<p class="when">${esc(when)}</p>` : ""}${mdToHtml(sm.md)}`), { status: 200, headers: HEADERS });
}

const HEADERS = { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" };

function page(title: string, body: string): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
:root{--ink:#0b0c0c;--muted:#5a625f;--line:#dfe3e1;--bg:#fff;--mint:#0b7552}
@media (prefers-color-scheme: dark){:root{--ink:#f4f6f5;--muted:#a3aba8;--line:#2a2f2d;--bg:#0b0c0c;--mint:#6fe3bb}}
body{margin:0;background:var(--bg);color:var(--ink);font-family:"Hiragino Sans","Noto Sans JP","Yu Gothic",system-ui,sans-serif;line-height:1.75}
main{max-width:760px;margin:0 auto;padding:32px 20px 64px}
h2{font-size:24px;line-height:1.4;margin:0 0 4px}h3{font-size:17px;margin:28px 0 8px;padding-bottom:4px;border-bottom:1px solid var(--line)}h4{font-size:15px;margin:18px 0 4px}
p,li{font-size:15px}ul,ol{padding-left:22px}.when{color:var(--muted);margin:0 0 8px;font-size:13px}
ul.todo{list-style:none;padding-left:0}ul.todo .box{margin-right:6px;color:var(--mint)}
footer{margin-top:40px;color:var(--muted);font-size:12px;border-top:1px solid var(--line);padding-top:12px}
</style></head><body><main>${body}<footer>myrec で作った議事メモ（読むだけのページ）</footer></main></body></html>`;
}
