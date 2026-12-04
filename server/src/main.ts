import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const config = loadConfig();
if (config.recallMode === "live" && !config.recallWebhookSecret) {
  console.error("RECALL_MODE=live には RECALL_WEBHOOK_SECRET が必要です（Recall の管理画面の whsec_ で始まる値）");
  process.exit(1);
}
const app = createApp({ config });
const port = await app.listen();
console.log(`myrec bot server: http://localhost:${port}  mode=${config.recallMode} db=${config.databasePath}`);
if (config.recallMode === "live") {
  const base = config.publicBaseUrl ?? "(PUBLIC_BASE_URL 未設定)";
  console.log(`Recall の管理画面（${config.recallRegion}）に登録する Webhook URL: ${base}/webhooks/recall`);
}
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => { void app.close().then(() => process.exit(0)); });
}
