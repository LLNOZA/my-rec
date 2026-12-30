import type { CalendarEvent, EventPrepData } from "./types";

export type PrepSaveState = "saved" | "saving" | "dirty" | "failed";

/** 17.37 予定の議題・前提の鍵（探す順と、書く先）。繰り返しの予定は回ごと、ほかは予定の共通 ID ごと */
export function prepKeys(e: Pick<CalendarEvent, "id" | "start" | "uid" | "recurring">): { read: string[]; write: string } {
  const minute = /^\d{4}-\d{2}-\d{2}$/.test(e.start) ? `${e.start}T00:00` : new Date(e.start).toISOString().slice(0, 16);
  const recurring = e.recurring ?? (/@/.test(e.id) && !e.id.startsWith("g:"));
  if (!e.uid) return { read: [`id:${e.id}`], write: `id:${e.id}` };
  return { read: [`${e.uid}|${minute}`, e.uid, `id:${e.id}`], write: recurring ? `${e.uid}|${minute}` : e.uid };
}

// 同じ予定への書き込みだけ直列化する。閉じてすぐ開いたときも、直前の保存を待つ。
const writes = new Map<string, Promise<void>>();

export function writePrep<T>(key: string, run: () => Promise<T>): Promise<T> {
  const result = (writes.get(key) ?? Promise.resolve()).then(run);
  const done = result.then(() => {}, () => {});
  writes.set(key, done);
  void done.then(() => { if (writes.get(key) === done) writes.delete(key); });
  return result;
}

export async function loadEventPrep(keys: ReturnType<typeof prepKeys>, read: () => Promise<EventPrepData>) {
  await Promise.all(keys.read.map((key) => writes.get(key)));
  const data = await read();
  if (typeof data.agenda !== "string" || typeof data.premises !== "string" || (data.key && !keys.read.includes(data.key))) {
    throw new Error("予定の議題・前提を確認できませんでした");
  }
  // 既存の記録はその鍵を維持。空の応答は最初の検索候補を返すので、書き込み用の鍵を使う。
  const key = data.updatedAt && data.key ? data.key : keys.write;
  return { ...data, key, files: data.files ?? [] };
}

export function createPrepSave(state: (s: PrepSaveState) => void, failed: (e: unknown) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: { key: string; save: () => Promise<unknown> } | undefined;
  let version = 0;
  function flush() {
    if (!pending) return;
    clearTimeout(timer);
    const { key, save } = pending;
    pending = undefined;
    const current = version;
    state("saving");
    void writePrep(key, save).then(
      () => { if (current === version) state("saved"); },
      (err) => {
        if (current !== version) return;
        state("failed");
        failed(err);
      },
    );
  }
  return {
    push(key: string, save: () => Promise<unknown>) {
      clearTimeout(timer);
      ++version;
      pending = { key, save };
      state("dirty");
      timer = setTimeout(flush, 700);
    },
    flush,
  };
}
