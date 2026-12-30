import { useEffect, useRef, useState } from "react";
import { api, errorMessage, on } from "../api";
import type { BrowserApp, InputDevice, Settings, SyncStatus, Usage } from "../types";
import { Sparkle } from "../components/Sparkle";
import { AudioCheck } from "../components/AudioCheck";
import { AccountSection } from "../components/AccountSection";
import { SettingsNav } from "../components/SettingsNav";
import { ACCOUNT_CHANGED } from "../components/AccountBadge";
import { ThemeSection } from "../components/ThemeSection";
import { VocabularySection } from "../components/VocabularySection";
import { UpdateSection } from "../components/UpdateSection";
import { DetectSection } from "../components/DetectSection";
import { SpeechmaticsSettings } from "../components/Speechmatics";
import { StorageSection } from "../components/StorageSection";

const RETENTION: { value: string; label: string }[] = [
  { value: "0", label: "会議が終わったら削除する" },
  { value: "7", label: "7日間" },
  { value: "30", label: "30日間" },
  { value: "90", label: "90日間" },
  { value: "null", label: "削除しない" },
];

export function SettingsScreen() {
  const [s, setS] = useState<Settings | null>(null);
  const [inputs, setInputs] = useState<InputDevice[]>([]);
  const [browsers, setBrowsers] = useState<BrowserApp[]>([]);
  const [key, setKey] = useState("");
  const [token, setToken] = useState("");
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // undefined: 読み込み中、null: サーバー未設定、"error": 取得できない
  const [srvTest, setSrvTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [srvTesting, setSrvTesting] = useState(false);
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [dirError, setDirError] = useState<string | null>(null);
  const [usage, setUsage] = useState<Usage | null | undefined | "error">(undefined);
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [syncSaved, setSyncSaved] = useState(false);
  // 変更は自動で保存する（チェックや選択はすぐ、文字の入力は手が止まってから）
  const [dirty, setDirty] = useState(0);
  const saveTimer = useRef<number | undefined>(undefined);
  const latest = useRef<Settings | null>(null);
  latest.current = s;

  useEffect(() => {
    if (!dirty) return;
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(async () => {
      const cur = latest.current;
      if (!cur) return;
      setSaving(true);
      try {
        const saved = await api.saveSettings(cur);
        setSyncSaved(saved.cloudSync);
        setS((v) => (v ? { ...v, openaiKeySet: saved.openaiKeySet, openaiKeyFromServer: saved.openaiKeyFromServer, serverTokenSet: saved.serverTokenSet } : v));
        api.getSyncStatus().then(setSync, () => {});
        setStatus({ ok: true, text: "保存しました" });
      } catch (e) {
        setStatus({ ok: false, text: `保存できませんでした：${errorMessage(e)}` });
      } finally {
        setSaving(false);
      }
    }, 600);
    return () => window.clearTimeout(saveTimer.current);
  }, [dirty]);

  // 起動直後はキーチェーンを後から読むので、読み終わったらキーの有無を取り直す。左下からログアウトしたときも
  useEffect(() => {
    const reload = () =>
      api.getSettings().then(
        (v) =>
          setS((cur) =>
            cur
              ? { ...cur, openaiKeySet: v.openaiKeySet, openaiKeyFromServer: v.openaiKeyFromServer, serverTokenSet: v.serverTokenSet, accountEmail: v.accountEmail, accountName: v.accountName, accountRole: v.accountRole, cloudSync: v.cloudSync, cloudSyncAudio: v.cloudSyncAudio }
              : v,
          ),
        () => {},
      );
    const un = on("settings_changed", reload);
    window.addEventListener(ACCOUNT_CHANGED, reload);
    return () => {
      un();
      window.removeEventListener(ACCOUNT_CHANGED, reload);
    };
  }, []);

  useEffect(() => {
    api.getSyncStatus().then(setSync, () => {});
    return on("sync_state", setSync);
  }, []);

  useEffect(() => {
    api.getSettings().then((v) => {
      setS(v);
      setSyncSaved(v.cloudSync);
    }, (e) => setLoadError(errorMessage(e)));
    api.listInputs().then(setInputs, () => {});
    api.listBrowsers().then(setBrowsers, () => {});
    api.getUsage().then(setUsage, () => setUsage("error"));
  }, []);

  if (loadError) {
    return (
      <div className="page">
        <h1 className="h1">設定</h1>
        <p className="error-text" role="alert">
          設定を読み込めませんでした：{loadError}
        </p>
      </div>
    );
  }
  if (!s) return <p className="empty">読み込んでいます…</p>;

  /** 画面の値を変えて、自動で保存する */
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => {
    setS({ ...s, [k]: v });
    setStatus(null);
    if (k !== "openaiKeySet" && k !== "serverTokenSet") setDirty((d) => d + 1);
  };

  const testOpenai = async () => {
    setTesting(true);
    setTest(null);
    try {
      if (key.trim()) {
        await api.setOpenaiKey(key.trim());
        setKey("");
        set("openaiKeySet", true);
      }
      setTest(await api.testOpenai());
    } catch (e) {
      setTest({ ok: false, message: errorMessage(e) });
    } finally {
      setTesting(false);
    }
  };

  /** 入力中のトークンがあれば先に保存してから確かめる（URL は保存済みのものを使う） */
  const testServer = async () => {
    setSrvTesting(true);
    setSrvTest(null);
    try {
      if (token.trim()) {
        await api.setServerToken(token.trim());
        setToken("");
        set("serverTokenSet", true);
      }
      setSrvTest(await api.testServer());
    } catch (e) {
      setSrvTest({ ok: false, message: errorMessage(e) });
    } finally {
      setSrvTesting(false);
    }
  };

  const openDataDir = async () => {
    setDirError(null);
    try {
      setDataDir(await api.openDataDir());
    } catch (e) {
      setDirError(`開けませんでした：${errorMessage(e)}`);
    }
  };

  const syncNow = async () => {
    try {
      setSync(await api.syncNow());
    } catch (e) {
      setSync((cur) => ({ ...(cur ?? { lastSyncedAt: null, pending: 0, filesAvailable: null }), state: "error", message: errorMessage(e) }));
    }
  };

  const removeKey = async () => {
    try {
      await api.setOpenaiKey(null);
      set("openaiKeySet", false);
      setTest(null);
    } catch (e) {
      setStatus({ ok: false, text: `キーを削除できませんでした：${errorMessage(e)}` });
    }
  };

  const save = async () => {
    setSaving(true);
    setStatus(null);
    try {
      if (key.trim()) await api.setOpenaiKey(key.trim());
      if (token.trim()) await api.setServerToken(token.trim());
      const saved = await api.saveSettings(s);
      setS(saved);
      setSyncSaved(saved.cloudSync);
      api.getSyncStatus().then(setSync, () => {});
      setKey("");
      setToken("");
      setStatus({ ok: true, text: "保存しました" });
    } catch (e) {
      setStatus({ ok: false, text: `保存できませんでした：${errorMessage(e)}` });
    } finally {
      setSaving(false);
    }
  };

  const browserNames = browsers.map((b) => b.name);
  if (s.browser && !browserNames.includes(s.browser)) browserNames.unshift(s.browser);

  return (
    <form
      className="page settings with-nav"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <SettingsNav />
      <h1 className="h1">設定</h1>

      <AccountSection s={s} onChange={(v) => setS(v)} />

      <section aria-labelledby="in-h">
        <h2 id="in-h" className="h2">
          音声の入力
        </h2>
        <label className="field">
          自分のマイク
          <select className="select" value={s.micDeviceUid ?? ""} onChange={(e) => set("micDeviceUid", e.target.value || null)}>
            <option value="">システムの既定{inputs.find((i) => i.default) ? `（${inputs.find((i) => i.default)!.name}）` : ""}</option>
            {inputs.map((i) => (
              <option key={i.uid} value={i.uid}>
                {i.name}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          会議に使うブラウザ
          <select className="select" value={s.browser} onChange={(e) => set("browser", e.target.value)}>
            {browserNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
          <span className="hint">このブラウザの音を取り込みます（別のタブの音も含まれます）。Zoom・Teams・Webex・FaceTime などの会議アプリで会議するときは、選ばなくてもそのアプリの音をいつも一緒に取り込みます。Slack・LINE・Discord などは通話中だけ取り込みます。</span>
          {s.browser === "Safari" && (
            <span className="note small-note">
              Safari の音は他のアプリ（メールなど）と共有のプロセスから出るため、他のアプリの音も入ることがあります。Chrome・Edge・Arc をおすすめします。
            </span>
          )}
        </label>
        <label className="check">
          <input type="checkbox" checked={s.voiceProcessing} onChange={(e) => set("voiceProcessing", e.target.checked)} />
          <span>
            マイクの音声処理（エコー除去）を使う
            <span className="hint" style={{ display: "block" }}>
              スピーカーから出た相手の声を、マイクの音から取り除きます。マイクによっては音が入らなくなることがあります。そのときは自動でオフにして録り直し、お知らせします。
            </span>
          </span>
        </label>
        <p className="note">スピーカーで聞くと、相手の声がマイクにも入り「自分」の発言が崩れます。会議中はイヤホンを使うのがおすすめです。</p>
      </section>

      <AudioCheck />

      <section aria-labelledby="asr-h">
        <h2 id="asr-h" className="h2">
          文字起こし
        </h2>
        <fieldset className="engines">
          <legend>文字起こしのエンジン（開始時に使います）</legend>
          <div className={`engine-opt${s.defaultEngine === "mac" ? " selected" : ""}`}>
            <label className="radio">
              <input type="radio" name="engine" checked={s.defaultEngine === "mac"} onChange={() => set("defaultEngine", "mac")} />
              <span>
                <span className="name">Mac 内蔵</span>
                <span className="desc">無料。音声を外部に送らず、この Mac の中で文字にします。</span>
                <span className="desc">macOS 26 以降では新しい音声認識、それより前は従来の音声認識を自動で使います。</span>
              </span>
            </label>
          </div>
          <div className={`engine-opt${s.defaultEngine === "openai" ? " selected" : ""}`}>
            <label className="radio">
              <input type="radio" name="engine" checked={s.defaultEngine === "openai"} onChange={() => set("defaultEngine", "openai")} />
              <span>
                <span className="name">OpenAI gpt-transcribe</span>
                <span className="desc">60分の会議で約 $0.54（2系統分）。音声を OpenAI に送ります。</span>
              </span>
            </label>
            <div className="key-row">
              <label className="field">
                API キー
                <input
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  value={key}
                  onChange={(e) => {
                    setKey(e.target.value);
                    setTest(null);
                  }}
                  placeholder={s.openaiKeySet ? "設定済み（変えるときだけ入力）" : "sk-…"}
                />
              </label>
              <button type="button" className="btn btn-md" onClick={testOpenai} disabled={testing || (!key.trim() && !s.openaiKeySet)}>
                {testing ? "確認しています…" : "接続を確認"}
              </button>
            </div>
            <div className="key-row" style={{ alignItems: "center", justifyContent: "space-between" }} aria-live="polite">
              <span>
                {test && <span className={test.ok ? "result-ok" : "error-text"}>{test.message}</span>}
                {!test && (
                  <span className="hint">
                    {s.openaiKeyFromServer
                      ? "サーバーに置いたキー（ブラウザ版の設定で入れたもの）を使っています。この Mac で入れると、そちらを使います。"
                      : "キーはこの Mac のキーチェーンに保存します。ブラウザ版の設定でサーバーに入れておけば、どの Mac でも使えます。"}
                  </span>
                )}
              </span>
              {s.openaiKeySet && !s.openaiKeyFromServer && (
                <button type="button" className="btn-link" onClick={removeKey}>
                  キーを削除
                </button>
              )}
            </div>
          </div>
        </fieldset>
        <label className="check">
          <input type="checkbox" checked={s.fallbackToOpenai} onChange={(e) => set("fallbackToOpenai", e.target.checked)} />
          <span>Mac 内蔵が使えないときは、OpenAI に切り替えて続ける</span>
        </label>
        <label className="field">
          言語
          <select className="select" value={s.language} onChange={(e) => set("language", e.target.value as Settings["language"])}>
            <option value="ja-JP">日本語</option>
            <option value="en-US">英語</option>
          </select>
        </label>
      </section>

      <SpeechmaticsSettings key={s.serverTokenSet ? s.accountEmail || "account" : "local"} />

      <DetectSection s={s} set={set} />

      <section aria-labelledby="cal-h">
        <h2 id="cal-h" className="h2">
          カレンダーとショートカット
        </h2>
        <label className="check">
          <input type="checkbox" checked={!!s.calendarEnabled} onChange={(e) => set("calendarEnabled", e.target.checked)} />
          <span>
            カレンダー
            <span className="hint" style={{ display: "block" }}>
              Mac のカレンダーの予定を読み、会議の開始1分前に通知します。予定の題名と会議URLを自動で入れ、ホームの「今日の予定」から始められます。
            </span>
            <span className="hint" style={{ display: "block" }}>
              初めてオンにしたとき、カレンダーへのアクセスの許可を求められます。
            </span>
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={!!s.shortcutsEnabled} onChange={(e) => set("shortcutsEnabled", e.target.checked)} />
          <span>
            ショートカット
            <span className="hint" style={{ display: "block" }}>
              ほかのアプリを使っているときも使えます。
            </span>
            <span className="shortcuts">
              <span>
                <kbd>⌃⌥R</kbd>文字起こしの開始・停止
              </span>
              <span>
                <kbd>⌃⌥B</kbd>ボットを呼ぶ
              </span>
              <span>
                <kbd>⌃⌥M</kbd>記録中の今の場面に印をつける
              </span>
            </span>
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={!!s.launchAtLogin} onChange={(e) => set("launchAtLogin", e.target.checked)} />
          <span>
            ログイン時に起動
            <span className="hint" style={{ display: "block" }}>
              Mac にログインしたとき、myrec を自動で起動します。画面は出さず、メニューバーで待ちます。
            </span>
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={s.autoTitle !== false} onChange={(e) => set("autoTitle", e.target.checked)} />
          <span>
            会議を終えたら AI で会議名を付ける
            <span className="hint" style={{ display: "block" }}>
              字幕と参加者から、「ABC商事｜導入の相談」のように相手とテーマが分かる名前を Claude（Anthropic）が付けます。自分で付けた名前は変えません。会議の「…」→「AI で名前を付け直す」でいつでも付け直せます。
            </span>
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={!!s.autoSummary} onChange={(e) => set("autoSummary", e.target.checked)} />
          <span>
            会議を終えたら要約を作る
            <span className="hint" style={{ display: "block" }}>
              終えた会議の字幕・メモ・印を Claude（Anthropic）に送って、決まったこと・課題・次にやることをまとめます。オフでも、会議の「概要」からいつでも作れます。
            </span>
            <span className="hint" style={{ display: "block" }}>
              Mac 内蔵の音声認識を使っていても、要約のときは字幕の文が外に出ます。サーバーへのログインと、Claude の API キー（ブラウザ版の設定「Claude」で入れる）が要ります。
            </span>
          </span>
        </label>
      </section>

      <section aria-labelledby="bot-h">
        <h2 id="bot-h" className="h2">
          録音ボット
        </h2>
        <div className="row-between">
          <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
            Recall
            {s.serverUrl && s.serverTokenSet ? <span className="badge badge-on">接続設定済み</span> : <span className="badge">未設定</span>}
          </span>
        </div>
        <div className="grid-2">
          <label className="field">
            サーバーの URL
            <input className="input mono" type="url" value={s.serverUrl} onChange={(e) => set("serverUrl", e.target.value)} placeholder="https://…" />
          </label>
          <label className="field">
            端末トークン
            <input
              className="input mono"
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => {
                setToken(e.target.value);
                setStatus(null);
              }}
              placeholder={s.serverTokenSet ? "設定済み（変えるときだけ入力）" : "サーバーで発行したトークン"}
            />
          </label>
        </div>
        <div className="test-row" aria-live="polite">
          <button
            type="button"
            className="btn btn-md"
            onClick={testServer}
            disabled={srvTesting || !s.serverUrl.trim() || (!token.trim() && !s.serverTokenSet)}
          >
            {srvTesting ? "確認しています…" : "接続を確認"}
          </button>
          {srvTest && <span className={srvTest.ok ? "result-ok" : "error-text"}>{srvTest.message}</span>}
        </div>
        <label className="field">
          会議に表示するボット名
          <input className="input" value={s.botName} onChange={(e) => set("botName", e.target.value)} />
        </label>
        <label className="check">
          <input type="checkbox" checked={s.botChatMessage} onChange={(e) => set("botChatMessage", e.target.checked)} />
          <span>入室したとき、会議のチャットに「この会議は myrec で録音されています」と送る</span>
        </label>
        <div className="row-between usage">
          <span className="usage-label">今月の利用量</span>
          <UsageValue usage={usage} />
        </div>
        <p className="hint" style={{ margin: 0 }}>
          ボットは録音だけを行います。文字起こしは上の設定で行い、二重には行いません。
        </p>
      </section>

      <VocabularySection />

      <ThemeSection />

      <UpdateSection auto={s.autoUpdateCheck !== false} onAuto={(v) => set("autoUpdateCheck", v)} />

      <section aria-labelledby="st-h">
        <h2 id="st-h" className="h2">
          保存
        </h2>
        <div className="field">
          保存先
          <span className="test-row">
            <button type="button" className="btn btn-md" onClick={openDataDir}>
              Finder で開く
            </button>
            <span className="mono muted" style={{ fontSize: 13, fontWeight: 400, overflowWrap: "anywhere" }}>
              {dataDir ?? "~/Library/Application Support/jp.myrec.desktop"}
            </span>
          </span>
          {dirError && <span className="error-text">{dirError}</span>}
        </div>
        <label className="field">
          手元の音声を残す期間
          <select
            className="select"
            value={String(s.keepLocalAudioDays)}
            onChange={(e) => set("keepLocalAudioDays", e.target.value === "null" ? null : Number(e.target.value))}
          >
            {RETENTION.map((r) => (
              <option key={r.value} value={r.value}>
                {r.label}
              </option>
            ))}
          </select>
          <span className="hint">字幕とボットの録音は、この期間が過ぎても残ります。</span>
        </label>
      </section>

      {s.serverTokenSet && <StorageSection />}

      <section aria-labelledby="sync-h">
        <h2 id="sync-h" className="h2">
          クラウド同期
        </h2>
        <label className="check">
          <input type="checkbox" checked={s.cloudSync} onChange={(e) => set("cloudSync", e.target.checked)} />
          <span>
            会議と字幕の控えをクラウドに置き、ほかの Mac と同期する
            <span className="hint" style={{ display: "block" }}>録音ボットと同じサーバー（Cloudflare）を使います。手元の保存はこれまでどおりで、ネットがなくても使えます。</span>
          </span>
        </label>
        <label className="check">
          <input type="checkbox" checked={s.cloudSyncAudio} disabled={!s.cloudSync} onChange={(e) => set("cloudSyncAudio", e.target.checked)} />
          <span>
            音声ファイルもクラウドに置く
            <span className="hint" style={{ display: "block" }}>ほかの Mac では、会議を開いたときに音声を取ってきます。置き場は「録画の保存先」で選べます（Cloudflare か Google ドライブ）。</span>
          </span>
        </label>
        {s.cloudSync && !(s.serverUrl.trim() && (s.serverTokenSet || token.trim())) && (
          <p className="error-text" style={{ margin: 0 }}>
            上の「録音ボット」でサーバーの URL と端末トークンを入れてください。
          </p>
        )}
        <div className="row-between usage" aria-live="polite">
          <span className="usage-label">状態</span>
          <SyncLine sync={sync} enabled={syncSaved} />
        </div>
        <div className="test-row">
          <button type="button" className="btn btn-md" onClick={syncNow} disabled={!syncSaved || sync?.state === "syncing"}>
            {sync?.state === "syncing" ? "同期しています…" : "今すぐ同期"}
          </button>
        </div>
      </section>

      <div className="save-bar">
        {(key.trim() || token.trim()) && (
          <button type="submit" className="btn btn-primary" disabled={saving}>
            <Sparkle />
            {saving ? "保存しています…" : key.trim() && token.trim() ? "キーとトークンを保存" : key.trim() ? "API キーを保存" : "端末トークンを保存"}
          </button>
        )}
        <span role="status" aria-live="polite">
          {saving ? (
            <span className="muted">保存しています…</span>
          ) : status ? (
            <span className={status.ok ? "result-ok" : "error-text"}>{status.ok ? "✓ " : ""}{status.text}</span>
          ) : (
            <span className="muted small">変更は自動で保存されます。</span>
          )}
        </span>
      </div>
    </form>
  );
}

function UsageValue({ usage }: { usage: Usage | null | undefined | "error" }) {
  if (usage === undefined) return <span className="muted small">読み込んでいます…</span>;
  if (usage === "error") return <span className="muted small">取得できませんでした</span>;
  if (usage === null) return <span className="badge">サーバー未設定</span>;
  const { botMinutes: used, limitMinutes: limit } = usage;
  const ratio = limit ? Math.min(1, used / limit) : 0;
  return (
    <span className="usage-value">
      <span>
        録音ボット <span className="mono">{used}分</span> / {limit != null ? <>上限 <span className="mono">{limit}分</span></> : "上限なし"}
      </span>
      {limit != null && limit > 0 && (
        <span
          className={`usage-bar${ratio >= 0.9 ? " near" : ""}`}
          role="meter"
          aria-label="今月の利用量"
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={used}
        >
          <span style={{ width: `${ratio * 100}%` }} />
        </span>
      )}
    </span>
  );
}

function ago(iso: string): string {
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (sec < 60) return "たった今";
  if (sec < 3600) return `${Math.floor(sec / 60)}分前`;
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function SyncLine({ sync, enabled }: { sync: SyncStatus | null; enabled: boolean }) {
  if (!enabled || !sync || sync.state === "off") return <span className="badge">オフ</span>;
  if (sync.state === "syncing") return <span className="badge badge-on">同期しています…</span>;
  if (sync.state === "error")
    return (
      <span className="usage-value">
        <span className="error-text">{sync.message ?? "同期できませんでした"}</span>
      </span>
    );
  return (
    <span className="usage-value">
      <span>
        <span className="badge badge-on">同期済み</span> {sync.lastSyncedAt ? ago(sync.lastSyncedAt) : "まだ同期していません"}
        {sync.pending > 0 && <span className="muted small">（未送信 {sync.pending}件）</span>}
      </span>
      {sync.message && <span className="muted small">{sync.message}</span>}
    </span>
  );
}
