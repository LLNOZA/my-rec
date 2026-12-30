import { VocabularySection } from "../components/VocabularySection";
import { StorageSection } from "../components/StorageSection";
import { useEffect, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { AccountUser, InputDevice, ServerConfig, Settings, SyncStatus, Usage } from "../types";
import { Sparkle } from "../components/Sparkle";
import { AudioCheck } from "../components/AudioCheck";
import { AccountCard, UserAdmin, useMe } from "./WebAccount";
import { SettingsNav } from "../components/SettingsNav";
import { SpeechmaticsSettings } from "../components/Speechmatics";
import { McpSection } from "./WebMcp";
import { ThemeSection } from "../components/ThemeSection";

/** ブラウザ版の設定：ボット名、同期の状態、利用量、ログアウト */
export function WebSettings({ onLogout }: { onLogout: () => void }) {
  const [s, setS] = useState<Settings | null>(null);
  const [usage, setUsage] = useState<Usage | null | "error">(null);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [inputs, setInputs] = useState<InputDevice[]>([]);
  const me = useMe();
  const isAdmin = me !== null && me !== "error" && me.role === "admin";

  useEffect(() => {
    api.getSettings().then(setS, () => {});
    api.getUsage().then(setUsage, () => setUsage("error"));
    api.getSyncStatus().then(setSync, () => {});
    api.listInputs().then(setInputs, () => {});
    return on("sync_state", setSync);
  }, []);
  if (!s) return <p className="empty">読み込んでいます…</p>;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setS(await api.saveSettings(s));
      setStatus("保存しました");
    } catch (er) {
      setStatus(`保存できませんでした：${errorMessage(er)}`);
    }
  };

  return (
    <form className="page settings with-nav" onSubmit={save}>
      <SettingsNav />
      <h1 className="h1">設定</h1>
      {me !== null && me !== "error" && <AccountCard me={me} />}
      <section aria-labelledby="w-audio" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <h2 id="w-audio" className="h2">
          音声の入力
        </h2>
        <label className="field">
          自分のマイク
          <select className="select" value={s.micDeviceUid ?? ""} onChange={(e) => setS({ ...s, micDeviceUid: e.target.value || null })}>
            <option value="">このブラウザの既定</option>
            {inputs.map((d) => (
              <option key={d.uid} value={d.uid}>
                {d.name}
              </option>
            ))}
          </select>
          <span className="hint">マイクの名前は、一度文字起こしを始めてマイクを許可すると表示されます。</span>
        </label>
        <p className="hint" style={{ margin: 0 }}>
          ブラウザ音声は、文字起こしを始めるときに選んだタブの音です（「タブの音声も共有する」をオン）。文字起こしは OpenAI で行います。
        </p>
      </section>
      <section aria-labelledby="w-bot" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <h2 id="w-bot" className="h2">
          録音ボット
        </h2>
        <label className="field">
          会議に表示するボット名
          <input className="input" value={s.botName} onChange={(e) => setS({ ...s, botName: e.target.value })} />
        </label>
        <div className="row-between usage">
          <span className="usage-label">今月の利用量</span>
          <span className="usage-value">
            {usage === null ? "読み込んでいます…" : usage === "error" ? "取得できませんでした" : `録音ボット ${usage.botMinutes}分 / ${usage.limitMinutes != null ? `上限 ${usage.limitMinutes}分` : "上限なし"}`}
          </span>
        </div>
      </section>
      <section aria-labelledby="w-title" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <h2 id="w-title" className="h2">
          会議名
        </h2>
        <label className="check">
          <input type="checkbox" checked={s.autoTitle !== false} onChange={(e) => setS({ ...s, autoTitle: e.target.checked })} />
          <span>
            会議を終えたら AI で会議名を付ける
            <span className="hint" style={{ display: "block" }}>
              字幕と参加者から、「ABC商事｜導入の相談」のように相手とテーマが分かる名前を Claude が付けます。自分で付けた名前は変えません。「保存」で、このブラウザに覚えます。
            </span>
          </span>
        </label>
      </section>
      <AudioCheck />
      <SpeechmaticsSettings />

      {isAdmin ? (
        <>
          <OpenaiSection />
          <AnthropicSection />
          <GoogleSection />
          <RecallSection />
          <UserAdmin me={me as AccountUser} />
        </>
      ) : (
        me !== null && <TeamKeys />
      )}

      <VocabularySection id="w-vocab" />

      <ThemeSection id="w-theme" />

      <McpSection />

      {me !== null && <StorageSection id="w-storage" />}

      <section aria-labelledby="w-sync" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <h2 id="w-sync" className="h2">
          同期
        </h2>
        <div className="row-between usage" aria-live="polite">
          <span className="usage-label">状態</span>
          <span className="usage-value">
            {!sync
              ? "—"
              : sync.state === "syncing"
                ? "同期しています…"
                : sync.state === "error"
                  ? <span className="error-text">{sync.message}</span>
                  : sync.lastSyncedAt
                    ? `同期済み（${new Date(sync.lastSyncedAt).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })}）`
                    : "まだ同期していません"}
          </span>
        </div>
        {sync?.filesAvailable === false && <p className="hint" style={{ margin: 0 }}>サーバーに音声の置き場（R2）がないため、ブラウザでは録音を再生できません。</p>}
        <div className="test-row">
          <button type="button" className="btn btn-md" onClick={() => api.syncNow().then(setSync, () => {})} disabled={sync?.state === "syncing"}>
            今すぐ同期
          </button>
        </div>
        <p className="hint" style={{ margin: 0 }}>15 秒ごとに、Mac アプリで記録した会議を取り込みます。</p>
      </section>
      <section aria-labelledby="w-acc" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <h2 id="w-acc" className="h2">
          このブラウザ
        </h2>
        <div className="test-row">
          <button type="button" className="btn btn-md" onClick={onLogout}>
            ログアウト
          </button>
          <span className="hint">このブラウザのログインを終え、会議の控えを消します。クラウドの会議は消えません。</span>
        </div>
      </section>
      <div className="save-bar">
        <button type="submit" className="btn btn-primary">
          <Sparkle />
          変更を保存
        </button>
        <span role="status">{status && <span className="result-ok">{status}</span>}</span>
      </div>
    </form>
  );
}

/** メンバー向け：チーム共通のキーが入っているかだけ見せる */
function TeamKeys() {
  const [cfg, setCfg] = useState<ServerConfig | null>(null);
  useEffect(() => {
    api.getServerConfig().then(setCfg, () => {});
  }, []);
  if (!cfg) return null;
  const badge = (set: boolean) => (set ? <span className="badge badge-on">設定済み</span> : <span className="badge">未設定</span>);
  return (
    <section aria-labelledby="w-keys" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id="w-keys" className="h2">
        キー（チーム共通）
      </h2>
      <div className="row-between usage">
        <span className="usage-label">OpenAI（文字起こし）</span>
        {badge(cfg.openaiKeySet)}
      </div>
      <div className="row-between usage">
        <span className="usage-label">Claude（要約・同時翻訳）</span>
        {badge(!!cfg.anthropicKeySet)}
      </div>
      <div className="row-between usage">
        <span className="usage-label">Recall（録音ボット）</span>
        {badge(cfg.recallKeySet)}
      </div>
      <p className="hint" style={{ margin: 0 }}>
        キーは管理者が設定します。変えたいときは管理者に頼んでください。
      </p>
    </section>
  );
}

const REGIONS = [
  { id: "us-west-2", label: "us-west-2（米国西部・既定）" },
  { id: "us-east-1", label: "us-east-1（米国東部）" },
  { id: "eu-central-1", label: "eu-central-1（欧州）" },
  { id: "ap-northeast-1", label: "ap-northeast-1（東京）" },
];

/** Recall の API キー・Webhook のシークレット・リージョン。サーバーに保存し、値は表示しない */
function RecallSection() {
  const [cfg, setCfg] = useState<ServerConfig | null | "error">(null);
  const [key, setKey] = useState("");
  const [secret, setSecret] = useState("");
  const [region, setRegion] = useState("us-west-2");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    api.getServerConfig().then(
      (c) => {
        setCfg(c);
        setRegion(c.region);
      },
      () => setCfg("error"),
    );
  }, []);

  if (cfg === null) return null;
  if (cfg === "error") {
    return (
      <section aria-labelledby="w-recall" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <h2 id="w-recall" className="h2">Recall</h2>
        <p className="error-text" style={{ margin: 0 }}>サーバーの設定を読めませんでした。</p>
      </section>
    );
  }
  const fixed = (k: ServerConfig["fixedByEnv"][number]) => cfg.fixedByEnv.includes(k);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const input: { recallApiKey?: string; recallWebhookSecret?: string; recallRegion?: string } = {};
      if (key.trim()) input.recallApiKey = key.trim();
      if (secret.trim()) input.recallWebhookSecret = secret.trim();
      if (!fixed("recallRegion") && region !== cfg.region) input.recallRegion = region;
      const next = await api.saveServerConfig(input);
      setCfg(next);
      setKey("");
      setSecret("");
      const t = await api.testRecall();
      setMsg({ ok: t.ok, text: t.ok ? `保存しました。${t.message}` : `保存しました。ただし：${t.message}` });
    } catch (e) {
      setMsg({ ok: false, text: `保存できませんでした：${errorMessage(e)}` });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (what: "recallApiKey" | "recallWebhookSecret") => {
    try {
      setCfg(await api.saveServerConfig({ [what]: null }));
      setMsg({ ok: true, text: "削除しました" });
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    }
  };

  const badge = (set: boolean) => (set ? <span className="badge badge-on">設定済み</span> : <span className="badge">未設定</span>);

  return (
    <section aria-labelledby="w-recall" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id="w-recall" className="h2">
        Recall
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        録音ボットに使う Recall.ai の設定です。サーバーに保存され、Mac アプリからボットを呼ぶときにも使われます。入れた値はあとから表示されません。
      </p>
      {cfg.mode === "mock" && <p className="hint" style={{ margin: 0 }}>このサーバーは模擬モードです（Recall にはつなぎません）。</p>}
      <label className="field">
        <span style={{ display: "flex", gap: 8, alignItems: "center" }}>API キー {badge(cfg.recallKeySet)}</span>
        <input
          className="input mono"
          type="password"
          autoComplete="off"
          value={key}
          disabled={fixed("recallApiKey")}
          onChange={(e) => setKey(e.target.value)}
          placeholder={fixed("recallApiKey") ? "サーバーの秘密で設定されています" : cfg.recallKeySet ? "変えるときだけ入力" : "Recall の管理画面で作った API キー"}
        />
      </label>
      <label className="field">
        <span style={{ display: "flex", gap: 8, alignItems: "center" }}>Webhook の署名用シークレット {badge(cfg.webhookSecretSet)}</span>
        <input
          className="input mono"
          type="password"
          autoComplete="off"
          value={secret}
          disabled={fixed("recallWebhookSecret")}
          onChange={(e) => setSecret(e.target.value)}
          placeholder={fixed("recallWebhookSecret") ? "サーバーの秘密で設定されています" : cfg.webhookSecretSet ? "変えるときだけ入力" : "whsec_…"}
        />
      </label>
      <label className="field">
        リージョン
        <select className="select" value={region} disabled={fixed("recallRegion")} onChange={(e) => setRegion(e.target.value)}>
          {REGIONS.map((r) => (
            <option key={r.id} value={r.id}>
              {r.label}
            </option>
          ))}
        </select>
        <span className="hint">Recall のアカウントを作ったリージョンを選んでください。</span>
      </label>
      <div className="field">
        Recall の管理画面に登録する Webhook の URL
        <span className="test-row">
          <span className="mono" style={{ fontSize: 13, overflowWrap: "anywhere" }}>{cfg.webhookUrl}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              void navigator.clipboard?.writeText(cfg.webhookUrl).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              });
            }}
          >
            {copied ? "コピーしました" : "コピー"}
          </button>
        </span>
      </div>
      <div className="test-row" aria-live="polite">
        <button type="button" className="btn btn-md" onClick={save} disabled={busy}>
          {busy ? "確かめています…" : "保存して接続を確認"}
        </button>
        {cfg.recallKeySet && !fixed("recallApiKey") && (
          <button type="button" className="btn btn-md" onClick={() => remove("recallApiKey")} disabled={busy}>
            キーを削除
          </button>
        )}
        {msg && <span className={msg.ok ? "result-ok" : "error-text"}>{msg.text}</span>}
      </div>
    </section>
  );
}

/** OpenAI の API キー：サーバーに置き、キーのない Mac アプリが文字起こしに使う */
function OpenaiSection() {
  const [set, setSet] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    api.getServerConfig().then((c) => setSet(c.openaiKeySet), () => setSet(null));
  }, []);
  if (set === null) return null;
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      if (key.trim()) {
        const c = await api.saveServerConfig({ openaiApiKey: key.trim() });
        setSet(c.openaiKeySet);
        setKey("");
      }
      const t = await api.testServerOpenai();
      setMsg({ ok: t.ok, text: key.trim() ? (t.ok ? `保存しました。${t.message}` : `保存しました。ただし：${t.message}`) : t.message });
    } catch (e) {
      setMsg({ ok: false, text: `保存できませんでした：${errorMessage(e)}` });
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    try {
      setSet((await api.saveServerConfig({ openaiApiKey: null })).openaiKeySet);
      setMsg({ ok: true, text: "削除しました" });
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    }
  };
  return (
    <section aria-labelledby="w-openai" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id="w-openai" className="h2">
        OpenAI
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        文字起こしを OpenAI（gpt-transcribe）で行うときのキーです。サーバーに保存し、キーを入れていない Mac アプリが自動で使います。ブラウザからは取り出せず、あとから表示もされません。
      </p>
      <label className="field">
        <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
          API キー {set ? <span className="badge badge-on">設定済み</span> : <span className="badge">未設定</span>}
        </span>
        <input
          className="input mono"
          type="password"
          autoComplete="off"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={set ? "変えるときだけ入力" : "sk-…"}
        />
      </label>
      <div className="test-row" aria-live="polite">
        <button type="button" className="btn btn-md" onClick={save} disabled={busy || (!key.trim() && !set)}>
          {busy ? "確かめています…" : key.trim() ? "保存して接続を確認" : "接続を確認"}
        </button>
        {set && (
          <button type="button" className="btn btn-md" onClick={remove} disabled={busy}>
            キーを削除
          </button>
        )}
        {msg && <span className={msg.ok ? "result-ok" : "error-text"}>{msg.text}</span>}
      </div>
    </section>
  );
}

function AnthropicSection() {
  const [set, setSet] = useState<boolean | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<"pending" | "ok" | "failed" | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  // 保存の有無だけで緑の成功表示にしない。モデル情報だけを読み、会議データは送らない。
  const verify = async (current = () => true) => {
    setCheck("pending");
    try {
      const t = await api.testServerAnthropic();
      if (!current()) return;
      setCheck(t.ok ? "ok" : "failed");
      setMsg({ ok: t.ok, text: t.message });
    } catch {
      if (!current()) return;
      setCheck(null);
      setMsg({ ok: false, text: "接続結果を取得できませんでした。もう一度確認してください。" });
    }
  };
  useEffect(() => {
    let alive = true;
    void api.getServerConfig().then(async (config) => {
      if (!alive) return;
      const saved = !!config.anthropicKeySet;
      setSet(saved);
      if (saved) await verify(() => alive);
    }, () => {
      if (alive) setMsg({ ok: false, text: "Claude の設定を読み込めませんでした。ページを開き直してください。" });
    });
    return () => { alive = false; };
  }, []);
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      if (key.trim()) {
        const config = await api.saveServerConfig({ anthropicApiKey: key.trim() });
        setSet(!!config.anthropicKeySet);
        setCheck(null);
        if (!config.anthropicKeySet) {
          setMsg({ ok: false, text: "キーの保存を確認できませんでした。" });
          return;
        }
        setKey("");
      }
      await verify();
    } catch (e) {
      setCheck(null);
      setMsg({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      const config = await api.saveServerConfig({ anthropicApiKey: null });
      setSet(!!config.anthropicKeySet);
      setKey("");
      setCheck(null);
      setMsg(config.anthropicKeySet
        ? { ok: false, text: "キーの削除を確認できませんでした。" }
        : { ok: true, text: "削除しました" });
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };
  const checking = check === "pending";
  return (
    <section aria-labelledby="w-claude" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id="w-claude" className="h2">
        Claude
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        要約、AI による会議名、「Claude に質問」、Mac の日英同時翻訳で使うチーム共通の API キーです。サーバーに保存し、画面に再表示しません。ここでは要約モデルへの接続を確認します。翻訳モデルはMacで同時翻訳を始めるときに確認します。
      </p>
      <label className="field">
        <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
          API キー <span className="badge">{set === null ? "状態未確認" : set ? "保存済み" : "未設定"}</span>
          {set && <span className={check === "ok" ? "badge badge-on" : check === "failed" ? "badge badge-err" : "badge"}>
            {checking ? "接続を確認中" : check === "ok" ? "接続成功" : check === "failed" ? "接続失敗" : "接続未確認"}
          </span>}
        </span>
        <input
          className="input mono"
          type="password"
          autoComplete="off"
          disabled={busy || set === null}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          placeholder={set ? "変えるときだけ入力" : "sk-ant-…"}
        />
      </label>
      <div className="test-row" aria-live="polite">
        <button type="button" className="btn btn-md" onClick={save} disabled={busy || checking || set === null || (!key.trim() && !set)}>
          {busy ? "確かめています…" : key.trim() ? "保存して接続を確認" : "接続を確認"}
        </button>
        {set && (
          <button type="button" className="btn btn-md" onClick={remove} disabled={busy || checking}>
            キーを削除
          </button>
        )}
        {msg && <span className={msg.ok ? "result-ok" : "error-text"}>{msg.text}</span>}
      </div>
    </section>
  );
}

/** 17.17 Google カレンダーと直接つなぐ：Google Cloud の OAuth クライアント（管理者だけ） */
function GoogleSection() {
  const [cfg, setCfg] = useState<{ configured: boolean; clientId: string | null; redirect: string } | null>(null);
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = () =>
    api.getServerConfig().then(
      (c) => setCfg({ configured: !!c.googleConfigured, clientId: c.googleClientId ?? null, redirect: c.googleRedirectUri ?? `${location.origin}/v1/google/callback` }),
      () => setCfg(null),
    );
  useEffect(() => {
    void load();
  }, []);
  if (!cfg) return null;
  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.saveServerConfig({ ...(id.trim() ? { googleClientId: id.trim() } : {}), ...(secret.trim() ? { googleClientSecret: secret.trim() } : {}) });
      setId("");
      setSecret("");
      await load();
      setMsg({ ok: true, text: "保存しました" });
    } catch (e) {
      setMsg({ ok: false, text: `保存できませんでした：${errorMessage(e)}` });
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    try {
      await api.saveServerConfig({ googleClientId: null, googleClientSecret: null });
      await load();
      setMsg({ ok: true, text: "削除しました（つないだアカウントは使えなくなります）" });
    } catch (e) {
      setMsg({ ok: false, text: errorMessage(e) });
    }
  };
  return (
    <section aria-labelledby="w-google" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <h2 id="w-google" className="h2">
        Google カレンダー
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        Google カレンダーと直接つなぐための、Google Cloud の OAuth クライアントです。入れると、各ユーザーが自分の Google アカウント（ドメインはばらばらでよい）をいくつでもつなげ、参加者の招待・Google Meet・出欠まで myrec から扱えます。シークレットはサーバーに保存し、あとから表示されません。
      </p>
      <label className="field">
        Google Cloud に登録するリダイレクト URI
        <input className="input mono" readOnly value={cfg.redirect} onFocus={(e) => e.currentTarget.select()} />
      </label>
      <label className="field">
        <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
          クライアント ID {cfg.configured ? <span className="badge badge-on">設定済み</span> : <span className="badge">未設定</span>}
        </span>
        <input className="input mono" autoComplete="off" value={id} onChange={(e) => setId(e.target.value)} placeholder={cfg.clientId ?? "123456789-xxxx.apps.googleusercontent.com"} />
      </label>
      <label className="field">
        クライアント シークレット
        <input className="input mono" type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={cfg.configured ? "変えるときだけ入力" : "GOCSPX-…"} />
      </label>
      <div className="test-row" aria-live="polite">
        <button type="button" className="btn btn-md" onClick={save} disabled={busy || (!id.trim() && !secret.trim())}>
          {busy ? "保存しています…" : "保存"}
        </button>
        {cfg.configured && (
          <button type="button" className="btn btn-md" onClick={remove} disabled={busy}>
            削除
          </button>
        )}
        {msg && <span className={msg.ok ? "result-ok" : "error-text"}>{msg.text}</span>}
      </div>
    </section>
  );
}
