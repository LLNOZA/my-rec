import { useState } from "react";
import { api, errorMessage } from "../api";
import type { MeetingExtra } from "../types";
import { toast } from "./Toast";
import { PersonSuggest } from "./PersonSuggest";

type Person = { name: string; email?: string | null };

/** 会議の主催者・参加者。予定表・CRM から来たものに加えて、自分で足したり直したりできる（17.2） */
export function Participants({ meetingId, extra, onSaved }: { meetingId: string; extra: MeetingExtra; onSaved: (list: Person[]) => void }) {
  const people: Person[] = extra.participants ?? [];
  const [editing, setEditing] = useState(false);
  const [rows, setRows] = useState<Person[]>([]);
  const [busy, setBusy] = useState(false);
  const start = () => {
    setRows(people.length ? people.map((p) => ({ ...p })) : [{ name: "", email: "" }]);
    setEditing(true);
  };
  const save = async () => {
    const list = rows.map((r) => ({ name: r.name.trim(), email: r.email?.trim() || null })).filter((r) => r.name || r.email).map((r) => ({ ...r, name: r.name || r.email! }));
    setBusy(true);
    try {
      await api.setMeetingExtra(meetingId, "participants", list.length ? list : null);
      onSaved(list);
      setEditing(false);
      toast("参加者を保存しました");
    } catch (e) {
      toast(`保存できませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <section className="card people-card" aria-label="参加者を編集">
        <div className="people-edit">
          {rows.map((r, i) => (
            <div className="people-edit-row" key={i}>
              <PersonSuggest ariaLabel={`${i + 1}人目の名前`} placeholder="名前（登録済みの人から選べます）" value={r.name} autoFocus={i === rows.length - 1 && !r.name}
                exclude={rows.filter((_, j) => j !== i).map((x) => x.name)}
                onChange={(name) => setRows((l) => l.map((x, j) => (j === i ? { ...x, name } : x)))}
                onPick={(p) => setRows((l) => l.map((x, j) => (j === i ? { name: p.name, email: p.emails[0] ?? x.email ?? "" } : x)))} />
              <input className="input" type="email" aria-label={`${i + 1}人目のメールアドレス`} placeholder="メールアドレス（任意）" value={r.email ?? ""} onChange={(e) => setRows((l) => l.map((x, j) => (j === i ? { ...x, email: e.target.value } : x)))} />
              <button type="button" className="btn btn-sm btn-icon" aria-label={`${r.name || `${i + 1}人目`}を外す`} onClick={() => setRows((l) => l.filter((_, j) => j !== i))}>
                ×
              </button>
            </div>
          ))}
        </div>
        <div className="people-edit-actions">
          <button type="button" className="btn btn-sm" onClick={() => setRows((l) => [...l, { name: "", email: "" }])}>
            ＋ 参加者を足す
          </button>
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn-sm" onClick={() => setEditing(false)}>
            やめる
          </button>
          <button type="button" className="btn btn-sm btn-primary" onClick={() => void save()} disabled={busy}>
            {busy ? "保存しています…" : "保存"}
          </button>
        </div>
      </section>
    );
  }

  if (!extra.organizer && people.length === 0) {
    return (
      <div className="people-empty">
        <button type="button" className="btn btn-sm" onClick={start}>
          ＋ 参加者を追加
        </button>
        <span className="muted small">名前やメールアドレスで、会議の一覧から探せるようになります。</span>
      </div>
    );
  }
  return (
    <section className="card people-card" aria-label="参加者">
      {extra.organizer && (
        <div className="people-line">
          <span className="people-label">主催者</span>
          <span className="people-chips">
            <PersonChip p={extra.organizer} />
          </span>
        </div>
      )}
      <div className="people-line">
        <span className="people-label">参加者{people.length ? ` ${people.length}名` : ""}</span>
        <span className="people-chips">
          {people.map((p, i) => (
            <PersonChip key={`${p.email ?? p.name}-${i}`} p={p} />
          ))}
        </span>
        <button type="button" className="btn btn-sm people-edit-btn" onClick={start}>
          編集
        </button>
      </div>
    </section>
  );
}

function PersonChip({ p }: { p: Person }) {
  return (
    <span className="person" title={p.email ?? undefined}>
      <span className="person-avatar" aria-hidden="true">
        {[...p.name.trim()][0] ?? "?"}
      </span>
      <span className="person-name">{p.name}</span>
      {p.email && p.email !== p.name && <span className="person-email">{p.email}</span>}
    </span>
  );
}
