// 17.15 前提・議題：利用者が myrec の AI に伝えること。論点整理・議事メモ・要約・会議への質問の AI が読む。
// 会議の中（PrepBox）でも、会議の前に予定から（EventPrep）でも書ける。議題は相手に送れる（前提は送らない）。
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { CalendarEvent, EventPrepData, MeetingPrep, PrepFile } from "../types";
import { askConfirm } from "./askConfirm";
import { hm } from "../format";
import { toast } from "./Toast";

const EMPTY: MeetingPrep = { agenda: "", premises: "" };

function agendaLines(a: string) {
  return a
    .split("\n")
    .map((l) => l.trim().replace(/^[-・*•\d.、)）\s]+/, ""))
    .filter(Boolean);
}

/** 書いたら少し待って保存する */
function useAutosave(save: (p: MeetingPrep) => Promise<unknown>) {
  const timer = useRef<number | null>(null);
  const [state, setState] = useState<"saved" | "saving" | "dirty">("saved");
  const push = (p: MeetingPrep) => {
    setState("dirty");
    if (timer.current) clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setState("saving");
      save(p).then(
        () => setState("saved"),
        (e) => {
          setState("dirty");
          toast(`保存できませんでした：${errorMessage(e)}`);
        },
      );
    }, 700);
  };
  return { state, push };
}

function PrepFields({ value, onChange, compact }: { value: MeetingPrep; onChange: (p: MeetingPrep) => void; compact?: boolean }) {
  return (
    <div className="prep-fields">
      <label className="field prep-field">
        <span>議題（1 行に 1 つ）</span>
        <textarea className="input" rows={compact ? 3 : 4} value={value.agenda} onChange={(e) => onChange({ ...value, agenda: e.target.value })} placeholder={"例：\n見積もりの確認\n導入時期"} />
      </label>
      <label className="field prep-field">
        <span>前提条件（AI にだけ伝える）</span>
        <textarea className="input" rows={compact ? 3 : 4} value={value.premises} onChange={(e) => onChange({ ...value, premises: e.target.value })} placeholder="例：予算は 300 万円まで。先方は 4 月導入を希望。決裁者は部長。前回は価格で保留になった。" />
      </label>
    </div>
  );
}

/** 会議の画面：前提・議題と資料（開いて書き足す）。論点整理の欄の上や、メモの欄に置く */
export function PrepBox({ meetingId, initial, defaultOpen }: { meetingId: string; initial: (MeetingPrep & { files?: PrepFile[] }) | null | undefined; defaultOpen?: boolean }) {
  const [p, setP] = useState<MeetingPrep>({ agenda: initial?.agenda ?? "", premises: initial?.premises ?? "" });
  const [files, setFiles] = useState<PrepFile[]>(initial?.files ?? []);
  const filesRef = useRef(files);
  filesRef.current = files;
  const filled = !!(p.agenda.trim() || p.premises.trim() || files.length);
  const [open, setOpen] = useState(defaultOpen ?? !filled);
  const { state, push } = useAutosave((v) => api.setMeetingExtra(meetingId, "prep", { ...v, files: filesRef.current }));
  const stateRef = useRef(state);
  stateRef.current = state;
  useEffect(
    () =>
      on("extra_changed", (e) => {
        if (e.meetingId !== meetingId || e.key !== "prep" || !e._remote || stateRef.current !== "saved") return;
        const v = (e.value ?? {}) as Partial<MeetingPrep> & { files?: PrepFile[] };
        setP({ agenda: v.agenda ?? "", premises: v.premises ?? "" });
        setFiles(v.files ?? []);
      }),
    [meetingId],
  );
  // 資料は会議の鍵（m:会議 ID）でサーバーに置き、一覧は会議の prep.files に持つ
  const saveFiles = async (next: PrepFile[]) => {
    setFiles(next);
    filesRef.current = next;
    await api.setMeetingExtra(meetingId, "prep", { ...p, files: next });
  };
  const n = agendaLines(p.agenda).length;
  const summary = [n ? `議題 ${n} 件` : "", p.premises.trim() ? "前提あり" : "", files.length ? `資料 ${files.length}` : ""].filter(Boolean).join("・");
  return (
    <details className="prep-box" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <span className="prep-title">前提・議題</span>
        <span className="muted small">
          {filled ? summary : "AI に伝えたいことを書く"}
          {state !== "saved" && `（${state === "saving" ? "保存しています…" : "入力中"}）`}
        </span>
      </summary>
      <PrepFields
        value={p}
        compact
        onChange={(v) => {
          setP(v);
          push(v);
        }}
      />
      <PrepFiles
        files={files}
        compact
        onAdd={async (name, data) => {
          const r = await api.addPrepFile(`m:${meetingId}`, name, data);
          await saveFiles([...filesRef.current, r.file]);
        }}
        onToggleAi={(id, ai) => saveFiles(filesRef.current.map((f) => (f.id === id ? { ...f, ai } : f)))}
        onRemove={(id) => saveFiles(filesRef.current.filter((f) => f.id !== id))}
      />
      <p className="muted small" style={{ margin: 0 }}>
        論点整理・議事メモ・要約・「AI に聞く」が、ここに書いたことと「AI に渡す」資料を踏まえます。前提条件と資料は相手には送りません。
      </p>
    </details>
  );
}

const MAX_BYTES = 20 * 1024 * 1024;
const ACCEPT = ".pdf,.png,.jpg,.jpeg,.gif,.webp,.docx,.xlsx,.pptx,.txt,.md,.csv";

function sizeText(n: number) {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`;
}

function fileKind(f: PrepFile) {
  if (f.type === "application/pdf") return "PDF";
  if (f.type.startsWith("image/")) return "画像";
  if (/wordprocessing/.test(f.type)) return "Word";
  if (/spreadsheet/.test(f.type)) return "Excel";
  if (/presentation/.test(f.type)) return "PowerPoint";
  return "テキスト";
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(new Error("ファイルを読めませんでした"));
    r.readAsDataURL(file);
  });
}

/** 17.37 資料の一覧と、付ける（ドラッグ・選ぶ）・開く・AI に渡すかを切り替える・外す */
function PrepFiles({
  files,
  compact,
  onAdd,
  onToggleAi,
  onRemove,
}: {
  files: PrepFile[];
  compact?: boolean;
  onAdd: (name: string, data: string) => Promise<void>;
  onToggleAi: (id: string, ai: boolean) => Promise<unknown>;
  onRemove: (id: string) => Promise<unknown>;
}) {
  const [busy, setBusy] = useState<string[]>([]);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const add = async (list: FileList | File[]) => {
    for (const f of Array.from(list)) {
      if (f.size > MAX_BYTES) {
        toast(`「${f.name}」は 20MB を超えているので付けられません`);
        continue;
      }
      setBusy((b) => [...b, f.name]);
      try {
        await onAdd(f.name, await readBase64(f));
      } catch (e) {
        toast(`「${f.name}」を付けられませんでした：${errorMessage(e)}`);
      } finally {
        setBusy((b) => b.filter((x) => x !== f.name));
      }
    }
  };
  return (
    <div
      className={`prep-files${over ? " over" : ""}${compact ? " compact" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (e.dataTransfer.files.length) void add(e.dataTransfer.files);
      }}
    >
      <div className="prep-files-head">
        <span className="prep-files-title">資料</span>
        <span className="muted small">PDF・画像・Word・Excel・PowerPoint をここにドラッグ（20MB まで）</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-sm" onClick={() => input.current?.click()}>
          資料を付ける
        </button>
        <input
          ref={input}
          type="file"
          multiple
          accept={ACCEPT}
          hidden
          onChange={(e) => {
            if (e.target.files?.length) void add(e.target.files);
            e.target.value = "";
          }}
        />
      </div>
      {(files.length > 0 || busy.length > 0) && (
        <ul className="prep-file-list">
          {files.map((f) => (
            <li key={f.id} className="prep-file">
              <span className="prep-file-kind">{fileKind(f)}</span>
              <button type="button" className="prep-file-name" title="開く" onClick={() => api.openPrepFile(f.id).catch((e) => toast(`開けませんでした：${errorMessage(e)}`))}>
                {f.name}
              </button>
              <span className="muted small">{sizeText(f.size)}</span>
              <label className="prep-file-ai" title="オンにすると、論点整理・議事メモ・要約・質問の AI がこの資料を読みます（Anthropic に送ります）">
                <input type="checkbox" checked={f.ai} onChange={(e) => void onToggleAi(f.id, e.target.checked).catch((x) => toast(`変えられませんでした：${errorMessage(x)}`))} />
                AI に渡す
              </label>
              <button
                type="button"
                className="btn btn-sm btn-icon"
                aria-label={`「${f.name}」を外す`}
                title="外す"
                onClick={async () => {
                  if (!(await askConfirm(`「${f.name}」を一覧から外します。AI にも渡さなくなります。`, { title: "資料を外しますか？", ok: "外す", danger: true }))) return;
                  onRemove(f.id).catch((x) => toast(`外せませんでした：${errorMessage(x)}`));
                }}
              >
                ×
              </button>
            </li>
          ))}
          {busy.map((n) => (
            <li key={`busy-${n}`} className="prep-file muted">
              <span className="prep-file-kind">…</span>
              <span className="prep-file-name">{n}</span>
              <span className="small">付けています…</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 17.37 予定の議題・前提の鍵（探す順と、書く先）。繰り返しの予定は回ごと、ほかは予定の共通 ID ごと */
export function prepKeys(e: Pick<CalendarEvent, "id" | "start" | "uid" | "recurring">): { read: string[]; write: string } {
  const minute = /^\d{4}-\d{2}-\d{2}$/.test(e.start) ? `${e.start}T00:00` : new Date(e.start).toISOString().slice(0, 16);
  const recurring = e.recurring ?? (/@/.test(e.id) && !e.id.startsWith("g:"));
  if (!e.uid) return { read: [`id:${e.id}`], write: `id:${e.id}` };
  return { read: [`${e.uid}|${minute}`, e.uid, `id:${e.id}`], write: recurring ? `${e.uid}|${minute}` : e.uid };
}

function shareText(e: CalendarEvent, agenda: string) {
  const items = agendaLines(agenda);
  const d = new Date(e.start);
  const date = `${d.getMonth() + 1}/${d.getDate()} ${hm(e.start)}〜${hm(e.end)}`;
  return [`${date}「${e.title}」の議題です。`, "", ...items.map((x, i) => `${i + 1}. ${x}`), "", "ほかに話したいことがあれば、事前にお知らせください。"].join("\n");
}

/** 会議の前：予定に議題・前提と資料を付ける。議題は文をコピー・メールで相手に送れる。17.37 サーバーに置き、全端末で同じ */
export function EventPrep({ event, onClose }: { event: CalendarEvent; onClose: () => void }) {
  const keys = prepKeys(event);
  const [p, setP] = useState<EventPrepData | null>(null);
  // すでにある記録（繰り返しの予定全体に書いたものなど）が見つかったら、その鍵に書く
  const keyRef = useRef(keys.write);
  const { state, push } = useAutosave((v) => api.setEventPrep(keyRef.current, event.id, v, event.start));
  useEffect(() => {
    keyRef.current = keys.write;
    api.eventPrep(keys.read, event.id).then(
      (v) => {
        if (v.updatedAt && v.key) keyRef.current = v.key;
        setP({ ...v, files: v.files ?? [] });
      },
      () => setP({ ...EMPTY, files: [] }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event.id, keys.write]);
  if (!p) return <p className="muted small">読み込んでいます…</p>;
  const items = agendaLines(p.agenda);
  const emails = (event.attendees ?? []).map((a) => a.email).filter((x): x is string => !!x && /@/.test(x));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shareText(event, p.agenda));
      toast("議題をコピーしました（前提条件は入れていません）");
    } catch {
      toast("コピーできませんでした");
    }
  };
  const mail = `mailto:${emails.map(encodeURIComponent).join(",")}?subject=${encodeURIComponent(`【議題】${event.title}`)}&body=${encodeURIComponent(shareText(event, p.agenda))}`;
  return (
    <div className="event-prep">
      <PrepFields
        value={p}
        onChange={(v) => {
          setP({ ...p, ...v });
          push({ agenda: v.agenda, premises: v.premises });
        }}
      />
      <PrepFiles
        files={p.files}
        onAdd={async (name, data) => {
          const r = await api.addPrepFile(keyRef.current, name, data);
          if (r.prep.key) keyRef.current = r.prep.key;
          setP((cur) => (cur ? { ...cur, files: r.prep.files } : cur));
        }}
        onToggleAi={async (id, ai) => {
          const r = await api.setPrepFileAi(keyRef.current, id, ai);
          setP((cur) => (cur ? { ...cur, files: r.files } : cur));
        }}
        onRemove={async (id) => {
          const r = await api.removePrepFile(keyRef.current, id);
          setP((cur) => (cur ? { ...cur, files: r.files } : cur));
        }}
      />
      <div className="event-prep-actions">
        <span className="muted small">{state === "saved" ? "保存済み。この予定から始めると、会議に入ります" : state === "saving" ? "保存しています…" : "入力中"}</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-sm" disabled={!items.length} onClick={() => void copy()}>
          議題をコピー
        </button>
        <button type="button" className="btn btn-sm" disabled={!items.length} onClick={() => (window.location.href = mail)} title={emails.length ? `${emails.length} 人の参加者あてにメールの下書きを作る` : "メールの下書きを作る"}>
          議題をメールで送る
        </button>
        <button type="button" className="btn btn-sm" onClick={onClose}>
          閉じる
        </button>
      </div>
    </div>
  );
}
