import { useEffect, useState } from "react";
import { api, errorMessage } from "../api";
import { href } from "../router";
import type { CalendarLink, DirEventLinks, DirEventRef, MacEvent } from "../types";
import { toast } from "./Toast";
import { LinkedProfiles } from "./MeetingLinks";
import { DirPicker, companyItem, personItem } from "./DirPicker";

type Kind = "person" | "company";
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

// カレンダーの下書きや招待先は送らない。別の回へ移ると検索や書き込み結果も切り替える。
export function EventLinks({ event }: { event: DirEventRef & Pick<MacEvent, "attendees"> }) {
  const { id, uid, calendarId, start } = event;
  const ref = { id, uid, calendarId, start };
  return <EventLinkEditor key={JSON.stringify(ref)} event={ref} attendees={event.attendees} />;
}

function EventLinkEditor({ event, attendees }: { event: DirEventRef; attendees: MacEvent["attendees"] }) {
  const [links, setLinks] = useState<DirEventLinks>();
  const [adding, setAdding] = useState<Kind>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let alive = true;
    setError("");
    api.dir.event(event).then(r => alive && setLinks(r), e => alive && setError(errorMessage(e)));
    return () => { alive = false; };
  }, [retry]); // event の識別子は親の key に含まれる

  const edit = (kind: Kind | undefined) => {
    setAdding(kind);
    setError("");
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

  // 予定の参加者のメールアドレスから、人・会社をおすすめに出す（全件は読まない）
  const guests = [...new Set(attendees.filter(a => !a.self && a.email).map(a => a.email!.trim().toLowerCase()))].filter(e => EMAIL_RE.test(e)).slice(0, 20);
  const person = adding === "person";
  const linked = (person ? links.people : links.companies).map(x => x.id);
  const suggest = () => !guests.length ? Promise.resolve([]) : person
    ? api.dir.suggestPeople(guests).then(r => r.suggestions.map(x => personItem(x.person, x.reason)))
    : api.dir.suggestCompanies({ emails: guests }).then(r => r.suggestions.map(x => companyItem(x.company, x.reason)));
  // 紐づけた会社と同じ会社名は、人のチップに繰り返さない
  const linkedCompanies = new Set(links.companies.map(c => c.name));
  const row = (kind: Kind, title: string) => {
    const entries = kind === "person" ? links.people : links.companies;
    const open = adding === kind;
    return (
      <div className="event-link-row">
        <span className="cal-field-name">{title}</span>
        <span className="people-chips">
          {entries.map(x => {
            const company = "companyName" in x && x.companyName && !linkedCompanies.has(x.companyName) ? x.companyName : "";
            return (
              <span className="person link-chip" key={x.id} title={company ? `${x.name}（${company}）` : x.name}>
                <a className="person-name" href={href({ name: "directory", kind, id: x.id })}>{x.name}</a>
                {company && <span className="person-email">{company}</span>}
                <button type="button" disabled={busy} className="link-x" aria-label={x.name + " をこの予定から外す"} onClick={() => void change(kind, x.id, true)}>×</button>
              </span>
            );
          })}
          <button type="button" className={"link-add" + (open ? " on" : "")} disabled={busy} aria-expanded={open}
            aria-label={open ? title + "の検索を閉じる" : title + "を追加"}
            onClick={() => edit(open ? undefined : kind)}>{open ? "閉じる" : entries.length ? "＋ 追加" : "＋ " + title + "を追加"}</button>
        </span>
      </div>
    );
  };
  return (
    <div className="event-links" aria-busy={busy}>
      {row("person", "人物")}
      {row("company", "会社")}
      {adding && (
        <div className="event-picker">
          <DirPicker key={adding} kind={adding} label={person ? "人物を検索" : "会社を検索"} value={null} autoFocus exclude={linked} suggest={suggest}
            placeholder={person ? "名前・会社・メールアドレスで検索" : "会社名・ドメインで検索"}
            onChange={x => x && void change(adding, x.id, false)} onClose={() => edit(undefined)} />
          <a className="small" href={href({ name: "directory" })}>会社・人の一覧で新しく登録</a>
        </div>
      )}
      {busy && <div role="status" className="small muted">保存しています…</div>}
      {error && <div role="alert" className="small error-text">{error}</div>}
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
