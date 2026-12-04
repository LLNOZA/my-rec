// ブラウザ版のトークンの置き場（17.45）。web.ts は大きいので、ここだけを Mac アプリと分け合う
const TOKEN_KEY = "myrec.webToken";
let memToken: string | null = null;

export function getWebToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}
export function setWebToken(t: string | null) {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* 保存できない環境：このタブの間だけ */
  }
  memToken = t;
}
/** 今のトークン（ユーザー管理の画面などが直接サーバーを呼ぶとき） */
export const currentWebToken = () => memToken ?? getWebToken();
