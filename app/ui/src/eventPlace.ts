/** 予定の欄の中で起きたこと、または会議の上に予定の窓・全画面を出しているあいだか。後ろの会議の、貼り付け・キー操作を動かさない */
export function inEvent(target: EventTarget | null): boolean {
  return (target instanceof Element && !!target.closest(".cal-panel")) || !!document.querySelector(".cal-panel-full, .cal-panel-meeting");
}
