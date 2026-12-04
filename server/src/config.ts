export interface Config {
  port: number;
  databasePath: string;
  /** 音声の同期に使うフォルダ。null なら音声の同期は使えない。 */
  filesDir: string | null;
  recallApiKey: string | null;
  recallRegion: string;
  /** RECALL_REGION を明示したか（したら画面からは変えられない） */
  recallRegionFixed: boolean;
  recallWebhookSecret: string | null;
  recallMode: "live" | "mock";
  publicBaseUrl: string | null;
  /** ブラウザ版のログイン用パスワード */
  loginPassword: string | null;
  /** 以前の管理者を、このメールのアカウントにする */
  adminEmail: string | null;
  monthlyLimitMinutes: number | null;
  /** 入室待ちの打ち切り（既定 15 分）。 */
  waitingTimeoutMs: number;
  /** 打ち切りなどを確かめる間隔。 */
  sweepIntervalMs: number;
  /** 模擬モード：状態を1段進める間隔。 */
  mockStepMs: number;
  /** 模擬モード：録音を始めてから自動で会議が終わるまで（0 なら退出まで続ける）。 */
  mockAutoEndMs: number;
}

function num(v: string | undefined, def: number | null): number | null {
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`数値ではありません: ${v}`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = (env.RECALL_MODE ?? "live").toLowerCase();
  if (mode !== "live" && mode !== "mock") throw new Error(`RECALL_MODE は live か mock です: ${mode}`);
  return {
    port: num(env.PORT, 8787)!,
    databasePath: env.DATABASE_PATH || "./data/myrec-server.sqlite",
    filesDir: env.FILES_DIR === "off" ? null : env.FILES_DIR || "./data/files",
    recallApiKey: env.RECALL_API_KEY || null,
    recallRegion: env.RECALL_REGION || "us-west-2",
    recallRegionFixed: !!env.RECALL_REGION,
    recallWebhookSecret: env.RECALL_WEBHOOK_SECRET || null,
    recallMode: mode,
    publicBaseUrl: env.PUBLIC_BASE_URL || null,
    loginPassword: env.LOGIN_PASSWORD || null,
    adminEmail: env.ADMIN_EMAIL || null,
    monthlyLimitMinutes: num(env.MONTHLY_LIMIT_MINUTES, null),
    waitingTimeoutMs: num(env.WAITING_TIMEOUT_SEC, 900)! * 1000,
    sweepIntervalMs: num(env.SWEEP_INTERVAL_MS, 15000)!,
    mockStepMs: num(env.MOCK_STEP_MS, 2000)!,
    mockAutoEndMs: num(env.MOCK_AUTO_END_SEC, 60)! * 1000,
  };
}
