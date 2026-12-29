import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, isWeb } from "../api";
import { parseTranscript } from "../importText";
import { toast } from "./Toast";

const TEXT = /\.(txt|md|srt|vtt)$/i;
const p2 = (n: number) => String(n).padStart(2, "0");
const localValue = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}:${p2(d.getMinutes())}`;
/** myrec の書き出しで、自分の発言に付く名前 */
const ME = ["自分", "me", "Me"];

/** 録音の長さ。分からなければ 0 */
const lengthMs = (f: File) =>
  new Promise<number>((ok) => {
    const url = URL.createObjectURL(f);
    const a = new Audio();
    const end = (ms: number) => (clearTimeout(timer), URL.revokeObjectURL(url), ok(ms));
    const timer = setTimeout(() => end(0), 3000);
    a.preload = "metadata";
    a.onloadedmetadata = () => end(Number.isFinite(a.duration) ? a.duration * 1000 : 0);
    a.onerror = () => end(0);
    a.src = url;
  });

/** 17.90 ほかの道具の録音・文字起こしを取り込む */
export function ImportDialog({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [audio, setAudio] = useState<File | null>(null);
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState("");
  const [title, setTitle] = useState("");
  const [at, setAt] = useState(() => localValue(new Date()));
  const [me, setMe] = useState<string | null>(null);
  const [prog, setProg] = useState<{ label: string; rate: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const job = useRef<AbortController | null>(null);
  const parsed = useMemo(() => (text.trim() ? parseTranscript(text) : null), [text]);
  const self = me ?? parsed?.speakers.find((s) => ME.includes(s)) ?? "";

  useEffect(() => {
    const d = ref.current;
    d?.showModal();
    return () => {
      job.current?.abort();
      d?.close();
    };
  }, []);
  // 時計の時刻が入っていれば、始まりの時刻に使う（日付は、選んだもののまま）
  useEffect(() => {
    if (parsed?.clockStartMs == null) return;
    const m = Math.floor(parsed.clockStartMs / 60_000);
    setAt((v) => `${v.slice(0, 10)}T${p2(Math.floor(m / 60))}:${p2(m % 60)}`);
  }, [parsed?.clockStartMs]);

  const pick = async (f: File | undefined) => {
    if (!f) return;
    setError(null);
    setMe(null);
    try {
      const isText = TEXT.test(f.name) || f.type.startsWith("text/");
      if (isText) {
        if (f.size > 5 * 1024 * 1024) throw new Error("文字起こしのファイルが大きすぎます（5MB まで）");
        const bytes = await f.arrayBuffer();
        let t: string;
        try {
          t = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          t = new TextDecoder("shift_jis").decode(bytes);
        }
        setAudio(null);
        setText(t);
      } else if (/^(audio|video)\//.test(f.type) || /\.(m4a|mp3|wav|aac|webm|ogg|flac|mp4|caf|aiff?)$/i.test(f.name)) {
        setText("");
        setAudio(f);
      } else throw new Error("この形式は取り込めません。録音（m4a・mp3・wav など）か、文字起こし（txt・md・srt・vtt）を選んでください");
      setFileName(f.name);
      setTitle((t) => t || f.name.replace(/\.[^.]+$/, "").slice(0, 80));
      // ファイルの日時は録り終えた頃なので、録音なら長さの分だけ戻す
      if (f.lastModified) setAt(localValue(new Date(f.lastModified - (isText ? 0 : await lengthMs(f)))));
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const run = async () => {
    const t0 = new Date(at);
    if (Number.isNaN(t0.getTime())) return setError("会議の日時を入れてください");
    setError(null);
    const ac = (job.current = new AbortController());
    setProg({ label: "取り込んでいます", rate: 0 });
    try {
      const name = title.trim() || "取り込んだ会議";
      const id = audio
        ? await api.importAudio(audio, name, t0.toISOString(), (label, rate) => setProg({ label, rate }), ac.signal)
        : await api.importTranscript(name, t0.toISOString(), parsed!.lines.map((l) => ({ ...l, me: !!self && l.speaker === self })));
      if (ac.signal.aborted) return;
      toast(audio && !isWeb ? "取り込みました。字幕は、できたところから出ます" : "取り込みました");
      onClose();
      location.hash = `#/meeting/${encodeURIComponent(id)}`;
    } catch (e) {
      if (!ac.signal.aborted) setError(errorMessage(e));
    } finally {
      if (job.current === ac) {
        job.current = null;
        setProg(null);
      }
    }
  };
  const ready = !!audio || !!parsed?.lines.length;
  const last = parsed?.lines[parsed.lines.length - 1];

  return (
    <dialog ref={ref} className="confirm import-dialog" aria-labelledby="import-h" onCancel={(e) => (e.preventDefault(), prog ? undefined : onClose())}>
      <h2 id="import-h">録音・文字起こしを取り込む</h2>
      <fieldset disabled={!!prog}>
        <label className="import-file">
          <input type="file" className="sr-only" accept="audio/*,video/mp4,.m4a,.mp3,.wav,.txt,.md,.srt,.vtt" onChange={(e) => (void pick(e.target.files?.[0]), (e.target.value = ""))} />
          <span className="btn btn-md">ファイルを選ぶ</span>
          <span className="small muted">{fileName || "録音（m4a・mp3・wav）か、文字起こし（txt・md・srt・vtt）"}</span>
        </label>
        {!audio && (
          <label className="field">
            または、文字起こしを貼り付ける
            <textarea className="input" rows={6} value={text} onChange={(e) => (setText(e.target.value), setFileName(""), setMe(null))} placeholder={"00:12 山田：よろしくお願いします。\n00:15 佐藤：お願いします。"} />
          </label>
        )}
        {parsed && last && (
          <p className="small import-sum" role="status">
            発言 {parsed.lines.length}件 ・ 約{Math.max(1, Math.round(last.endMs / 60_000))}分{parsed.speakers.length > 0 && ` ・ 話者 ${parsed.speakers.length}人`}
            {!parsed.timed && <span className="muted">　時刻が書かれていないので、話す速さから見当を付けた時刻になります。</span>}
          </p>
        )}
        {audio && (
          <p className="small muted import-sum">
            {isWeb
              ? "録音を区切って OpenAI に送り、文字にします（使った分だけ料金がかかります）。終わるまで、このページを開いておいてください。録音もサーバーに保存します。"
              : "設定の「文字起こし」で選んでいる方法で文字にします。話した人は分けられません。"}
          </p>
        )}
        {fileName && parsed?.clockStartMs == null && <p className="small muted import-sum">始まった日時は、ファイルの日付から入れています。違っていたら直してください。</p>}
        <div className="import-row">
          <label className="field">
            会議名
            <input className="input" value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder="取り込んだ会議" />
          </label>
          <label className="field">
            始まった日時
            <input className="input" type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} />
          </label>
          {!!parsed?.speakers.length && (
            <label className="field">
              自分は
              <select className="select" value={self} onChange={(e) => setMe(e.target.value)}>
                <option value="">この中にいない</option>
                {parsed.speakers.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
          )}
        </div>
      </fieldset>
      {prog && (
        <p className="small" role="status">
          {prog.label}…
          <progress max={1} value={prog.rate} />
        </p>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn btn-md" onClick={onClose}>
          やめる
        </button>
        <button type="button" className="btn btn-md btn-primary" disabled={!ready || !!prog} onClick={() => void run()}>
          取り込む
        </button>
      </div>
    </dialog>
  );
}
