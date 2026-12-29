// 17.84 メモの保存：打ち終えて 0.8 秒で保存し、失敗したら間をあけて自動でやり直す。
// 保存中に続きを打っても取りこぼさず、画面を離れても（会議中 → 会議のあと、など）保存し終えるまで手放さない。

export type SaveState = "saved" | "dirty" | "saving" | "error";
const WAIT_MS = 800;
const RETRY_MS = [3_000, 10_000, 30_000];

export class NotesSaver {
  state: SaveState = "saved";
  value: string;
  private saved: string;
  private busy = false;
  /** 自動でやり直した回数（人が「いま保存」を押した分や、画面を離れたときの分は数えない） */
  private retries = 0;
  private told = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 自分が保存した文。遅れて届いた古い読み直しで、いまの文を巻き戻さないため */
  private mine: string[] = [];
  private subs = new Set<() => void>();
  private write: (v: string) => Promise<unknown>;
  onError: ((e: unknown) => void) | null = null;

  constructor(value: string, write: (v: string) => Promise<unknown>) {
    this.value = this.saved = value;
    this.write = write;
  }

  subscribe = (f: () => void) => {
    this.subs.add(f);
    return () => void this.subs.delete(f);
  };
  get watched() {
    return this.subs.size > 0;
  }
  private set(s: SaveState) {
    this.state = s;
    [...this.subs].forEach((f) => f());
  }
  private later(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(true), ms);
  }

  edit(v: string) {
    if (v === this.value) return;
    this.value = v;
    this.set("dirty");
    this.later(WAIT_MS);
  }

  /** ほかの端末や読み直しで届いた文。自分が打っている間は取り込まない */
  receive(v: string, reread = false) {
    if (this.state !== "saved" || v === this.value || (reread && this.mine.includes(v))) return;
    this.value = this.saved = v;
    this.set("saved");
  }

  /** いますぐ保存する（待っている分も、失敗した分も） */
  async flush(auto = false): Promise<void> {
    clearTimeout(this.timer);
    if (this.busy) return;
    const v = this.value;
    if (v === this.saved) {
      if (this.state !== "saved") this.set("saved");
      return;
    }
    this.busy = true;
    this.set("saving");
    try {
      await this.write(v);
      this.busy = false;
      this.retries = 0;
      this.told = false;
      this.saved = v;
      this.mine = [...this.mine.slice(-49), v];
      if (this.value === v) this.set("saved");
      else {
        this.set("dirty");
        this.later(WAIT_MS);
      }
    } catch (e) {
      this.busy = false;
      this.later(RETRY_MS[Math.min(this.retries, RETRY_MS.length - 1)]);
      if (auto) this.retries++;
      this.set("error");
      if (!this.told) this.onError?.(e);
      this.told = true;
    }
  }
}

const open = new Map<string, NotesSaver>();

/** 開いているメモの末尾に、まとまった文を足す（AI の下書き・答え）。足した分だけを戻す操作を返す。メモを開いていなければ null */
export function appendNote(id: string, text: string): (() => void) | null {
  const s = open.get(id);
  const add = text.trim();
  if (!s?.watched || !add) return null;
  const before = s.value;
  s.edit(before.trim() ? `${before.replace(/\s+$/, "")}\n\n${add}` : add);
  const after = s.value;
  return () => {
    if (s.value === after) return s.edit(before);
    // そのあとに書き足していたら、足した所だけを抜く
    const i = s.value.lastIndexOf(add);
    if (i >= 0) s.edit((s.value.slice(0, i).replace(/\s+$/, "") + s.value.slice(i + add.length)).replace(/^\n+/, ""));
  };
}

/** 会議のメモの保存係。保存し終えていない分があれば、それを引き継ぐ */
export function notesSaver(id: string, value: string, write: (v: string) => Promise<unknown>): NotesSaver {
  const cur = open.get(id);
  if (cur && (cur.state !== "saved" || cur.watched)) return cur;
  const s = new NotesSaver(value, write);
  open.set(id, s);
  return s;
}
