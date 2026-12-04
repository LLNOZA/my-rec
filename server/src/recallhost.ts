// Recall のつなぎ先を、環境変数と画面の設定から決める（Node 版・Cloudflare 版で共通）。
import { configView, recallSettings, saveConfig, type ConfigInput } from "./appconfig.ts";
import { LiveRecallAdapter } from "./recall.ts";
import type { RouterDeps } from "./router.ts";
import type { BotService } from "./service.ts";
import type { SqlDb } from "./sql.ts";
import type { RecallAdapter } from "./types.ts";
import { RecallError } from "./types.ts";

export interface RecallEnv {
  mode: "live" | "mock";
  apiKey?: string | null;
  webhookSecret?: string | null;
  region?: string | null;
}

const NO_KEY = "サーバーに Recall の API キーが設定されていません。ブラウザ版の設定画面「Recall」で入れてください";

/** キーがないときの代わり：何を呼んでも断る */
function noKeyAdapter(): RecallAdapter {
  const no = async (): Promise<never> => {
    throw new Error(NO_KEY);
  };
  return { createBot: no, leaveCall: no, getAudioUrl: no, fetchAudio: no, deleteMedia: no };
}

/**
 * 今の設定でアダプターを作り、service と deps に反映する。mock モードでは何もしない（mockAdapter をそのまま使う）。
 * deps.config を設定して返す。
 */
export function attachRecallConfig(o: { db: SqlDb; env: RecallEnv; service: BotService; deps: RouterDeps; now: () => number }) {
  const { db, env, service, deps } = o;
  const apply = () => {
    const s = recallSettings(db, env);
    deps.webhookSecret = s.webhookSecret;
    if (env.mode === "mock") return;
    if (s.apiKey) {
      service.setAdapter(new LiveRecallAdapter({ region: s.region, apiKey: s.apiKey }));
      deps.botsDisabledReason = null;
    } else {
      service.setAdapter(noKeyAdapter());
      deps.botsDisabledReason = NO_KEY;
    }
  };
  deps.webhookSecretNow = () => recallSettings(db, env).webhookSecret;
  deps.config = {
    view: (baseUrl) => configView(db, env, baseUrl, env.mode),
    async save(input: ConfigInput) {
      const err = saveConfig(db, input, new Date(o.now()).toISOString());
      if (!err) apply();
      return err;
    },
    async test() {
      if (env.mode === "mock") return { ok: true, message: "模擬モードです（Recall にはつなぎません）" };
      const s = recallSettings(db, env);
      if (!s.apiKey) return { ok: false, message: "API キーが入っていません" };
      try {
        await new LiveRecallAdapter({ region: s.region, apiKey: s.apiKey }).check();
      } catch (e) {
        if (e instanceof RecallError && (e.status === 401 || e.status === 403)) return { ok: false, message: `API キーが正しくないか、リージョン（${s.region}）が違います` };
        if (e instanceof RecallError) return { ok: false, message: `Recall が ${e.status} を返しました` };
        return { ok: false, message: `Recall につながりませんでした（${e instanceof Error ? e.message : String(e)}）` };
      }
      if (!s.webhookSecret) return { ok: true, message: "API キーは使えます。Webhook のシークレットがまだなので、ボットの状態が届きません" };
      return { ok: true, message: `Recall につながりました（${s.region}）` };
    },
  };
  apply();
}
