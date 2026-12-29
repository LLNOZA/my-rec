import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "../api";
import { changeTodos, type Digest, type DigestWrite, type Todo } from "../digest";
import type { MeetingExtra } from "../types";
import { toast } from "./Toast";

const pick = (e: MeetingExtra): Digest => ({ minutes: e.minutes ?? null, summaryData: e.summaryData ?? null, summary: e.summary ?? null });

/** 要約・議事メモ・次にやること（17.85）。押したらすぐ画面に出し、書き込みは 1 件ずつ順に送る。失敗したら元に戻して知らせる */
export function useDigest(meetingId: string, extra: MeetingExtra, reload: () => void) {
  const [value, setValue] = useState<Digest>(() => pick(extra));
  const cur = useRef(value);
  const busy = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const put = useCallback((d: Digest) => {
    cur.current = d;
    setValue(d);
  }, []);
  // 書き込みの途中に届いた読み直しは、古いことがあるので採らない（終わったら読み直す）
  useEffect(() => {
    if (!busy.current) put(pick(extra));
  }, [extra, put]);
  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  return useMemo(() => {
    const save = async (next: Digest, writes: DigestWrite[]): Promise<boolean> => {
      const before = cur.current;
      put(next);
      busy.current++;
      const run = chain.current.then(async () => {
        for (const [k, v] of writes) await api.setMeetingExtra(meetingId, k, v);
      });
      chain.current = run.catch(() => {});
      try {
        await run;
        return true;
      } catch (e) {
        if (cur.current === next) put(before);
        toast(`保存できませんでした：${errorMessage(e)}`);
        return false;
      } finally {
        if (--busy.current === 0) reloadRef.current();
      }
    };
    return {
      value,
      /** いまの中身（描き直しを待たない） */
      now: () => cur.current,
      save,
      todos: (change: (l: Todo[]) => Todo[]) => {
        const { next, writes } = changeTodos(cur.current, change, new Date().toISOString());
        return save(next, writes);
      },
      /** サーバーが作ったものを受け取る（保存はサーバー・コアが済ませている） */
      receive: (d: Partial<Digest>) => put({ ...cur.current, ...d }),
    };
  }, [value, meetingId, put]);
}
export type DigestStore = ReturnType<typeof useDigest>;
