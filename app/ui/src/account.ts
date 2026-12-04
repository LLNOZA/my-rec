// 13章 ユーザー管理（ブラウザ版だけ）。サーバーを直接呼ぶ。
import type { AccountUser } from "./types";
import { currentWebToken } from "./webAuth";

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let r: Response;
  try {
    r = await fetch(path, {
      method,
      headers: { Authorization: `Bearer ${currentWebToken() ?? ""}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("サーバーにつながりません");
  }
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error(data?.message ?? `サーバー ${r.status}`);
  return data as T;
}

export interface McpToken {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** 17.38 書き込みも許す */
  write?: boolean;
}

/** 17.38 ほかの AI が書いたことの記録 */
export interface McpWrite {
  id: string;
  tool: string;
  target: string;
  detail: string;
  at: string;
  tokenName: string | null;
}

export const account = {
  listMcpTokens: () => call<{ tokens: McpToken[] }>("GET", "/v1/mcp-tokens").then((r) => r.tokens),
  createMcpToken: (name: string, write = false) => call<{ id: string; name: string; token: string; url: string; write?: boolean }>("POST", "/v1/mcp-tokens", { name, write }),
  listMcpWrites: () => call<{ writes: McpWrite[] }>("GET", "/v1/mcp-writes").then((r) => r.writes),
  revokeMcpToken: (id: string) => call<{ ok: true }>("DELETE", `/v1/mcp-tokens/${encodeURIComponent(id)}`),
  me: () => call<{ user: AccountUser }>("GET", "/v1/me").then((r) => r.user),
  changePassword: (current: string, next: string) => call<{ ok: true }>("POST", "/v1/me/password", { current, next }),
  listUsers: () => call<{ users: AccountUser[] }>("GET", "/v1/users").then((r) => r.users),
  createUser: (u: { email: string; name: string; password: string; role: "admin" | "member" }) => call<{ user: AccountUser }>("POST", "/v1/users", u).then((r) => r.user),
  updateUser: (id: string, patch: Partial<{ name: string; email: string; role: "admin" | "member"; password: string; disabled: boolean }>) =>
    call<{ user: AccountUser }>("PATCH", `/v1/users/${encodeURIComponent(id)}`, patch).then((r) => r.user),
};
