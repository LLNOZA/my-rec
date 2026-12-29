// 17.85 要約・議事メモを作り直しても、利用者が触った「次にやること」（完了・直した文・自分で足したもの）を残す。
// 端末は、触った宿題を keepTodos に入れて送るだけ（Mac・ブラウザ版・iPhone で同じ結果になるように、合わせるのはここ）。

type Kept = { text: string; owner: string | null; due: string | null; ms: number | null; done?: true; touched: true };
const str = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const key = (s: string) => s.normalize("NFKC").replace(/[\s。、.,]/g, "").toLowerCase();

export function parseKeptTodos(body: unknown): Kept[] {
  const l = (body as { keepTodos?: unknown } | null)?.keepTodos;
  return (Array.isArray(l) ? l : [])
    .filter((t) => t && t.touched === true && str(t.text, 500))
    .slice(0, 100)
    .map((t) => ({
      text: str(t.text, 500),
      owner: str(t.owner, 60) || null,
      due: str(t.due, 60) || null,
      ms: Number.isFinite(t.ms) ? t.ms : null,
      ...(t.done === true ? { done: true as const } : {}),
      touched: true as const,
    }));
}

/** 触った宿題を先に、作り直した宿題のうち同じ文でないものをその後に */
export function withKeptTodos<T extends { text: string }>(kept: Kept[], next: T[], as: (t: Kept) => T): T[] {
  const have = new Set(kept.map((t) => key(t.text)));
  return [...kept.map(as), ...next.filter((t) => !have.has(key(t.text)))];
}
