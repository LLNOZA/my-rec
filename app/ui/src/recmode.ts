// ブラウザ版の録り方：オンライン会議（タブの音も）か、対面（マイクだけ）か。スマホでは対面だけ
import { canShareTab } from "./capture/capture";

export type RecMode = "online" | "inperson";
const KEY = "myrec.webRecMode";

export function getRecMode(): RecMode {
  if (!canShareTab()) return "inperson";
  try {
    return localStorage.getItem(KEY) === "inperson" ? "inperson" : "online";
  } catch {
    return "online";
  }
}

export function setRecMode(m: RecMode) {
  try {
    localStorage.setItem(KEY, m);
  } catch {
    /* 覚えられなくても動く */
  }
}
