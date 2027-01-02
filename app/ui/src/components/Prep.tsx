// 17.15 前提・議題：利用者が myrec の AI に伝えること。論点整理・議事メモ・要約・会議への質問の AI が読む。
// 会議の中（PrepBox）でも、会議の前に予定から（EventPrep）でも書ける。議題は相手に送れる（前提は送らない）。
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { CalendarEvent, EventPrepData, MeetingPrep, PrepFile } from "../types";
import { askConfirm } from "./askConfirm";
import { hm } from "../format";
import { toast } from "./Toast";
import { MemoEditor } from "./MemoNotes";
import type { PrepImages } from "./PrepImage";
import { stripPrepImages } from "../notesMarkdown";
import { agendaLines } from "../agendaText";
import { createPrepSave, loadEventPrep, mergePrep, prepKeys, writePrep, type PrepSaveState } from "../eventPrepSave";

export { prepKeys };

const EVENT_TEXT_LIMIT = 8000;

const paths = {
  lock: "M6 10h12a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 18 21H6a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 6 10ZM7.5 10V7a4.5 4.5 0 0 1 9 0v3M12 15v1",
  tick: "m4 12 5 5L20 6",
  clip: "M21 11 12 20A6 6 0 0 1 3.5 11.5l9-9a4 4 0 0 1 5.7 5.7l-9 9a2 2 0 0 1-2.8-2.8L15 5.8",
  doc: "M5 4a2 2 0 0 1 2-2h7l5 5v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2ZM14 2v6h5M9 12h6m-6 4h5",
  copy: "M10 8h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v9a1 1 0 0 0 1 1h1",
  mail: "M4.5 5h15a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM3 7l9 6 9-6",
  remove: "m6 6 12 12M18 6 6 18",
};
function PrepIcon({ name }: { name: keyof typeof paths }) {
  return (
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}

function withoutImage(p: MeetingPrep, id: string): MeetingPrep {
  return { agenda: stripPrepImages(p.agenda, id), premises: stripPrepImages(p.premises, id) };
}

// 本文には資料の ID だけを残す。画像を AI に渡すかは、追加後に利用者が資料欄で選ぶ。
async function uploadImage(key: string, image: File) {
  if (image.size > MAX_BYTES) throw new Error("1 枚につき 20MB までです");
  const header = new Uint8Array(await image.slice(0, 12).arrayBuffer());
  const starts = (...bytes: number[]) => bytes.every((b, i) => header[i] === b);
  const tag = String.fromCharCode(...header);
  const ext = starts(137, 80, 78, 71, 13, 10, 26, 10) ? "png" :
    starts(255, 216, 255) ? "jpg" : /^GIF8[79]a/.test(tag) ? "gif" :
    tag.startsWith("RIFF") && tag.endsWith("WEBP") ? "webp" : null;
  if (!ext) throw new Error("PNG・JPEG・GIF・WebP の画像を選んでください");
  const stem = image.name.replace(/\.[^.]*$/, "").trim().slice(0, 115) || "画像";
  const data = await readBase64(image);
  return writePrep(key, async () => {
    const result = await api.addPrepFile(key, stem + "." + ext, data, false);
    if (result.file.ai === false) return result;
    // ai の指定に対応していない旧サーバーと接続した場合も、オフを確認してから挿入する。
    const prep = await api.setPrepFileAi(key, result.file.id, false);
    const file = prep.files.find(f => f.id === result.file.id);
    if (file?.ai !== false) throw new Error("資料の「AI に渡す」を確認してください");
    return { prep, file };
  });
}

function PrepFields({ value, onChange, maxLength, prepImages }: {
  value: MeetingPrep;
  onChange: (p: MeetingPrep) => void;
  maxLength?: number;
  prepImages: PrepImages;
}) {
  const latest = useRef(value);
  latest.current = value;
  const field = (key: "agenda" | "premises", label: string, hint: string, placeholder: string) => (
    <div className="field prep-field">
      <span className="prep-label" onClick={e => e.currentTarget.parentElement?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus()}>
        {label}<span className="prep-field-hint">{hint}</span>
      </span>
      <MemoEditor
        prepLabel={label}
        value={value[key]}
        prepImages={{
          ...prepImages,
          add: async image => {
            // 資料 ID は 12 バイトの base64url。本文が満杯なら、資料の枠も使わない。
            if (maxLength && latest.current[key].length + "![画像](myrec-prep:0000000000000000)".length > maxLength) {
              throw new Error("画像を入れるには本文を少し短くしてください");
            }
            return prepImages.add(image);
          },
        }}
        onChange={text => {
          latest.current = { ...latest.current, [key]: text };
          onChange(latest.current);
        }}
        placeholder={placeholder}
        maxLength={maxLength}
      />
      {maxLength && value[key].length >= maxLength && (
        <span className="muted small" role="status">
          {value[key].length === maxLength ? "8,000文字の上限に達しました" : "8,000文字以内にすると保存できます"}
        </span>
      )}
    </div>
  );
  return (
    <div className="prep-fields">
      {field("agenda", "議題", "1 行に 1 つ", "話したいことを入力。空行で / を押すと書式を選べます")}
      {field("premises", "前提条件", "AI にだけ伝える", "予算や前回の経緯などを入力")}
    </div>
  );
}

/** 会議の画面：前提・議題と資料（開いて書き足す）。論点整理の欄の上や、メモの欄に置く */
export type MeetingPrepValue = MeetingPrep & { files?: PrepFile[] };
type MeetingPrepProps = {
  meetingId: string;
  initial: MeetingPrepValue | null | undefined;
  defaultOpen?: boolean;
  /** 閉じているときも議題を並べて見せる（会議中の画面） */
  preview?: boolean;
  /** いまの中身。欄の置き場所を変えて作り直すとき、古い中身に戻らないよう親が持つ */
  onValue?: (v: MeetingPrepValue) => void;
};
export function PrepBox(props: MeetingPrepProps) {
  return <MeetingPrepBox key={props.meetingId} {...props} />;
}

function MeetingPrepBox({ meetingId, initial, defaultOpen, preview, onValue }: MeetingPrepProps) {
  const key = `m:${meetingId}`;
  const [p, setP] = useState({ agenda: initial?.agenda ?? "", premises: initial?.premises ?? "", files: initial?.files ?? [] });
  const latest = useRef(p);
  const { files } = p;
  const filled = !!(p.agenda.trim() || p.premises.trim() || files.length);
  const [open, setOpen] = useState(defaultOpen ?? !filled);
  const [uploading, setUploading] = useState(0);
  const [state, setState] = useState<PrepSaveState>("saved");
  const stateRef = useRef(state);
  const [saver] = useState(() => createPrepSave(
    next => { stateRef.current = next; setState(next); },
    e => toast(`保存できませんでした：${errorMessage(e)}`),
  ));
  useEffect(() => saver.flush, [saver]);
  const show = (next: typeof p) => {
    latest.current = next;
    setP(next);
    onValue?.(next);
  };
  // 会議は本文と資料が同じ保存欄。転送中の編集を古いスナップショットで戻さない。
  const save = (patch: Partial<typeof p>, immediate = false) => {
    const next = { ...latest.current, ...patch };
    show(next);
    saver.push(key, () => api.setMeetingExtra(meetingId, "prep", next));
    if (immediate) saver.flush();
  };
  const arrived = useRef((_v: Partial<MeetingPrepValue>, _copied?: Partial<MeetingPrepValue>) => {});
  arrived.current = (v, copied) => {
    if (stateRef.current === "saved") show({ agenda: v.agenda ?? "", premises: v.premises ?? "", files: v.files ?? [] });
    // 先に書き始めていた：書いた分を残したまま、予定の議題・前提・資料を足して保存する
    else if (copied) save(mergePrep(latest.current, copied));
  };
  useEffect(
    () =>
      on("extra_changed", (e) => {
        if (e.meetingId !== meetingId || e.key !== "prep" || !(e._remote || e.fromEvent)) return;
        arrived.current((e.value ?? {}) as Partial<MeetingPrepValue>, e.fromEvent);
      }),
    [meetingId],
  );
  // 画面を開いた直後に予定の議題が入った：知らせを聞き逃しても、親が読み直した中身から出す
  useEffect(() => {
    const has = (v: MeetingPrepValue | null | undefined) => !!(v && (v.agenda.trim() || v.premises.trim() || v.files?.length));
    if (has(initial) && !has(latest.current) && stateRef.current === "saved") arrived.current(initial!);
  }, [initial]);
  const append = (file: PrepFile) => save({ files: [...latest.current.files, { ...file, meetingUpload: true }] }, true);
  const remove = async (id: string) => {
    if (latest.current.files.some(f => f.id === id && f.meetingUpload)) {
      await writePrep(key, () => api.removePrepFile(key, id));
    }
    save({ ...withoutImage(latest.current, id), files: latest.current.files.filter(f => f.id !== id) }, true);
  };
  const addImage = async (image: File) => {
    setUploading(n => n + 1);
    try {
      const { file } = await uploadImage(key, image);
      append(file);
      return file;
    } finally { setUploading(n => n - 1); }
  };
  const lines = useMemo(() => agendaLines(p.agenda), [p.agenda]);
  const n = lines.length;
  const summary = [n ? `議題 ${n} 件` : "", p.premises.trim() ? "前提あり" : "", files.length ? `資料 ${files.length}` : ""].filter(Boolean).join("・");
  return (
    <details className="prep-box" open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary>
        <span className="prep-title">前提・議題</span>
        <span className="muted small">
          {filled ? summary : "AI に伝えたいことを書く"}
          {state !== "saved" && `（${state === "saving" ? "保存しています…" : state === "failed" ? "保存に失敗" : "入力中"}）`}
        </span>
        {preview && !open && n > 0 && <span className="prep-preview">{lines.map((line, i) => <span key={i}>{line}</span>)}</span>}
      </summary>
      {(open || uploading > 0) && <PrepFields
        value={p}
        prepImages={{ files, add: addImage, src: id => api.prepImageSrc(id) }}
        onChange={({ agenda, premises }) => save({ agenda, premises })}
      />}
      {state === "failed" && <button type="button" className="btn-link" onClick={() => save({}, true)}>保存を再試行</button>}
      <PrepFiles
        files={files}
        text={p}
        compact
        onAdd={async (name, data) => append((await writePrep(key, () => api.addPrepFile(key, name, data))).file)}
        onToggleAi={async (id, ai) => save({ files: latest.current.files.map(f => f.id === id ? { ...f, ai } : f) }, true)}
        onRemove={remove}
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
  text,
  compact,
  split,
  onAdd,
  onToggleAi,
  onRemove,
}: {
  files: PrepFile[];
  text: MeetingPrep;
  compact?: boolean;
  split?: boolean;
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
        <span className="muted small prep-file-hint">PDF・画像・Word・Excel・PowerPoint をここにドラッグ（20MB まで）</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="btn btn-sm" onClick={() => input.current?.click()}>
          {split && <PrepIcon name="clip" />}資料を付ける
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
              <span className="prep-file-kind" title={split ? fileKind(f) : undefined}>{split ? <PrepIcon name="doc" /> : fileKind(f)}</span>
              <button type="button" className="prep-file-name" title={split ? `${f.name}（${sizeText(f.size)}）を開く` : "開く"} onClick={() => api.openPrepFile(f.id).catch((e) => toast(`開けませんでした：${errorMessage(e)}`))}>
                {f.name}
              </button>
              {!split && <span className="muted small">{sizeText(f.size)}</span>}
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
                  const next = withoutImage(text, f.id);
                  const where = next.agenda === text.agenda && next.premises === text.premises ? "一覧" : "一覧と本文";
                  if (!(await askConfirm(`「${f.name}」を${where}から外します。AI にも渡さなくなります。`, { title: "資料を外しますか？", ok: "外す", danger: true }))) return;
                  onRemove(f.id).catch((x) => toast(`外せませんでした：${errorMessage(x)}`));
                }}
              >
                {split ? <PrepIcon name="remove" /> : "×"}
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

function shareText(e: CalendarEvent, items: string[]) {
  const d = new Date(e.start);
  const date = `${d.getMonth() + 1}/${d.getDate()} ${hm(e.start)}〜${hm(e.end)}`;
  return [`${date}「${e.title}」の議題です。`, "", ...items.map((x, i) => `${i + 1}. ${x}`), "", "ほかに話したいことがあれば、事前にお知らせください。"].join("\n");
}

/** 会議の前：予定に議題・前提と資料を付ける。議題は文をコピー・メールで相手に送れる。17.37 サーバーに置き、全端末で同じ */
type EventPrepProps = {
  event: CalendarEvent;
  onClose: () => void;
  panel?: boolean;
  split?: boolean;
  /** 会議の画面から開いた：会議の側の議題・前提と取り違えないように見出しを変える */
  inMeeting?: boolean;
};

export function EventPrep(props: EventPrepProps) {
  const { id, uid, start, recurring } = props.event;
  // 幅の変更では編集中の値を維持し、予定や繰り返しの回が変わったら読み込みからやり直す。
  return <EventPrepForm key={JSON.stringify([id, uid, start, recurring])} {...props} />;
}

function EventPrepForm({ event, onClose, panel, split, inMeeting }: EventPrepProps) {
  const title = inMeeting ? "予定に保存した議題・前提" : "議題・前提";
  const [{ id, start, keys }] = useState(() => ({ id: event.id, start: event.start, keys: prepKeys(event) }));
  const [p, setP] = useState<(EventPrepData & { key: string }) | null>(null);
  const latest = useRef<MeetingPrep | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PrepSaveState>("saved");
  const [saver] = useState(() => createPrepSave(setState, (e) => toast(`保存できませんでした：${errorMessage(e)}`)));

  useEffect(() => {
    let active = true;
    loadEventPrep(keys, () => api.eventPrep(keys.read, id)).then(
      (data) => { if (active) { latest.current = data; setP(data); } },
      () => { if (active) setLoadFailed(true); },
    );
    return () => { active = false; };
  }, [id, keys, attempt]);
  useEffect(() => saver.flush, [saver]);

  const edit = ({ agenda, premises }: MeetingPrep) => {
    if (!p) return;
    const { key } = p;
    latest.current = { agenda, premises };
    setP((cur) => cur && { ...cur, agenda, premises });
    saver.push(key, async () => {
      if (agenda.length > EVENT_TEXT_LIMIT || premises.length > EVENT_TEXT_LIMIT) throw new Error("各欄を8,000文字以内にしてください");
      await api.setEventPrep(key, id, { agenda, premises }, start);
    });
  };
  const status = state === "failed" && p ? (
    <button type="button" className="btn-link" onClick={() => { edit(p); saver.flush(); }}>保存できませんでした。再試行</button>
  ) : state === "saved" ? (
    split ? <><PrepIcon name="tick" />保存済み</> : inMeeting ? "保存済み" : "保存済み。この予定から始めると、会議に入ります"
  ) : state === "saving" ? "保存しています…" : "入力中";
  const heading = panel && (
    <div className="cal-section-heading">
      {split ? (
        <>
          <strong>{title}</strong>
          <span className="prep-private"><PrepIcon name="lock" />myrec 専用</span>
          <span className="prep-save-state" role="status">{p && status}</span>
        </>
      ) : (
        <><PrepIcon name="lock" /><strong>myrec 専用</strong><span className="small muted">{title}</span></>
      )}
    </div>
  );
  const items = useMemo(() => agendaLines(p?.agenda ?? ""), [p?.agenda]);
  const cls = split ? "event-prep event-prep-split" : "event-prep";
  if (!p) return (
    <div className={cls}>
      {heading}
      {loadFailed ? (
        <div className="small" role="alert">
          議題・前提を読み込めませんでした。{" "}
          <button type="button" className="btn btn-sm" onClick={() => { setLoadFailed(false); setAttempt((n) => n + 1); }}>再試行</button>
        </div>
      ) : <p className="muted small" role="status">読み込んでいます…</p>}
    </div>
  );

  const { key } = p;
  const changeFiles = async (run: () => Promise<EventPrepData>) => {
    const data = await writePrep(key, run);
    setP((cur) => cur && { ...cur, files: data.files });
  };
  const addImage = async (image: File) => {
    const { prep, file } = await uploadImage(key, image);
    setP(cur => cur && { ...cur, files: prep.files });
    return file;
  };
  const removeFile = async (fileId: string) => {
    await changeFiles(() => api.removePrepFile(key, fileId));
    const cur = latest.current;
    if (!cur) return;
    const next = withoutImage(cur, fileId);
    if (next.agenda !== cur.agenda || next.premises !== cur.premises) {
      edit(next);
      saver.flush();
    }
  };
  const emails = (event.attendees ?? []).map((a) => a.email).filter((x): x is string => !!x && /@/.test(x));
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shareText(event, items));
      toast("議題をコピーしました（前提条件は入れていません）");
    } catch {
      toast("コピーできませんでした");
    }
  };
  const mail = () => `mailto:${emails.map(encodeURIComponent).join(",")}?subject=${encodeURIComponent(`【議題】${event.title}`)}&body=${encodeURIComponent(shareText(event, items))}`;
  return (
    <div className={cls}>
      {heading}
      <PrepFields value={p} onChange={edit} maxLength={EVENT_TEXT_LIMIT}
        prepImages={{ files: p.files, add: addImage, src: id => api.prepImageSrc(id) }} />
      <PrepFiles
        split={split}
        files={p.files}
        text={p}
        onAdd={(name, data) => changeFiles(async () => (await api.addPrepFile(key, name, data)).prep)}
        onToggleAi={(fileId, ai) => changeFiles(() => api.setPrepFileAi(key, fileId, ai))}
        onRemove={removeFile}
      />
      <div className="event-prep-actions">
        {!split && <><span className="muted small" role="status">{status}</span><span style={{ flex: 1 }} /></>}
        <button type="button" className="btn btn-sm" disabled={!items.length} onClick={() => void copy()}>
          {split && <PrepIcon name="copy" />}議題をコピー
        </button>
        <button type="button" className="btn btn-sm" disabled={!items.length} onClick={() => (window.location.href = mail())} title={emails.length ? `${emails.length} 人の参加者あてにメールの下書きを作る` : "メールの下書きを作る"}>
          {split && <PrepIcon name="mail" />}議題をメールで送る
        </button>
        {!split && <button type="button" className="btn btn-sm" onClick={onClose}>閉じる</button>}
      </div>
    </div>
  );
}
