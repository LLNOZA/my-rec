// 使い方: npm run issue-token -- <名前>
// 新しい端末トークンを表示する。DB にはハッシュだけを保存する（平文はここでしか見られない）。
import { loadConfig } from "../src/config.ts";
import { issueToken, openDb } from "../src/db.ts";

const name = process.argv.slice(2).join(" ").trim();
if (!name) {
  console.error("使い方: npm run issue-token -- <名前>");
  process.exit(1);
}
const db = openDb(loadConfig().databasePath);
const { token } = issueToken(db, name);
db.close();
console.log(token);
