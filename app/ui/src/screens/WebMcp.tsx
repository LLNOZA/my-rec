// 14章 AI 連携（MCP）：ほかの AI（Claude・ChatGPT など）から、自分の会議を読むための URL を発行する。
// 17.38「書き込みも許す」にすると、メモを足す・予定の議題・前提を書く・予定を作る／直す／消すもできる（17.67）
import { useEffect, useState } from "react";
import { account, type McpToken, type McpWrite } from "../account";
import { errorMessage } from "../api";
import { askConfirm } from "../components/askConfirm";

const TOOL_LABEL: Record<string, string> = {
  add_meeting_note: "会議にメモを足した",
  write_event_prep: "予定の議題・前提を書いた",
  create_event: "予定を作った",
  update_event: "予定を直した",
  create_company: "会社を作った",
  update_company: "会社を直した",
  merge_companies: "会社をまとめた",
  delete_company: "会社を消した",
  create_person: "人を作った",
  update_person: "人を直した",
  set_people_company: "人の会社を決めた",
  merge_people: "人をまとめた",
  delete_person: "人を消した",
  link_meeting: "会議に会社・人を付けた",
  unlink_meeting: "会議から会社・人を外した",
  mark_meetings_reviewed: "会議を整理済みにした",
  undo_directory_change: "会社・人の変更を元に戻した",
};

function when(iso: string | null): string {
  if (!iso) return "まだ使われていません";
  const d = new Date(iso);
  return `最後に使われた日時 ${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function Copy({ text, label = "コピー" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-sm"
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? "コピーしました" : label}
    </button>
  );
}

export function McpSection() {
  const [tokens, setTokens] = useState<McpToken[] | null | "error">(null);
  const [name, setName] = useState("");
  const [issued, setIssued] = useState<{ name: string; url: string; write: boolean } | null>(null);
  const [write, setWrite] = useState(false);
  const [writes, setWrites] = useState<McpWrite[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = () => {
    account.listMcpWrites().then(setWrites, () => setWrites(null));
    return account.listMcpTokens().then(setTokens, () => setTokens("error"));
  };
  useEffect(() => {
    void load();
  }, []);

  const create = async () => {
    setBusy(true);
    setMsg(null);
    try {
      if (write && !(await askConfirm("この URL を登録した AI は、会議のメモに書き足したり、予定の議題・前提を書いたり、Google カレンダーの予定を作ったり直したり消したりできます（繰り返しの予定はその回だけ）。会社・人のマスタを整える（作る・直す・まとめる・会議に付ける）こともできます（「会社・人」の「変更の記録」から元に戻せます）。AI が会議の字幕の中の文に乗せられて書くこともありえます。書いたことはすべて下の記録に残ります。", { title: "書き込みも許しますか？", ok: "許して発行" }))) return;
      const r = await account.createMcpToken(name.trim() || "AI 連携", write);
      setIssued({ name: r.name, url: r.url, write: !!r.write });
      setName("");
      setWrite(false);
      await load();
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (t: McpToken) => {
    if (!(await askConfirm(`「${t.name}」の URL を止めますか？この URL を使っている AI からは読めなくなります。`, { ok: "止める", danger: true }))) return;
    try {
      await account.revokeMcpToken(t.id);
      setMsg({ ok: true, text: `「${t.name}」を止めました` });
      await load();
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    }
  };

  const claudeCode = issued ? `claude mcp add --transport http myrec ${issued.url}` : "";
  const json = issued ? JSON.stringify({ mcpServers: { myrec: { url: issued.url } } }, null, 2) : "";

  return (
    <section aria-labelledby="w-mcp" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id="w-mcp" className="h2">
        AI 連携（MCP）
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        Claude や ChatGPT などの AI から、自分の会議（字幕・メモ・要約）・予定・会社と人を読めるようにします。見えるのはクラウドに同期した会議だけです。「書き込みも許す」にした URL では、AI が会議のメモに書き足す・予定の議題・前提を書く・Google カレンダーの予定を作る／直す／消す、会社・人のマスタを整える（会議にひもづける・表記ゆれや二重をそろえる）こともできます。
      </p>

      {issued && (
        <div className="card mcp-issued" role="status">
          <b>「{issued.name}」の URL を発行しました</b>
          <p className="error-text small" style={{ margin: 0 }}>
            この URL は今しか表示しません。URL を知っている人は、あなたの会議を読めます。人に送ったり、公開の場所に貼ったりしないでください。
          </p>
          <div className="mcp-url">
            <code className="mono">{issued.url}</code>
            <Copy text={issued.url} />
          </div>
          <details>
            <summary>AI への登録のしかた</summary>
            <ul className="mcp-howto">
              <li>
                <b>Claude（claude.ai・デスクトップ版）</b>：設定 →「コネクタ」→「カスタムコネクタを追加」で、上の URL を貼る。認証の欄は空のままでよい。
              </li>
              <li>
                <b>ChatGPT</b>：設定 →「コネクタ」→ 作成（開発者モード）で、上の URL を貼り、認証は「なし」にする。
              </li>
              <li>
                <b>Claude Code</b>：ターミナルで次を実行する。
                <div className="mcp-url">
                  <code className="mono">{claudeCode}</code>
                  <Copy text={claudeCode} />
                </div>
              </li>
              <li>
                <b>Cursor などの設定ファイル</b>：
                <div className="mcp-url">
                  <pre className="mono">{json}</pre>
                  <Copy text={json} />
                </div>
              </li>
            </ul>
            <p className="hint" style={{ margin: 0 }}>
              登録したら、AI に「myrec で先週の定例の決まったことをまとめて」のように頼めます。使える道具：会議の一覧・会議の詳細・字幕・字幕の検索・カレンダーの予定
              {issued.write ? "。書く道具：会議にメモを足す・予定の議題・前提を書く・予定を作る・予定を直す・予定を消す（例：「明日の A 社との打ち合わせの議題を、前回の会議から作って myrec に書いて」）。" : "。"}
            </p>
          </details>
          <button type="button" className="btn btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => setIssued(null)}>
            閉じる
          </button>
        </div>
      )}

      <div className="test-row">
        <input className="input" style={{ flex: "1 1 200px", minWidth: 0 }} value={name} onChange={(e) => setName(e.target.value)} placeholder="名前（例：Claude、ChatGPT）" aria-label="URL の名前" />
        <label className="mcp-write-opt">
          <input type="checkbox" checked={write} onChange={(e) => setWrite(e.target.checked)} />
          書き込みも許す
        </label>
        <button type="button" className="btn btn-md" onClick={() => void create()} disabled={busy}>
          {busy ? "発行しています…" : "URL を発行"}
        </button>
      </div>

      {tokens === "error" && <p className="error-text">一覧を読めませんでした。</p>}
      {Array.isArray(tokens) && tokens.length > 0 && (
        <div className="card user-list">
          {tokens.map((t) => (
            <div key={t.id} className="user-row">
              <span className="user-main">
                <b>
                  {t.name}
                  <span className="pill-tag">{t.write ? "読む・書く" : "読むだけ"}</span>
                </b>
                <span className="muted small">
                  {new Date(t.createdAt).toLocaleDateString("ja-JP")} に発行・{when(t.lastUsedAt)}
                </span>
              </span>
              <button type="button" className="btn btn-sm" onClick={() => void revoke(t)}>
                止める
              </button>
            </div>
          ))}
        </div>
      )}
      {writes && writes.length > 0 && (
        <details className="card mcp-writes">
          <summary>
            <b>AI が書いたことの記録</b>
            <span className="muted small">（新しい順・{writes.length} 件）</span>
          </summary>
          <ul>
            {writes.map((x) => (
              <li key={x.id}>
                <span className="muted small">
                  {new Date(x.at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}・{x.tokenName ?? "（止めた URL）"}
                </span>
                <span>
                  {TOOL_LABEL[x.tool] ?? x.tool}：{x.target}
                </span>
                {x.detail && <span className="muted small">{x.detail}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {msg && (
        <p className={msg.ok ? "result-ok" : "error-text"} role="status" style={{ margin: 0 }}>
          {msg.text}
        </p>
      )}
    </section>
  );
}
