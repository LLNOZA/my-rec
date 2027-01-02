import type { CalendarEvent, EventPrepData, MeetingPrep, PrepFile } from "./types";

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

// 入力から 700ms 待っている保存。記録の開始・会議の終了の前に、まとめて送る
const waiting = new Set<() => void>();

/** 書きかけの議題・前提を保存し、終わるのを待つ。何もなければすぐ返り、通信が遅くても ms で返る（録音の開始を止めない） */
export async function settlePreps(ms = 1500): Promise<void> {
  for (const flush of [...waiting]) flush();
  if (!writes.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(writes.values()), new Promise<void>((done) => { timer = setTimeout(done, ms); })]);
  clearTimeout(timer);
}

type PrepValue = MeetingPrep & { files?: PrepFile[] };
const joinText = (copied: string, own: string) => {
  if (!own.trim()) return copied;
  return !copied.trim() || own.includes(copied) ? own : `${copied}\n${own}`;
};
/** 予定の議題・前提・資料を、会議に書いてある分を消さずに足す（core/prep.rs の merge_prep と同じ） */
export function mergePrep(own: Partial<PrepValue> | null | undefined, copied: Partial<PrepValue>) {
  const files = own?.files ?? [];
  return {
    agenda: joinText(copied.agenda ?? "", own?.agenda ?? ""),
    premises: joinText(copied.premises ?? "", own?.premises ?? ""),
    files: [...files, ...(copied.files ?? []).filter((f) => !files.some((x) => x.id === f.id))],
  };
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
    waiting.delete(flush);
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
      waiting.add(flush);
      timer = setTimeout(flush, 700);
    },
    flush,
  };
}
