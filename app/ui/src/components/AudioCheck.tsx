// 音声の確認（CONTRACTS.md 10章）：許可の状態と、マイク・ブラウザの音のテスト。話した内容が文字になるかも確かめる。
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, isWeb, on } from "../api";
import type { Permissions, PermState } from "../types";

const LABEL: Record<string, string> = {
  granted: "許可済み",
  denied: "許可されていません",
  restricted: "制限されています",
  undetermined: "まだ確認していません",
  prompt: "まだ確認していません",
  not_needed: "不要",
  test: "テストで確認",
  unknown: "確認できません",
};

function PermRow({ name, desc, state, onRequest, onOpen }: { name: string; desc: string; state?: PermState; onRequest?: () => void; onOpen?: () => void }) {
  if (!state || state === "not_needed") return null;
  const ok = state === "granted";
  const bad = state === "denied" || state === "restricted";
  return (
    <div className="perm-row">
      <span className={`perm-dot${ok ? " ok" : bad ? " bad" : ""}`} aria-hidden="true" />
      <span className="perm-name">
        <b>{name}</b>
        <span className="muted small">{desc}</span>
      </span>
      <span className={`perm-state${bad ? " error-text" : ok ? "" : " muted"}`}>{LABEL[state] ?? state}</span>
      {state === "undetermined" && onRequest && (
        <button type="button" className="btn btn-sm" onClick={onRequest}>
          許可する
        </button>
      )}
      {bad && onOpen && (
        <button type="button" className="btn btn-sm" onClick={onOpen}>
          システム設定を開く
        </button>
      )}
    </div>
  );
}

function Meter({ label, value, state }: { label: string; value: number; state?: string }) {
  const v = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <div className="ac-meter">
      <span className="ac-meter-label">{label}</span>
      {state === "failed" ? (
        <span className="error-text small">取り込めません</span>
      ) : (
        <span className="ac-bar" role="meter" aria-label={`${label}の音量`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={v}>
          <i style={{ width: `${v}%` }} />
        </span>
      )}
    </div>
  );
}

export function AudioCheck() {
  const [perm, setPerm] = useState<Permissions | null>(null);
  const [running, setRunning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [lv, setLv] = useState({ mic: 0, browser: 0 });
  const [tracks, setTracks] = useState<Record<string, { state: string; detail: string | null }>>({});
  const [texts, setTexts] = useState<string[]>([]);
  const [result, setResult] = useState<{ mic: number; browser: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const runningRef = useRef(false);

  const load = () => api.permissions().then(setPerm, () => setPerm({ error: "確認できませんでした" }));
  useEffect(() => {
    load();
    const uns = [
      on("audio_test", (e) => setLv(e)),
      on("audio_test_track", (e) => setTracks((t) => ({ ...t, [e.track]: { state: e.state, detail: e.detail } }))),
      on("audio_test_text", (e) => setTexts((l) => [...l.slice(-5), e.text])),
    ];
    return () => {
      uns.forEach((u) => u());
      if (runningRef.current) void api.stopAudioTest();
    };
  }, []);

  const start = async () => {
    setBusy(true);
    setErr(null);
    setResult(null);
    setTexts([]);
    setTracks({});
    try {
      await api.startAudioTest();
      setRunning(true);
      runningRef.current = true;
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
      load();
    }
  };
  const stop = async () => {
    setBusy(true);
    try {
      setResult(await api.stopAudioTest());
    } finally {
      setRunning(false);
      runningRef.current = false;
      setLv({ mic: 0, browser: 0 });
      setBusy(false);
      load();
    }
  };
  const transcribe = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.audioTestTranscribe();
      setTexts((l) => [...l.slice(-5), r.text || "（何も聞き取れませんでした）"]);
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const request = async (kind: "mic" | "speech") => {
    try {
      setPerm(await api.requestPermission(kind));
    } catch (e) {
      setErr(errorMessage(e));
    }
  };

  const micOk = result ? result.mic > 0.05 : null;
  useEffect(() => {
    if (micOk) {
      try {
        localStorage.setItem("myrec.audioChecked", "1");
      } catch {
        /* */
      }
    }
  }, [micOk]);
  const browserOk = result ? result.browser > 0.02 : null;

  return (
    <section aria-labelledby="ac-h" className="ac">
      <h2 id="ac-h" className="h2">
        音声の確認
      </h2>
      <p className="hint" style={{ margin: 0 }}>
        会議の前に、許可と音の入り方を確かめられます。録音は保存しません。
      </p>

      {perm?.error ? (
        <p className="error-text" style={{ margin: 0 }}>{perm.error}</p>
      ) : (
        <div className="card perm-list">
          <PermRow name="マイク" desc="自分の声を取り込みます" state={perm?.mic} onRequest={() => void request("mic")} onOpen={isWeb ? undefined : () => void api.openPrivacy("mic")} />
          <PermRow name="音声認識" desc="Mac 内蔵の文字起こしに使います" state={perm?.speech} onRequest={() => void request("speech")} onOpen={() => void api.openPrivacy("speech")} />
          <PermRow
            name={isWeb ? "タブの音" : "システムオーディオ録音"}
            desc={isWeb ? "テストを始めると、共有するタブを選ぶ画面が出ます" : "会議のブラウザの音を取り込みます（画面は保存しません）"}
            state={perm?.systemAudio}
            onOpen={isWeb ? undefined : () => void api.openPrivacy("audio")}
          />
        </div>
      )}

      <div className="card ac-test">
        <div className="ac-meters">
          <Meter label="自分（マイク）" value={lv.mic} state={tracks.mic?.state} />
          <Meter label={isWeb ? "ブラウザ（共有したタブ）" : "ブラウザの音"} value={lv.browser} state={tracks.browser?.state} />
        </div>
        <p className="hint" style={{ margin: 0 }}>
          {running
            ? isWeb
              ? "マイクに向かって話してください。話すと下に文字が出ます。共有したタブで動画などを流すと、ブラウザのメーターが動きます。"
              : "マイクに向かって話してください。ブラウザで動画などを流すと、ブラウザのメーターが動きます。"
            : isWeb
              ? "「テストを始める」を押すと、マイクと共有したタブの音を取り込み始めます。"
              : "先にブラウザで動画などの音を流しておき、それから「テストを始める」を押してください。マイクとブラウザの音を両方確かめます。"}
        </p>
        <div className="test-row">
          {running ? (
            <button type="button" className="btn btn-md" onClick={() => void stop()} disabled={busy}>
              テストを止める
            </button>
          ) : (
            <button type="button" className="btn btn-md btn-primary" onClick={() => void start()} disabled={busy}>
              テストを始める
            </button>
          )}
          {running && !isWeb && (
            <button type="button" className="btn btn-md" onClick={() => void transcribe()} disabled={busy}>
              {busy ? "文字にしています…" : "話した内容を文字にしてみる"}
            </button>
          )}
        </div>
        {!isWeb && (
          <p className="hint" style={{ margin: 0 }}>
            スピーカーで聞くと相手の声がマイクにも入るので、イヤホンを使うのがおすすめです。
          </p>
        )}
        {texts.length > 0 && (
          <div className="ac-texts" aria-live="polite">
            {texts.map((t, i) => (
              <p key={i}>「{t}」</p>
            ))}
          </div>
        )}
        {Object.entries(tracks)
          .filter(([, t]) => t.state === "failed")
          .map(([k, t]) => (
            <p key={k} className="error-text small" style={{ margin: 0 }}>
              {k === "mic" ? "マイク" : "ブラウザの音"}：{t.detail ?? "取り込めませんでした"}
            </p>
          ))}
        {result && (
          <div className="ac-result">
            <p className={micOk ? "result-ok" : "error-text"}>{micOk ? "✓ マイクの音が入っていました。" : "× マイクの音が入っていませんでした。マイクの許可と、設定の「自分のマイク」を確かめてください。"}</p>
            <p className={browserOk ? "result-ok" : "muted"}>
              {browserOk
                ? "✓ ブラウザの音が入っていました。"
                : isWeb
                  ? "ブラウザの音は入っていませんでした。タブを共有するとき「タブの音声も共有する」をオンにし、そのタブで音を流してください。"
                  : "ブラウザの音は入っていませんでした。テスト中にブラウザで音が鳴っていなかった可能性があります。ブラウザで音を流しながらもう一度試し、それでも入らなければ「システムオーディオ録音」の許可と、設定の「会議に使うブラウザ」を確かめてください。"}
            </p>
          </div>
        )}
        {err && (
          <p className="error-text" role="alert" style={{ margin: 0 }}>
            {err}
          </p>
        )}
      </div>
    </section>
  );
}
