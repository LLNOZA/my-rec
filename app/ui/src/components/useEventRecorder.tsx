import { api, errorMessage, isWeb } from "../api";
import { settlePreps } from "../eventPrepSave";
import { meetingStart } from "../meetingStart";
import type { MacEvent, Meeting } from "../types";
import { useConsent } from "./Consent";
import { toast } from "./Toast";

/** 予定から記録を始める。書きかけの議題を先に保存し、ブラウザ版では録音を伝えたかを確かめる */
export function useEventRecorder(): [JSX.Element, (e: MacEvent, bot: boolean, openedUrl?: boolean) => Promise<Meeting | null>] {
  const [dialog, askConsent] = useConsent();
  const start = (e: MacEvent, bot: boolean, openedUrl?: boolean) =>
    meetingStart
      .run(async () => {
        // ブラウザ版は待たない（タブの共有は、押してから数秒しか許されない）。議題を写す前に、保存の終わりを待つ
        const settled = settlePreps();
        if (!isWeb) await settled;
        if (isWeb && !bot && !(await api.webLiveMeeting()) && !(await askConsent())) return null;
        // 会議の画面へは、会議を作ったところでコアが移す（録音の開始を待たない）
        return api.startFromEvent(e.id, !bot, bot, e, openedUrl);
      })
      .catch((err) => {
        toast(`${bot ? "ボットを呼べませんでした" : "記録を始められませんでした"}：${errorMessage(err)}`);
        return null;
      });
  return [dialog, start];
}
