// 録音中に音が入っていないことに気づく（CONTRACTS.md 17.1。Mac は core/src/silence.rs）。
// ブラウザ版は 0.1 秒ごとの音量（0〜1）で見る。

export type SilenceAlert = "mic_zero" | "all_quiet";

/** マイクの音量が 0 のまま、これだけ続いたら知らせる */
export const MIC_ZERO_MS = 15_000;
/** どの系統も小さいまま、これだけ続いたら知らせる */
export const ALL_QUIET_MS = 90_000;
/** 音量（rms×4）がこれより小さければ「入っていない」 */
export const QUIET_LEVEL = 0.024;
/** 音量がこれだけ届かなかったら（タブを閉じた・スリープなど）、数え直す */
const RESET_MS = 5_000;

export class SilenceWatch {
  private last: number | null = null;
  private loud = 0;
  private micNonzero = 0;
  private on: Record<SilenceAlert, boolean> = { mic_zero: false, all_quiet: false };

  /** 音量を1つ見る。状態が変わった知らせを [種類, 出すなら true] で返す */
  push(now: number, mic: number, browser: number): [SilenceAlert, boolean][] {
    if (this.last === null || now - this.last > RESET_MS) {
      this.loud = now;
      this.micNonzero = now;
    }
    this.last = now;
    if (mic >= QUIET_LEVEL || browser >= QUIET_LEVEL) this.loud = now;
    if (mic > 0) this.micNonzero = now;
    const out: [SilenceAlert, boolean][] = [];
    const next: Record<SilenceAlert, boolean> = { mic_zero: now - this.micNonzero >= MIC_ZERO_MS, all_quiet: now - this.loud >= ALL_QUIET_MS };
    for (const k of ["mic_zero", "all_quiet"] as const) {
      if (next[k] !== this.on[k]) {
        this.on[k] = next[k];
        out.push([k, next[k]]);
      }
    }
    return out;
  }

  /** 出している知らせ（止めるときに消すため） */
  active(): SilenceAlert[] {
    return (["mic_zero", "all_quiet"] as const).filter((k) => this.on[k]);
  }
}

export const SILENCE_TEXT: Record<SilenceAlert, { title: string; body: string }> = {
  mic_zero: {
    title: "マイクの音が届いていません",
    body: "15秒以上、マイクからまったく音が来ていません。マイクのミュート、選ばれているマイク（設定）を確かめてください。録音は続けています。",
  },
  all_quiet: {
    title: "音が入っていません",
    body: "1分半のあいだ、自分の声も相手の声も入っていません。会議の音が出ているか、マイクと共有したタブの音を確かめてください。録音は続けています。",
  },
};
