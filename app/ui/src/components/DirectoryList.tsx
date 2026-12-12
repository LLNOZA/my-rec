import { useMemo, useState, type ReactNode } from "react";
import { href, openMeeting } from "../router";
import type { DirCompany, DirPerson } from "../types";
import { profileGroups } from "./DirectoryProfile";

type Entry = DirPerson | DirCompany;
type Fact = { label: string; value: string; source?: string };

const labels = (kind: "person" | "company"): Record<string, string> =>
  Object.assign({}, ...profileGroups[kind].map(([, fields]) => fields));
const personLabels = labels("person");
const companyLabels = labels("company");

function fields(record: Entry) {
  const person = "emails" in record;
  const names = person ? personLabels : companyLabels;
  const profile = record.profile ?? {};
  const facts = (keys: string[]): Fact[] => keys.flatMap((key) => {
    const value = profile[key]?.trim();
    return value ? [{ label: names[key], value, source: record.profileMeta?.[key]?.meetingId ?? undefined }] : [];
  });
  const identity = person
    ? [record.companyName || "会社なし", [profile.department, record.title].filter(Boolean).join("・")]
    : [profile.legalName !== record.name && profile.legalName, ...record.domains];
  const overview = person
    ? facts(["hobbies", "personality", "interests", "communicationStyle", "preferences"])
    : facts(["industry", "business", "representative", "employees", "founded", "capital", "corporateNumber", "fiscalYearEnd"]);
  const contact = person
    ? [...record.emails.map((value) => ({ label: "メール", value })), ...facts(["phone", "mobile", "line", "facebook", "linkedin", "x", "website", "otherContacts"])]
    : facts(["address", "phone", "website", "postalCode", "facebook", "linkedin"]);
  return { identity: identity.filter((v): v is string => !!v), overview, contact };
}

// 一覧で取得済みの値だけで検索する。折りたたまれた項目も対象。
const normalize = (text: string) => text.normalize("NFKC").toLowerCase()
  .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
  .replace(/(\d)[‐‑−ー-](?=\d)/g, "$1");
function directoryMatch(record: Entry, words: string[]) {
  if (!words.length) return true;
  const values = "emails" in record ? [record.companyName, record.title, ...record.emails] : record.domains;
  const text = normalize([record.name, ...values, record.note, ...Object.values(record.profile ?? {})].join("\n"));
  return words.every((word) => text.includes(word));
}

function Facts({ items, open, limit }: { items: Fact[]; open: boolean; limit: number }) {
  if (!items.length) return <span className="dir-blank muted small">未登録</span>;
  return (
    <dl className="dir-facts">
      {(open ? items : items.slice(0, limit)).map(({ label, value, source }, i) => (
        <div key={i}><dt>{label}</dt><dd>{value}{open && source && <button type="button" className="btn-link dir-evidence" onClick={() => openMeeting(source)} aria-label={label + " の出典の会議を開く"}>出典</button>}</dd></div>
      ))}
    </dl>
  );
}

function EntryRow({ entry, searching, action }: { entry: Entry; searching: boolean; action?: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  const person = "emails" in entry;
  const { identity, overview, contact } = fields(entry);
  const badge = person ? (entry.self ? "自分" : null) : entry.kind === "internal" ? "社内" : null;
  const url = href({ name: "directory", kind: person ? "person" : "company", id: entry.id });
  const open = expanded || searching;
  const more = Math.max(0, overview.length - 3) + Math.max(0, contact.length - 4) + Math.max(0, identity.length - 2);
  return (
    <article className={`dir-entry${open ? " is-open" : ""}`} aria-label={entry.name}>
      <div className="dir-who">
        <a href={url}><strong>{entry.name}</strong></a>
        {badge && <span className="badge">{badge}</span>}
        {(open ? identity : identity.slice(0, 2)).map((text, i) => <span className="dir-affiliation" key={i}>{text}</span>)}
      </div>
      <Facts items={overview} open={open} limit={3} />
      <Facts items={contact} open={open} limit={4} />
      <div className="dir-history">
        <span>{!person && `人 ${entry.people}　`}会議 {entry.meetings}</span>
        {entry.lastMeetingAt && <time className="muted small" dateTime={entry.lastMeetingAt}>最終 {new Date(entry.lastMeetingAt).toLocaleDateString("ja-JP")}</time>}
        <div className="dir-actions">
          {!searching && <button type="button" className="btn-link" aria-expanded={expanded} aria-label={entry.name + (expanded ? " の詳細を閉じる" : " の詳細を表示")} onClick={() => setExpanded(!expanded)}>
            {expanded ? "閉じる" : more ? `ほか${more}項目` : "詳細"}<span aria-hidden="true" className="dir-chevron" />
          </button>}
          <a href={url} aria-label={entry.name + " を編集"}>編集</a>
        </div>
        {action}
      </div>
      {entry.note?.trim() && <div className="dir-entry-note"><span className="muted small">メモ</span><span>{entry.note}</span></div>}
      {open && <div className="dir-updated small muted">
        {entry.updatedAt && <span>最終更新 {new Date(entry.updatedAt).toLocaleDateString("ja-JP")}</span>}
        <a href={url}>プロフィールと会議の履歴を開く</a>
      </div>}
    </article>
  );
}

export function DirectoryList({ kind, entries, query = "", noCompany = false, matched, empty, action }: {
  kind: "person" | "company";
  entries: Entry[];
  query?: string;
  noCompany?: boolean;
  /** サーバーで絞り込み済みのとき、当てはまる件数（entries はその一部）。ここでは絞り込まない */
  matched?: number;
  empty: string;
  action?: (entry: Entry) => ReactNode;
}) {
  const person = kind === "person";
  const terms = normalize(query).trim();
  const results = useMemo(() => {
    const words = terms.split(/\s+/).filter(Boolean);
    if (matched !== undefined) return entries;
    return entries.filter((r) => !(noCompany && "emails" in r && r.companyId) && directoryMatch(r, words));
  }, [entries, terms, noCompany, matched]);
  const filtering = !!terms || noCompany;
  return (
    <section className="dir-directory" aria-label={person ? "人の一覧" : "会社の一覧"}>
      {filtering && <p className="muted small dir-count" role="status">{matched !== undefined ? `当てはまる ${matched}件` : `${entries.length}件中 ${results.length}件`}</p>}
      <div className="card dir-list">
        {!results.length ? <p className="empty">{!filtering ? empty : `当てはまる${person ? "人がいません" : "会社がありません"}。`}</p> : <>
          <div className="dir-columns" aria-hidden="true">
            <span>{person ? "名前・所属・役職" : "会社名・ドメイン"}</span>
            <span>{person ? "人となり" : "会社概要"}</span>
            <span>{person ? "連絡先・SNS" : "所在地・連絡先"}</span>
            <span>{person ? "会議" : "人・会議"}</span>
          </div>
          {results.map((entry) => <EntryRow key={entry.id} entry={entry} searching={!!terms} action={action?.(entry)} />)}
        </>}
      </div>
    </section>
  );
}
