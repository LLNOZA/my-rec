// 17.69 会議の詳細に出す、相手の会社と人（マスタとのひもづけ）。
// 読めないとき（ログインしていない・まだ同期していない会議）は何も出さない。
import { useEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import { href } from "../router";
import type { DirEventLinks, DirMeetingLinks } from "../types";
import { DirectoryProfile } from "./DirectoryProfile";
import { toast } from "./Toast";
import { DirPicker, companyItem, personItem, type PickItem } from "./DirPicker";

export function MeetingLinks({ meetingId, refreshKey }: { meetingId: string; refreshKey: string }) {
  const [links, setLinks] = useState<DirMeetingLinks | null>(null);
  const [tick, setTick] = useState(0);
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    let alive = true;
    api.dir.meeting(meetingId).then(
      (l) => alive && setLinks(l),
      () => alive && setLinks(null),
    );
    return () => {
      alive = false;
    };
  }, [meetingId, refreshKey, tick]);
  // 同期が終わると、参加者が人につながる
  useEffect(() => on("meeting_changed", (e) => e.meetingId === meetingId && setTick((t) => t + 1)), [meetingId]);
  if (!links) return null;
  if (!adding && links.companies.length === 0 && links.people.length === 0 && links.unresolved.length === 0) {
    return (
      <div className="people-empty">
        <button type="button" className="btn btn-sm" onClick={() => setAdding(true)}>
          ＋ 会社・人を付ける
        </button>
      </div>
    );
  }
  const act = async (p: Promise<DirMeetingLinks>) => {
    try {
      setLinks(await p);
    } catch (e) {
      toast(errorMessage(e));
    }
  };
  const add = (kind: "company" | "person", id: string) => act(api.dir.link(meetingId, kind === "company" ? { companyIds: [id] } : { personIds: [id] }));
  // おすすめ：人は「未整理」の名前と同じ名前の人、会社は付いている人のメールのドメインに合う会社（全件は読まない）
  const suggestPeople = async (): Promise<PickItem[]> => {
    const out: PickItem[] = [];
    for (const u of links.unresolved.slice(0, 5)) {
      const r = await api.dir.searchPeople(u.name, 3).catch(() => ({ people: [] }));
      for (const p of r.people) if (!out.some((x) => x.id === p.id)) out.push(personItem(p, `未整理の「${u.name}」`));
    }
    return out.slice(0, 5);
  };
  const suggestCompanies = async (): Promise<PickItem[]> => {
    const emails = [...new Set(links.people.flatMap((p) => p.emails))].slice(0, 20);
    if (!emails.length) return [];
    return (await api.dir.suggestCompanies({ emails })).suggestions.map((x) => companyItem(x.company, x.reason));
  };
  return (
    <section className="card people-card" aria-label="会社・人">
      <div className="people-line">
        <span className="people-label">会社</span>
        <span className="people-chips">
          {links.companies.length === 0 && <span className="muted small link-none">まだ付いていません</span>}
          {links.companies.map((c) => (
            <span className="person link-chip" key={c.id}>
              <a className="person-name" href={href({ name: "directory", kind: "company", id: c.id })}>
                {c.name}
              </a>
              <button type="button" className="link-x" aria-label={`${c.name} をこの会議から外す`} title="この会議から外す" onClick={() => void act(api.dir.unlink(meetingId, { companyIds: [c.id] }))}>
                ×
              </button>
            </span>
          ))}
        </span>
        {!adding && (
          <button type="button" className="btn btn-sm people-edit-btn" onClick={() => setAdding(true)}>
            付ける
          </button>
        )}
      </div>
      <div className="people-line">
        <span className="people-label">人</span>
        <span className="people-chips">
          {links.people.length === 0 && <span className="muted small link-none">まだ付いていません</span>}
          {links.people.map((p) => (
            <span className="person link-chip" key={p.id} title={p.emails.join(" ") || undefined}>
              <a className="person-name" href={href({ name: "directory", kind: "person", id: p.id })}>
                {p.name}
              </a>
              {p.companyName && <span className="person-email">{p.companyName}</span>}
              <button type="button" className="link-x" aria-label={`${p.name} をこの会議から外す`} title="この会議から外す" onClick={() => void act(api.dir.unlink(meetingId, { personIds: [p.id] }))}>
                ×
              </button>
            </span>
          ))}
        </span>
      </div>
      <LinkedProfiles links={links} />
      {links.unresolved.length > 0 && (
        <div className="people-line">
          <span className="people-label">未整理</span>
          <span className="muted small link-none">
            {links.unresolved.map((u) => u.name).join("、")}（メールアドレスがないので、まだだれにもつないでいません。AI に頼むか、「付ける」でつなげます）
          </span>
        </div>
      )}
      {adding && (
        <div className="people-edit-actions">
          <div className="people-pick">
            <DirPicker kind="company" label="付ける会社" placeholder="会社を探して付ける…" value={null} exclude={links.companies.map((c) => c.id)} suggest={suggestCompanies} onChange={(x) => x && void add("company", x.id)} />
            <DirPicker kind="person" label="付ける人" placeholder="人を探して付ける…" value={null} exclude={links.people.map((p) => p.id)} suggest={suggestPeople} onChange={(x) => x && void add("person", x.id)} />
          </div>
          <span style={{ flex: 1 }} />
          <a className="small" href={href({ name: "directory" })}>
            新しく作る
          </a>
          <button type="button" className="btn btn-sm" onClick={() => setAdding(false)}>
            閉じる
          </button>
        </div>
      )}
    </section>
  );
}

export function LinkedProfiles({ links }: { links: DirEventLinks }) {
  if (!links.people.length && !links.companies.length) return null;
  return (
    <details className="dir-linked-profiles">
        <summary>相手のプロフィール・メモを見る</summary>
        {([...links.companies.map((data) => ({ kind: "company" as const, data })), ...links.people.map((data) => ({ kind: "person" as const, data }))]).map(({ kind, data }) => <section key={`${kind}:${data.id}`}>
          <h3><a href={href({ name: "directory", kind, id: data.id })}>{data.name} の詳細・編集</a></h3>
          <DirectoryProfile kind={kind} data={data} />
          {data.note && <p className="dir-profile-value">メモ：{data.note}</p>}
          {!Object.keys(data.profile ?? {}).length && !data.note && <p className="muted small">プロフィールはまだありません。</p>}
        </section>)}
      </details>
  );
}
