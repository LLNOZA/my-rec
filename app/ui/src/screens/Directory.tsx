// 17.69 会社・人のマスタ。中身を整えるのは主に AI（MCP）で、ここは見る・手で直す・AI の変更を確かめて元に戻す所。
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, errorMessage } from "../api";
import { href, navigate, openMeeting, type DirRoute } from "../router";
import type { DirCompany, DirLogEntry, DirMeetingHead, DirMeetingLinks, DirOverview } from "../types";
import { toast } from "../components/Toast";
import { DirectoryProfile, profileDiff } from "../components/DirectoryProfile";
import { askConfirm } from "../components/askConfirm";

const ymd = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("ja-JP", { year: "numeric", month: "numeric", day: "numeric" }) : "");
const AI_PROMPT = "myrec の、まだ整理していない会議を見て、会社と人にひもづけて。会社名・人名の表記ゆれや二重もそろえて。迷うものは変えずに、あとで教えて。";

/** サーバーのマスタを読む。reload で読み直す */
function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    load().then(
      (d) => alive && (setData(d), setError(null)),
      (e) => alive && setError(errorMessage(e)),
    );
    return () => {
      alive = false;
    };
  }, [...deps, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  return { data, error, reload: useCallback(() => setTick((t) => t + 1), []) };
}

/** 失敗をトーストにして、うまくいったら続きをする */
async function run<T>(p: Promise<T>, okMsg: string | null, then?: (r: T) => void, errorHint = "") {
  try {
    const r = await p;
    if (okMsg) toast(okMsg);
    then?.(r);
  } catch (e) {
    toast(errorMessage(e) + errorHint);
  }
}

export function DirectoryScreen({ route }: { route: DirRoute }) {
  if (route.kind === "company" && route.id) return <CompanyPage key={route.id} id={route.id} />;
  if (route.kind === "person" && route.id) return <PersonPage key={route.id} id={route.id} />;
  return <ListPage tab={route.tab ?? "companies"} />;
}

function LoadError({ message }: { message: string }) {
  return (
    <div className="card first-check" role="alert">
      <span>
        <b>会社・人を読めませんでした。</b>
        <span className="muted small">{message}</span>
      </span>
      <a className="btn btn-md" href="#/settings">
        設定へ
      </a>
    </div>
  );
}

function ListPage({ tab }: { tab: NonNullable<DirRoute["tab"]> }) {
  const { data: ov, error, reload } = useLoad<DirOverview>(() => api.dir.overview(), []);
  // これまでの会議が多いと、サーバーは何回かに分けて読み込む。終わるまで読み直す
  const pending = ov?.pending ?? 0;
  useEffect(() => {
    if (pending > 0) reload();
  }, [ov]); // eslint-disable-line react-hooks/exhaustive-deps
  const [q, setQ] = useState("");
  const [noCompany, setNoCompany] = useState(false);
  const [adding, setAdding] = useState<"company" | "person" | null>(null);
  const k = q.trim().toLowerCase();
  const companies = useMemo(() => (ov?.companies ?? []).filter((c) => !k || c.name.toLowerCase().includes(k) || c.domains.some((d) => d.includes(k))), [ov, k]);
  const people = useMemo(
    () => (ov?.people ?? []).filter((p) => (!noCompany || !p.companyId) && (!k || p.name.toLowerCase().includes(k) || p.emails.some((e) => e.includes(k)) || (p.companyName ?? "").toLowerCase().includes(k))),
    [ov, k, noCompany],
  );
  const tabs: { id: NonNullable<DirRoute["tab"]>; label: string }[] = [
    { id: "companies", label: `会社${ov ? ` ${ov.companies.length}` : ""}` },
    { id: "people", label: `人${ov ? ` ${ov.people.length}` : ""}` },
    { id: "unlinked", label: `未整理の会議${ov ? ` ${ov.unlinked}` : ""}` },
    { id: "log", label: "変更の記録" },
  ];
  return (
    <div className="page dir">
      <div className="home-head">
        <h1 className="h1">会社・人</h1>
        <span className="muted">会議の相手を、会社と人でたどれます</span>
      </div>
      {error && <LoadError message={error} />}
      {pending > 0 && <p className="muted small" role="status">これまでの会議を読み込んでいます…（あと約 {pending} 件）</p>}
      <div className="dir-bar">
        <div className="seg" role="tablist" aria-label="表示">
          {tabs.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => navigate({ name: "directory", tab: t.id })}>
              {t.label}
            </button>
          ))}
        </div>
        {(tab === "companies" || tab === "people") && (
          <>
            <input className="input dir-search" type="search" placeholder={tab === "companies" ? "会社名・ドメインで探す" : "名前・メールアドレス・会社名で探す"} value={q} onChange={(e) => setQ(e.target.value)} aria-label="探す" />
            {tab === "people" && (
              <label className="dir-check">
                <input type="checkbox" checked={noCompany} onChange={(e) => setNoCompany(e.target.checked)} /> 会社なしだけ
              </label>
            )}
            <button type="button" className="btn btn-sm" onClick={() => setAdding(tab === "companies" ? "company" : "person")}>
              ＋ {tab === "companies" ? "会社" : "人"}を足す
            </button>
          </>
        )}
      </div>
      {adding && (
        <AddForm
          kind={adding}
          companies={ov?.companies ?? []}
          onClose={() => setAdding(null)}
          onDone={(kind, id) => {
            setAdding(null);
            navigate({ name: "directory", kind, id });
          }}
        />
      )}
      {tab === "companies" && ov && (
        <section className="card dir-list" aria-label="会社の一覧">
          {companies.length === 0 ? (
            <p className="empty">
              {ov.companies.length === 0
                ? "まだ会社がありません。「未整理の会議」から AI に頼むか、「＋ 会社を足す」で作れます。"
                : "当てはまる会社がありません。"}
            </p>
          ) : (
            companies.map((c) => (
              <a key={c.id} className="dir-row" href={href({ name: "directory", kind: "company", id: c.id })}>
                <span className="dir-name">
                  <b>{c.name}</b>
                  {c.kind === "internal" && <span className="badge">社内</span>}
                </span>
                <span className="dir-sub muted small">{c.domains.join("　")}</span>
                <span className="dir-num small">人 {c.people}</span>
                <span className="dir-num small">会議 {c.meetings}</span>
                <span className="dir-date muted small">{ymd(c.lastMeetingAt)}</span>
              </a>
            ))
          )}
        </section>
      )}
      {tab === "people" && ov && (
        <section className="card dir-list" aria-label="人の一覧">
          {people.length === 0 ? (
            <p className="empty">{ov.people.length === 0 ? "まだ人がいません。会議の参加者（メールアドレスが分かる人）は、同期すると自動で入ります。" : "当てはまる人がいません。"}</p>
          ) : (
            people.map((p) => (
              <a key={p.id} className="dir-row" href={href({ name: "directory", kind: "person", id: p.id })}>
                <span className="dir-name">
                  <b>{p.name}</b>
                  {p.self && <span className="badge">自分</span>}
                </span>
                <span className="dir-sub small">{p.companyName ?? <span className="muted">会社なし</span>}</span>
                <span className="dir-sub muted small">{p.emails[0] ?? ""}</span>
                <span className="dir-num small">会議 {p.meetings}</span>
                <span className="dir-date muted small">{ymd(p.lastMeetingAt)}</span>
              </a>
            ))
          )}
        </section>
      )}
      {tab === "unlinked" && <UnlinkedList onChanged={reload} />}
      {tab === "log" && <LogList onChanged={reload} />}
    </div>
  );
}

function AddForm({ kind, companies, onClose, onDone }: { kind: "company" | "person"; companies: DirCompany[]; onClose: () => void; onDone: (kind: "company" | "person", id: string) => void }) {
  const [name, setName] = useState("");
  const [extra, setExtra] = useState("");
  const [companyId, setCompanyId] = useState("");
  const [busy, setBusy] = useState(false);
  const [profile, setProfile] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const list = extra.split(/[\s,、]+/).map((x) => x.trim()).filter(Boolean);
  const save = async () => {
    setBusy(true);
    try {
      if (kind === "company") onDone("company", (await api.dir.createCompany({ name, domains: list, note, profile: profileDiff({}, profile) })).company.id);
      else onDone("person", (await api.dir.createPerson({ name, emails: list, companyId: companyId || null, note, profile: profileDiff({}, profile) })).person.id);
    } catch (e) {
      toast(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="card dir-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="field">
        {kind === "company" ? "会社の名前" : "名前"}
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder={kind === "company" ? "株式会社ABC商事" : "山田 太郎"} />
      </label>
      <label className="field">
        {kind === "company" ? "メールのドメイン（任意）" : "メールアドレス（任意）"}
        <input className="input" value={extra} onChange={(e) => setExtra(e.target.value)} placeholder={kind === "company" ? "abc.co.jp" : "yamada@abc.co.jp"} />
        {kind === "company" && <span className="muted small dir-hint">このドメインのメールアドレスの人は、自動でこの会社に入ります。</span>}
      </label>
      {kind === "person" && (
        <label className="field">
          会社（任意）
          <CompanySelect companies={companies} value={companyId} onChange={setCompanyId} />
        </label>
      )}
      <DirectoryProfile kind={kind} draft={profile} onChange={setProfile} />
      <label className="field">メモ<textarea className="textarea" value={note} onChange={(e) => setNote(e.target.value)} rows={2} /></label>
      <div className="dir-form-actions">
        <button type="button" className="btn btn-sm" onClick={onClose}>
          やめる
        </button>
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !name.trim()}>
          {busy ? "作っています…" : "作る"}
        </button>
      </div>
    </form>
  );
}

function CompanySelect({ companies, value, onChange, except }: { companies: DirCompany[]; value: string; onChange: (id: string) => void; except?: string }) {
  const sorted = useMemo(() => companies.filter((c) => c.id !== except).sort((a, b) => a.name.localeCompare(b.name, "ja")), [companies, except]);
  return (
    <select className="select" value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">（なし）</option>
      {sorted.map((c) => (
        <option key={c.id} value={c.id}>
          {c.name}
        </option>
      ))}
    </select>
  );
}

function UnlinkedList({ onChanged }: { onChanged: () => void }) {
  const { data, error, reload } = useLoad(() => api.dir.unlinked(), []);
  if (error) return null;
  if (!data) return null;
  return (
    <>
      <div className="card dir-ai" role="note">
        <span>
          <b>整理は AI に頼めます。</b>
          <span className="muted small">
            設定の「AI 連携（MCP）」でつないだ AI に、下の文を送ってください。会社と人を作り、会議に付け、名前をそろえます。変えたことは「変更の記録」に残り、元に戻せます。
          </span>
          <code className="dir-prompt">{AI_PROMPT}</code>
        </span>
        <button type="button" className="btn btn-sm" onClick={() => void navigator.clipboard.writeText(AI_PROMPT).then(() => toast("コピーしました"), () => toast("コピーできませんでした"))}>
          文をコピー
        </button>
      </div>
      <section className="card dir-list" aria-label="まだ整理していない会議">
        {data.meetings.length === 0 ? (
          <p className="empty">整理していない会議はありません。</p>
        ) : (
          data.meetings.map((m) => (
            <div key={m.id} className="dir-row dir-row-un">
              <button type="button" className="dir-name dir-open" onClick={() => openMeeting(m.id, data.meetings.map((x) => x.id))}>
                <b>{m.title || "（題名なし）"}</b>
              </button>
              <span className="dir-sub muted small">{whyUnlinked(m)}</span>
              <span className="dir-date muted small">{ymd(m.startedAt)}</span>
              <button type="button" className="btn btn-sm" title="これ以上つなぐものがない会議（社内の会議・ひとりの録音など）は、ここから外せます" onClick={() => void run(api.dir.setReviewed(m.id, true), "整理済みにしました", () => (reload(), onChanged()))}>
                整理済みにする
              </button>
            </div>
          ))
        )}
        {data.total > data.meetings.length && <p className="muted small dir-more">ほか {data.total - data.meetings.length} 件</p>}
      </section>
    </>
  );
}
function whyUnlinked(m: DirMeetingLinks): string {
  const parts: string[] = [];
  if (m.unresolved.length) parts.push(`まだつないでいない名前：${m.unresolved.map((u) => u.name).join("、")}`);
  if (m.noCompany.length) parts.push(`会社が決まっていない人：${m.noCompany.map((p) => p.name).join("、")}`);
  if (!parts.length) parts.push("会社も人も付いていません");
  return parts.join("　／　");
}

function LogList({ onChanged }: { onChanged: () => void }) {
  const { data, error, reload } = useLoad(() => api.dir.log(), []);
  if (error || !data) return null;
  const undo = async (l: DirLogEntry) => {
    if (!(await askConfirm(`この変更を元に戻しますか？\n\n${l.summary}`, { ok: "元に戻す" }))) return;
    await run(api.dir.undo(l.id), "元に戻しました", () => (reload(), onChanged()));
  };
  return (
    <section className="card dir-list" aria-label="変更の記録">
      {data.log.length === 0 ? (
        <p className="empty">まだ記録がありません。会社・人を作る・直す・まとめる・会議に付けると、ここに残ります。</p>
      ) : (
        data.log.map((l) => (
          <div key={l.id} className={`dir-row dir-row-log${l.undoneAt ? " undone" : ""}`}>
            <span className="dir-date muted small">{new Date(l.at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
            <span className={`badge${l.actor === "ai" ? " badge-ai" : ""}`}>{l.by}</span>
            <span className="dir-sum">{l.summary}</span>
            {l.undoneAt ? (
              <span className="muted small">元に戻した</span>
            ) : l.canUndo ? (
              <button type="button" className="btn btn-sm" onClick={() => void undo(l)}>
                元に戻す
              </button>
            ) : (
              <span />
            )}
          </div>
        ))
      )}
    </section>
  );
}

function Back({ tab }: { tab: "companies" | "people" }) {
  return (
    <a className="back dir-back" href={href({ name: "directory", tab })}>
      ← {tab === "companies" ? "会社" : "人"}の一覧
    </a>
  );
}

function MeetingRows({ meetings }: { meetings: DirMeetingHead[] }) {
  if (meetings.length === 0) return <p className="empty">まだ会議がありません。</p>;
  const ids = meetings.map((m) => m.id);
  return (
    <>
      {meetings.map((m) => (
        <button key={m.id} type="button" className="dir-row dir-row-meeting" onClick={() => openMeeting(m.id, ids)}>
          <span className="dir-date muted small">{ymd(m.startedAt)}</span>
          <span className="dir-name">{m.title || "（題名なし）"}</span>
        </button>
      ))}
    </>
  );
}

/** 「AI が変えない」印。手で直すと付く。外すと、AI がまた直せる */
function LockNote({ locked, what, onUnlock }: { locked: boolean; what: string; onUnlock: () => void }) {
  if (!locked) return null;
  return (
    <span className="muted small dir-lock">
      自分で決めた{what}（AI は変えません）
      <button type="button" className="btn-link" onClick={onUnlock}>
        AI に任せる
      </button>
    </span>
  );
}

function CompanyPage({ id }: { id: string }) {
  const { data, error, reload } = useLoad(() => api.dir.company(id), [id]);
  const ov = useLoad(() => api.dir.overview(), [id]);
  const [name, setName] = useState("");
  const [domains, setDomains] = useState("");
  const [note, setNote] = useState("");
  const [profile, setProfile] = useState<Record<string, string>>({});
  const [mergeFrom, setMergeFrom] = useState("");
  const [addPerson, setAddPerson] = useState("");
  const c = data?.company;
  useEffect(() => {
    if (!c) return;
    setName(c.name);
    setDomains(c.domains.join(", "));
    setNote(c.note);
    setProfile(c.profile ?? {});
  }, [c?.updatedAt, c?.domains.join(",")]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <div className="page dir"><Back tab="companies" /><LoadError message={error} /></div>;
  if (!c || !data) return <div className="page dir" />;
  const domainList = domains.split(/[\s,、]+/).map((x) => x.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
  const profileChanges = profileDiff(c.profile, profile);
  const patch = {
    ...(name.trim() !== c.name ? { name: name.trim() } : {}),
    ...(note.trim() !== c.note ? { note: note.trim() } : {}),
    ...(domainList.join(",") !== c.domains.join(",") ? { domains: domainList } : {}),
    ...(Object.keys(profileChanges).length ? { profile: profileChanges, profile_before: Object.fromEntries(Object.keys(profileChanges).map((key) => [key, c.profile?.[key] ?? ""])) } : {}),
  };
  const dirty = Object.keys(patch).length > 0;
  const save = () => run(api.dir.updateCompany(id, patch), "保存しました", () => (reload(), ov.reload()), " 入力は保持しています。競合の場合は、入力内容を控えてページを再読み込みし、最新の値を確認してから編集し直してください。");
  const others = (ov.data?.companies ?? []).filter((x) => x.id !== id);
  const outsiders = (ov.data?.people ?? []).filter((p) => p.companyId !== id).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const merge = async () => {
    const from = others.find((x) => x.id === mergeFrom);
    if (!from) return;
    if (!(await askConfirm(`「${from.name}」を「${c.name}」にまとめますか？\n\n「${from.name}」の人・ドメイン・会議は「${c.name}」に移り、「${from.name}」はなくなります。「変更の記録」から元に戻せます。`, { ok: "まとめる" }))) return;
    await run(api.dir.mergeCompanies(id, [from.id]), "まとめました", () => (setMergeFrom(""), reload(), ov.reload()));
  };
  const remove = async () => {
    if (!(await askConfirm(`「${c.name}」を消しますか？\n\n所属している ${c.people} 人は、会社なしになります。「変更の記録」から元に戻せます。`, { ok: "消す", danger: true }))) return;
    await run(api.dir.deleteCompany(id), "消しました", () => navigate({ name: "directory", tab: "companies" }));
  };
  return (
    <div className="page dir">
      <Back tab="companies" />
      <section className="card dir-detail">
        <label className="field">
          会社の名前
          <input className="input dir-title" value={name} onChange={(e) => setName(e.target.value)} />
          <LockNote locked={c.nameLocked} what="名前" onUnlock={() => void run(api.dir.updateCompany(id, { nameLocked: false }), null, reload)} />
        </label>
        <div className="dir-fields">
          <label className="field">
            メールのドメイン
            <input className="input" value={domains} onChange={(e) => setDomains(e.target.value)} placeholder="abc.co.jp, abc.com" />
            <span className="muted small dir-hint">このドメインのメールアドレスの人は、自動でこの会社に入ります。</span>
          </label>
          <div className="field">
            種類
            <div className="seg" role="radiogroup" aria-label="種類">
              {(["external", "internal"] as const).map((k) => (
                <button key={k} type="button" role="radio" aria-checked={c.kind === k} aria-selected={c.kind === k} onClick={() => c.kind !== k && void run(api.dir.updateCompany(id, { kind: k }), null, () => (reload(), ov.reload()))}>
                  {k === "external" ? "社外" : "社内（自分の会社）"}
                </button>
              ))}
            </div>
            <span className="muted small dir-hint">社内にすると、会議の「相手の会社」には出しません。</span>
          </div>
        </div>
        <DirectoryProfile kind="company" data={c} draft={profile} onChange={setProfile} />
        <label className="field">
          メモ
          <textarea className="textarea" value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
        </label>
        <div className="dir-form-actions">
          <span className="muted small">
            人 {c.people}・会議 {c.meetings}
            {c.lastMeetingAt ? `・最後の会議 ${ymd(c.lastMeetingAt)}` : ""}
          </span>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn-sm btn-primary" disabled={!dirty || !name.trim()} onClick={() => void save()}>
            保存
          </button>
        </div>
      </section>

      <section aria-label="人">
        <h2 className="dir-h2">人（{data.people.length}）</h2>
        <div className="card dir-list">
          {data.people.length === 0 && <p className="empty">まだ人がいません。</p>}
          {data.people.map((p) => (
            <div key={p.id} className="dir-row dir-row-person">
              <a className="dir-name" href={href({ name: "directory", kind: "person", id: p.id })}>
                <b>{p.name}</b>
              </a>
              <span className="dir-sub muted small">{[p.title, p.emails[0]].filter(Boolean).join("　")}</span>
              <span className="dir-num small">会議 {p.meetings}</span>
              <button type="button" className="btn btn-sm" aria-label={`${p.name} をこの会社から外す`} onClick={() => void run(api.dir.updatePerson(p.id, { companyId: null }), `${p.name} を外しました`, () => (reload(), ov.reload()))}>
                外す
              </button>
            </div>
          ))}
          <div className="dir-row dir-row-add">
            <select className="select" value={addPerson} onChange={(e) => setAddPerson(e.target.value)} aria-label="この会社に入れる人">
              <option value="">人を選んで、この会社に入れる…</option>
              {outsiders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.emails[0] ? `（${p.emails[0]}）` : ""}
                  {p.companyName ? ` ← ${p.companyName}` : ""}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn-sm" disabled={!addPerson} onClick={() => void run(api.dir.updatePerson(addPerson, { companyId: id }), "入れました", () => (setAddPerson(""), reload(), ov.reload()))}>
              入れる
            </button>
          </div>
        </div>
      </section>

      <section aria-label="会議">
        <h2 className="dir-h2">会議（{data.meetings.length}）</h2>
        <div className="card dir-list">
          <MeetingRows meetings={data.meetings} />
        </div>
      </section>

      <section className="card dir-danger" aria-label="まとめる・消す">
        <div className="dir-row dir-row-add">
          <select className="select" value={mergeFrom} onChange={(e) => setMergeFrom(e.target.value)} aria-label="この会社にまとめる会社">
            <option value="">同じ会社が二重にあるとき：ここにまとめる会社を選ぶ…</option>
            {others.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}（人 {x.people}・会議 {x.meetings}）
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-sm" disabled={!mergeFrom} onClick={() => void merge()}>
            まとめる
          </button>
        </div>
        <button type="button" className="btn btn-sm btn-danger" onClick={() => void remove()}>
          この会社を消す
        </button>
      </section>
    </div>
  );
}

function PersonPage({ id }: { id: string }) {
  const { data, error, reload } = useLoad(() => api.dir.person(id), [id]);
  const ov = useLoad(() => api.dir.overview(), [id]);
  const [name, setName] = useState("");
  const [emails, setEmails] = useState("");
  const [title, setTitle] = useState("");
  const [note, setNote] = useState("");
  const [profile, setProfile] = useState<Record<string, string>>({});
  const [companyId, setCompanyId] = useState("");
  const [mergeFrom, setMergeFrom] = useState("");
  const p = data?.person;
  useEffect(() => {
    if (!p) return;
    setName(p.name);
    setEmails(p.emails.join(", "));
    setTitle(p.title);
    setNote(p.note);
    setProfile(p.profile ?? {});
    setCompanyId(p.companyId ?? "");
  }, [p?.updatedAt, p?.emails.join(","), p?.companyId]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <div className="page dir"><Back tab="people" /><LoadError message={error} /></div>;
  if (!p || !data) return <div className="page dir" />;
  const emailList = emails.split(/[\s,、]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  const profileChanges = profileDiff(p.profile, profile);
  const patch = {
    ...(name.trim() !== p.name ? { name: name.trim() } : {}),
    ...(title.trim() !== p.title ? { title: title.trim() } : {}),
    ...(note.trim() !== p.note ? { note: note.trim() } : {}),
    ...(emailList.slice().sort().join(",") !== p.emails.slice().sort().join(",") ? { emails: emailList } : {}),
    ...(companyId !== (p.companyId ?? "") ? { companyId: companyId || null } : {}),
    ...(Object.keys(profileChanges).length ? { profile: profileChanges, profile_before: Object.fromEntries(Object.keys(profileChanges).map((key) => [key, p.profile?.[key] ?? ""])) } : {}),
  };
  const dirty = Object.keys(patch).length > 0;
  const save = () => run(api.dir.updatePerson(id, patch), "保存しました", () => (reload(), ov.reload()), " 入力は保持しています。競合の場合は、入力内容を控えてページを再読み込みし、最新の値を確認してから編集し直してください。");
  const others = (ov.data?.people ?? []).filter((x) => x.id !== id).sort((a, b) => a.name.localeCompare(b.name, "ja"));
  const merge = async () => {
    const from = others.find((x) => x.id === mergeFrom);
    if (!from) return;
    if (!(await askConfirm(`「${from.name}」を「${p.name}」にまとめますか？\n\n「${from.name}」のメールアドレスと会議は「${p.name}」に移り、「${from.name}」はなくなります。「変更の記録」から元に戻せます。`, { ok: "まとめる" }))) return;
    await run(api.dir.mergePeople(id, [from.id]), "まとめました", () => (setMergeFrom(""), reload(), ov.reload()));
  };
  const remove = async () => {
    if (!(await askConfirm(`「${p.name}」を消しますか？\n\n会議とのひもづけも外れます。「変更の記録」から元に戻せます。`, { ok: "消す", danger: true }))) return;
    await run(api.dir.deletePerson(id), "消しました", () => navigate({ name: "directory", tab: "people" }));
  };
  return (
    <div className="page dir">
      <Back tab="people" />
      <section className="card dir-detail">
        <label className="field">
          名前
          <input className="input dir-title" value={name} onChange={(e) => setName(e.target.value)} />
          <LockNote locked={p.nameLocked} what="名前" onUnlock={() => void run(api.dir.updatePerson(id, { nameLocked: false }), null, reload)} />
        </label>
        <div className="dir-fields">
          <label className="field">
            会社
            <CompanySelect companies={ov.data?.companies ?? []} value={companyId} onChange={setCompanyId} />
            <LockNote locked={p.companyLocked} what="会社" onUnlock={() => void run(api.dir.updatePerson(id, { companyLocked: false }), null, reload)} />
            {p.companyId && (
              <a className="small" href={href({ name: "directory", kind: "company", id: p.companyId })}>
                {p.companyName} のページへ
              </a>
            )}
          </label>
          <label className="field">
            肩書き
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
        </div>
        <label className="field">
          メールアドレス
          <input className="input" value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="yamada@abc.co.jp, taro@example.com" />
          <span className="muted small dir-hint">このメールアドレスが会議の参加者に出てくると、自動でこの人につながります。</span>
        </label>
        <DirectoryProfile kind="person" data={p} draft={profile} onChange={setProfile} />
        <label className="field">
          メモ
          <textarea className="textarea" value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
        </label>
        <div className="dir-form-actions">
          <span className="muted small">
            会議 {p.meetings}
            {p.lastMeetingAt ? `・最後の会議 ${ymd(p.lastMeetingAt)}` : ""}
            {p.self ? "・ログインしている自分" : ""}
          </span>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn-sm btn-primary" disabled={!dirty || !name.trim()} onClick={() => void save()}>
            保存
          </button>
        </div>
      </section>

      <section aria-label="会議">
        <h2 className="dir-h2">会議（{data.meetings.length}）</h2>
        <div className="card dir-list">
          <MeetingRows meetings={data.meetings} />
        </div>
      </section>

      <section className="card dir-danger" aria-label="まとめる・消す">
        <div className="dir-row dir-row-add">
          <select className="select" value={mergeFrom} onChange={(e) => setMergeFrom(e.target.value)} aria-label="この人にまとめる人">
            <option value="">同じ人が二重にいるとき：ここにまとめる人を選ぶ…</option>
            {others.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
                {x.emails[0] ? `（${x.emails[0]}）` : ""}
                {x.companyName ? `・${x.companyName}` : ""}
              </option>
            ))}
          </select>
          <button type="button" className="btn btn-sm" disabled={!mergeFrom} onClick={() => void merge()}>
            まとめる
          </button>
        </div>
        <button type="button" className="btn btn-sm btn-danger" onClick={() => void remove()}>
          この人を消す
        </button>
      </section>
    </div>
  );
}
