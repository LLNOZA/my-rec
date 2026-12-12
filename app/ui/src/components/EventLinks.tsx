import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import { href } from "../router";
import type { CalendarLink, DirEventLinks, DirEventRef, DirOverview, MacEvent } from "../types";
import { toast } from "./Toast";
import { LinkedProfiles } from "./MeetingLinks";

type Kind = "person" | "company";
const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s/g, "");

// カレンダーの下書きや招待先は送らない。別の回へ移ると検索や書き込み結果も切り替える。
export function EventLinks({ event }: { event: DirEventRef & Pick<MacEvent, "attendees"> }) {
  const { id, uid, calendarId, start } = event;
  const ref = { id, uid, calendarId, start };
  return <EventLinkEditor key={JSON.stringify(ref)} event={ref} attendees={event.attendees} />;
}

function EventLinkEditor({ event, attendees }: { event: DirEventRef; attendees: MacEvent["attendees"] }) {
  const [links, setLinks] = useState<DirEventLinks>();
  const [directory, setDirectory] = useState<DirOverview>();
  const [adding, setAdding] = useState<Kind>();
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let alive = true;
    setError("");
    api.dir.event(event).then(r => alive && setLinks(r), e => alive && setError(errorMessage(e)));
    return () => { alive = false; };
  }, [retry]); // event の識別子は親の key に含まれる

  const edit = async (kind: Kind | undefined) => {
    setAdding(kind);
    setQuery("");
    setError("");
    if (!kind || directory) return;
    setBusy(true);
    try { setDirectory(await api.dir.overview()); }
    catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const change = async (kind: Kind, id: string, remove: boolean) => {
    setBusy(true);
    setError("");
    try {
      setLinks(await api.dir.changeEvent(event, kind === "person" ? { personIds: [id] } : { companyIds: [id] }, remove));
      setAdding(undefined);
    } catch (e) {
      const message = errorMessage(e);
      setError(message);
      toast("予定の紐づけを保存できませんでした。" + message);
    }
    finally { setBusy(false); }
  };

  if (!links) return error ? (
    <div className="small" role="alert">{error} <button type="button" className="btn btn-sm" onClick={() => setRetry(t => t + 1)}>再読み込み</button></div>
  ) : <span className="muted small" role="status">人物・会社を読み込んでいます…</span>;

  const guests = new Set(attendees.filter(a => !a.self && a.email).map(a => norm(a.email!)));
  const person = adding === "person";
  const linked = new Set((person ? links.people : links.companies).map(x => x.id));
  const results = !adding || !directory ? [] : (person
    ? directory.people.map(p => ({
        id: p.id, name: p.name, info: [p.companyName, p.title, ...p.emails].filter(Boolean).join(" ・ "),
        guest: p.emails.some(email => guests.has(norm(email))),
      }))
    : directory.companies.map(c => ({ id: c.id, name: c.name, info: c.domains.join(" ・ "), guest: false }))
  ).filter(x => !linked.has(x.id) && norm(x.name + x.info).includes(norm(query)))
    .sort((a, b) => Number(b.guest) - Number(a.guest));
  const row = (kind: Kind, title: string) => {
    const entries = kind === "person" ? links.people : links.companies;
    return (
      <div className="event-link-row">
        <span className="cal-field-name">{title}</span>
        <span className="people-chips">
          {!entries.length && <span className="small muted">未設定</span>}
          {entries.map(x => (
            <span className="person link-chip" key={x.id}>
              <a className="person-name" href={href({ name: "directory", kind, id: x.id })}>{x.name}</a>
              {"companyName" in x && x.companyName && <span className="person-email">{x.companyName}</span>}
              <button type="button" disabled={busy} className="link-x" aria-label={x.name + " をこの予定から外す"} onClick={() => void change(kind, x.id, true)}>×</button>
            </span>
          ))}
        </span>
        <button type="button" className="btn btn-sm" disabled={busy} aria-expanded={adding === kind}
          onClick={() => void edit(adding === kind ? undefined : kind)}>{adding === kind ? "閉じる" : "＋ " + title + "を追加"}</button>
      </div>
    );
  };
  return (
    <div className="event-links" aria-busy={busy}>
      {row("person", "人物")}
      {row("company", "会社")}
      {adding && (
        <div className="event-picker" onKeyDown={e => { if (e.key === "Escape") { e.stopPropagation(); void edit(undefined); } }}>
          <input autoFocus key={adding} type="search" className="input" aria-label={person ? "人物を検索" : "会社を検索"}
            placeholder={person ? "名前・会社・メールアドレスで検索" : "会社名・ドメインで検索"}
            value={query} onChange={e => setQuery(e.target.value)} />
          <div className="event-candidates">
            {results.slice(0, 50).map(x => (
              <button type="button" key={x.id} disabled={busy} onClick={() => void change(adding, x.id, false)}>
                <span>{x.name} {x.guest && <small>参加者と一致</small>}</span>
                {x.info && <span className="muted small">{x.info}</span>}
              </button>
            ))}
          </div>
          {directory && !results.length && <span className="small muted">追加できる候補がありません。</span>}
          {results.length > 50 && <span className="small muted">先頭の50件を表示中です。検索で絞り込めます。</span>}
          <a className="small" href={href({ name: "directory" })}>会社・人の一覧で新しく登録</a>
        </div>
      )}
      {busy && <div role="status" className="small muted">{directory || !adding ? "保存しています…" : "読み込んでいます…"}</div>}
      {error && <div role="alert" className="small error-text">{error} {!directory && adding && <button type="button" className="btn btn-sm" onClick={() => void edit(adding)}>再読み込み</button>}</div>}
      <LinkedProfiles links={links} />
    </div>
  );
}

// 記録がまだ同期されていない会議中にも、同じ予定の相手を確認できる。
export function LiveEventLinks({ link }: { link?: CalendarLink | null }) {
  const [open, setOpen] = useState(false);
  if (!link?.start || link.detached || !(link.uid || (link.id && link.calendarId))) return null;
  return (
    <details className="cal-section cal-private live-event-links" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>myrec 専用　この予定の人物・会社</summary>
      {open && <EventLinks event={{ id: link.id ?? "", uid: link.uid, calendarId: link.calendarId ?? "", start: link.start, attendees: [] }} />}
    </details>
  );
}
