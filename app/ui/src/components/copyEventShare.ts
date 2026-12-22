import { eventShareText, type ShareEvent } from "../eventShare";
import { toast } from "./Toast";

/** 17.78 「共有用にコピー」：予定の詳細と「今日の予定」で同じ */
export async function copyEventShare(e: ShareEvent) {
  try {
    await navigator.clipboard.writeText(eventShareText(e));
    toast("コピーしました");
  } catch {
    toast("コピーできませんでした");
  }
}
