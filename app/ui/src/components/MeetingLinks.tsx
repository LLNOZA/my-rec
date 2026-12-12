// 17.69 会議の詳細に出す、相手の会社と人（マスタとのひもづけ）。
// 読めないとき（ログインしていない・まだ同期していない会議）は何も出さない。
import { useEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import { href } from "../router";
import type { DirEventLinks, DirMeetingLinks, DirOverview } from "../types";
import { DirectoryProfile } from "./DirectoryProfile";
import { toast } from "./Toast";

export function MeetingLinks({ meetingId, refreshKey }: { meetingId: string; refreshKey: string }) {
  const [links, setLinks] = useState<DirMeetingLinks | null>(null);
  const [tick, setTick] = useState(0);
  const [adding, setAdding] = useState(false);
  const [ov, setOv] = useState<DirOverview | null>(null);
  const [pick, setPick] = useState("");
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
  useEffect(() => {
    if (adding && !ov) api.dir.overview().then(setOv, () => {});
  }, [adding, ov]);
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
  const add = async () => {
    const [kind, id] = pick.split(":");
    if (!id) return;
    await act(api.dir.link(meetingId, kind === "c" ? { companyIds: [id] } : { personIds: [id] }));
    setPick("");
    setAdding(false);
  };
  const has = new Set([...links.companies.map((c) => `c:${c.id}`), ...links.people.map((p) => `p:${p.id}`)]);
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
          <select className="select" value={pick} onChange={(e) => setPick(e.target.value)} aria-label="付ける会社・人" autoFocus>
            <option value="">{ov ? "会社か人を選ぶ…" : "読み込んでいます…"}</option>
            <optgroup label="会社">
              {(ov?.companies ?? []).filter((c) => !has.has(`c:${c.id}`)).map((c) => (
                <option key={c.id} value={`c:${c.id}`}>
                  {c.name}
                </option>
              ))}
            </optgroup>
            <optgroup label="人">
              {(ov?.people ?? []).filter((p) => !has.has(`p:${p.id}`)).map((p) => (
                <option key={p.id} value={`p:${p.id}`}>
                  {p.name}
                  {p.companyName ? `（${p.companyName}）` : ""}
                </option>
              ))}
            </optgroup>
          </select>
          <span style={{ flex: 1 }} />
          <a className="small" href={href({ name: "directory" })}>
            新しく作る
          </a>
          <button type="button" className="btn btn-sm" onClick={() => setAdding(false)}>
            やめる
          </button>
          <button type="button" className="btn btn-sm btn-primary" disabled={!pick} onClick={() => void add()}>
            付ける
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
