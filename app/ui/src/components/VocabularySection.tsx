// 設定「単語登録」（15章）：社名・製品名・人名など。音声認識のヒントと要約に使う
import { useEffect, useState } from "react";
import { api, errorMessage, isWeb } from "../api";
import { toast } from "./Toast";

export function VocabularySection({ id = "vocab-h" }: { id?: string }) {
  const [terms, setTerms] = useState<string[] | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // これまでの会議から作った候補（選んで登録する）
  const [suggesting, setSuggesting] = useState(false);
  const [cands, setCands] = useState<{ term: string; reason: string; on: boolean }[] | null>(null);
  const [candFrom, setCandFrom] = useState(0);
  const suggest = async () => {
    setSuggesting(true);
    setError(null);
    try {
      const r = await api.suggestVocabulary();
      setCands(r.terms.map((t) => ({ ...t, on: true })));
      setCandFrom(r.meetings);
      if (!r.terms.length) toast("新しく登録したほうがよい語は見つかりませんでした");
    } catch (e) {
      setError(errorMessage(e));
      toast(`候補を作れませんでした：${errorMessage(e)}`);
    } finally {
      setSuggesting(false);
    }
  };
  const addCands = async () => {
    if (!cands || !terms) return;
    const picked = cands.filter((c) => c.on && !terms.includes(c.term)).map((c) => c.term);
    await save([...terms, ...picked].slice(0, 200));
    setCands(null);
    toast(`${picked.length}語を登録しました`);
  };

  useEffect(() => {
    api.getVocabulary().then(setTerms, (e) => {
      setTerms([]);
      setError(errorMessage(e));
    });
  }, []);

  const save = async (next: string[]) => {
    setBusy(true);
    setError(null);
    try {
      setTerms(await api.saveVocabulary(next));
    } catch (e) {
      setError(errorMessage(e));
      toast(`単語を保存できませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };
  const add = () => {
    // 「、」や改行で区切って、まとめて足せる
    const words = draft
      .split(/[\n,、]/)
      .map((w) => w.trim())
      .filter(Boolean);
    if (!words.length || !terms) return;
    setDraft("");
    void save([...terms, ...words.filter((w) => !terms.includes(w))]);
  };

  return (
    <section aria-labelledby={id} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id={id} className="h2">
        単語登録
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        社名・製品名・人名など、間違って文字になりやすい語を入れておくと、音声認識と要約がその表記に寄ります。
        {isWeb ? "Mac アプリ・iPhone アプリとも同じ一覧です。" : "ログインしていれば、ブラウザ版・iPhone アプリとも同じ一覧になります。"}
      </p>
      <div className="vocab-suggest">
        <button type="button" className={`btn btn-sm${terms?.length === 0 ? " btn-primary" : ""}`} disabled={suggesting || terms === null} onClick={() => void suggest()}>
          {suggesting ? "これまでの会議を読んでいます…" : "これまでの会議から候補を作る"}
        </button>
        <span className="muted small">参加者・会議名・字幕から、社名・人名・用語などを Claude が選びます。選んでから登録します。</span>
      </div>
      {cands && cands.length > 0 && (
        <div className="vocab-cands card" role="group" aria-label="登録する語の候補">
          <p className="small" style={{ margin: 0 }}>
            {candFrom}件の会議から {cands.length}語の候補を作りました。登録しない語は外してください。
          </p>
          <ul>
            {cands.map((c, i) => (
              <li key={c.term}>
                <label className="check">
                  <input type="checkbox" checked={c.on} onChange={(e) => setCands((l) => l && l.map((x, j) => (j === i ? { ...x, on: e.target.checked } : x)))} />
                  <span className="vocab-cand-term">{c.term}</span>
                  {c.reason && <span className="muted small">{c.reason}</span>}
                </label>
              </li>
            ))}
          </ul>
          <div className="dialog-actions" style={{ justifyContent: "flex-start" }}>
            <button type="button" className="btn btn-sm btn-primary" disabled={busy || !cands.some((c) => c.on)} onClick={() => void addCands()}>
              選んだ {cands.filter((c) => c.on).length}語を登録
            </button>
            <button type="button" className="btn btn-sm" onClick={() => setCands(null)}>
              やめる
            </button>
          </div>
        </div>
      )}
      {/* 設定の画面全体が form なので、ここは form にしない（入れ子にできない） */}
      <div className="vocab-add">
        <input
          className="input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              add();
            }
          }}
          placeholder="例：myrec、ミライ工房、山田"
          aria-label="登録する語"
          maxLength={300}
        />
        <button type="button" className="btn btn-sm" disabled={busy || !draft.trim() || terms === null} onClick={add}>
          足す
        </button>
      </div>
      {terms === null ? (
        <p className="muted small" style={{ margin: 0 }}>読み込んでいます…</p>
      ) : terms.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>まだ登録していません。</p>
      ) : (
        <ul className="vocab-list" aria-label="登録した語">
          {terms.map((t) => (
            <li key={t}>
              <span>{t}</span>
              <button type="button" aria-label={`${t} を消す`} disabled={busy} onClick={() => void save(terms.filter((x) => x !== t))}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="hint" style={{ margin: 0 }}>
        {terms ? `${terms.length} / 200 語。` : ""}すでに文字になった字幕は変わりません。会議の「字幕」タブの「検索と置換」でまとめて直せます。
      </p>
      {error && (
        <p className="hint" role="alert" style={{ margin: 0, color: "var(--danger, #c0392b)" }}>
          {error}
        </p>
      )}
    </section>
  );
}
