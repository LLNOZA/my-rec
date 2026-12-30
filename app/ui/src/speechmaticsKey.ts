import type { SpeechmaticsStatus } from "./types";

// 認証テストの結果だけが変わっても、編集中のキーの変更とは扱わない。
export function keyRevision(s: SpeechmaticsStatus) {
  return JSON.stringify([s.scope, s.configured, s.updatedAt]);
}

export function keyLocation(s: SpeechmaticsStatus) {
  return s.scope === "account"
    ? "同じ myrec アカウントのブラウザ版と Mac で同期します。他のメンバーには共有されません。"
    : "この Mac のキーチェーンだけに保存します。ログイン後、アカウントにコピーできます。";
}

export function canImportKey(s: SpeechmaticsStatus) {
  return s.scope === "account" && !s.configured && s.hasLocal && !s.syncError;
}

export function verificationLabel(verified: boolean | null) {
  return verified === true ? "認証OK" : verified === false ? "認証を確認できませんでした" : "認証未確認";
}
