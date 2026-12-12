/** One start per UI, with navigation tied to the screen that requested it. */
export function createStartNavigation(env: {
  current: () => string;
  listen: (changed: (destination?: string) => void) => () => void;
  open: (id: string) => void;
  now?: () => number;
}) {
  let pending: Promise<unknown> | null = null;
  let waiting: (() => boolean) | null = null;
  let completed: { id: string; until: number } | null = null;
  const now = env.now ?? Date.now;
  return {
    acceptsNotification: (id?: string) => {
      if (waiting) return waiting();
      if (completed && now() >= completed.until) completed = null;
      return !completed || completed.id !== id;
    },
    run<T extends { id: string } | null>(start: () => Promise<T>): Promise<T> {
      if (pending) return pending as Promise<T>;
      completed = null;
      const origin = env.current();
      let moved = false;
      const check = (destination = env.current()) => { if (destination !== origin) moved = true; };
      const unlisten = env.listen(check);
      waiting = () => { check(); return !moved; };
      const task = Promise.resolve().then(start).then((meeting) => {
        if (meeting) {
          completed = { id: meeting.id, until: now() + 3000 };
          if (waiting?.()) env.open(meeting.id);
        }
        return meeting;
      }).finally(() => {
        unlisten();
        pending = null;
        waiting = null;
      });
      pending = task;
      return task;
    },
  };
}
