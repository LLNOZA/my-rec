// 共有窓専用。Rustからこの窓のChannelに届く表示用スナップショットだけを描く。
import { Channel, invoke } from "@tauri-apps/api/core";
import { captionParts, newerFrame, splitCaption, type CaptionFrame, type CaptionRow } from "../captionFrame";
import "./CaptionWindow.css";

const root = document.getElementById("root")!;
let frame: CaptionFrame | undefined;

function element(tag: string, className: string, text?: string) {
  const el = document.createElement(tag);
  el.className = className;
  if (text) el.textContent = text;
  return el;
}

function icon(path: string, label?: string) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  if (label) {
    svg.setAttribute("class", "arrow");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", label);
  } else svg.setAttribute("aria-hidden", "true");
  const stroke = document.createElementNS(ns, "path");
  stroke.setAttribute("d", path);
  svg.append(stroke);
  return svg;
}

const messages = {
  ready: ["字幕の準備ができました", "Captions are ready", "M3 6h18v12H3zM6 10h4m3 0h5M6 14h6m3 0h3"],
  hidden: ["字幕を一時停止中", "Captions paused", "M3 3l18 18M10 5a10 10 0 0 1 11 7q-1 2-3 4M6 6Q3 8 2 12q5 9 14 6M10 10a3 3 0 0 0 4 4"],
  ended: ["字幕を終了しました", "Captions ended", "M3 6h18v12H3zM7 12l3 3 6-6"],
  live: ["発言を待っています", "Listening…", "M9 5a3 3 0 0 1 6 0v7a3 3 0 1 1-6 0zM5 11a7 7 0 0 0 14 0M12 18v4M9 22h6"],
};

function cell(row: CaptionRow, lang: "ja" | "en") {
  const el = element("span", "cell");
  el.lang = lang;
  if (row.from !== lang && row.status !== "ok") {
    el.classList.add("pending");
    el.textContent = row.status === "pending"
      ? (lang === "ja" ? "翻訳中…" : "Translating…")
      : (lang === "ja" ? "翻訳できませんでした" : "Translation unavailable");
  } else {
    for (const part of captionParts(row[lang])) el.append(part.unit ? element("span", "unit", part.text) : part.text);
  }
  return el;
}

function pair(row: CaptionRow, continuation: boolean) {
  const el = element("div", "pair grid");
  el.dataset.from = row.from;
  el.dataset.speaker = row.who;
  el.dataset.continuation = String(continuation);
  const who = element("span", "who", row.who);
  who.setAttribute("aria-label", "話者 " + row.who);
  const arrow = row.from === "ja"
    ? icon("M3 12h18m-7-7 7 7-7 7", "日本語から英語")
    : icon("M21 12H3m7-7-7 7 7 7", "英語から日本語");
  el.append(who, cell(row, "ja"), arrow, cell(row, "en"));
  return el;
}

let pageTimer: number | undefined;
function showPages(list: HTMLElement, latest: CaptionRow, height: number) {
  const pages: HTMLElement[] = [];
  const measure = (row: CaptionRow) => {
    const el = pair(row, false);
    el.style.fontSize = "16px";
    list.replaceChildren(el);
    loosenOversizedUnits(list);
    if (el.getBoundingClientRect().height > height) {
      const [ja, jaRest] = splitCaption(row.ja);
      const [en, enRest] = splitCaption(row.en);
      if (jaRest || enRest) {
        measure({ ...row, ja, en });
        measure({ ...row, ja: jaRest, en: enRest });
        return;
      }
    }
    pages.push(el);
  };
  measure(latest);
  let page = 0;
  list.replaceChildren(pages[0]);
  const source = frame;
  if (pages.length > 1) {
    pageTimer = window.setInterval(() => {
      if (frame !== source || !list.isConnected) return;
      page = (page + 1) % pages.length;
      list.replaceChildren(pages[page]);
    }, 4500);
  }
}

function loosenOversizedUnits(list: HTMLElement) {
  const oversized = [...list.querySelectorAll<HTMLElement>(".unit")].filter(
    (u) => u.getBoundingClientRect().width > u.parentElement!.clientWidth,
  );
  for (const u of oversized) u.classList.add("breakable");
}

// 日英を一組として高さを測る。古い組から外し、余りを少しずつ各組に配る。
function fit(list: HTMLElement, latest: CaptionRow) {
  loosenOversizedUnits(list);
  const height = list.getBoundingClientRect().height;
  if (!height) return;
  const rows = [...list.children] as HTMLElement[];
  const sizes = rows.map((row) => row.getBoundingClientRect().height);
  let total = sizes.reduce((sum, h) => sum + h, 0);
  while (rows.length > 1 && total > height) {
    rows.shift()!.remove();
    total -= sizes.shift()!;
  }
  if (rows.length === 1) {
    // 最後の一組が長いときだけ、全体が見える最大の文字サイズを探す。
    const last = rows[0];
    let hi = Math.floor(parseFloat(getComputedStyle(last).fontSize));
    let lo = 16;
    if (total <= height) return;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      last.style.fontSize = mid + "px";
      if (last.getBoundingClientRect().height > height) hi = mid - 1;
      else lo = mid;
    }
    last.style.fontSize = lo + "px";
    if (last.getBoundingClientRect().height > height) showPages(list, latest, height);
    return;
  }
  const grow = Math.min((height - total) / rows.length, root.clientHeight * .026);
  if (grow > 0) {
    const fill = total + grow * rows.length >= height * .91;
    rows.forEach((row, i) => { row.style.flex = `${fill ? 1 : 0} 0 ${sizes[i] + grow}px`; });
  }
}

function paint() {
  clearInterval(pageTimer);
  root.replaceChildren();
  if (!frame) return;
  root.className = "screen " + frame.theme;
  const stage = element("main", "stage " + frame.scale);
  const head = element("div", "head grid");
  const ja = element("div", "", "日本語");
  ja.append(element("small", "", "自動翻訳"));
  const en = element("div", "", "English");
  en.lang = "en";
  en.append(element("small", "", "AI captions"));
  head.append(element("div", "", "話者"), ja, en);
  stage.append(head);
  root.append(stage);
  if (frame.state !== "live" || !frame.rows.length) {
    const [jp, eng, path] = messages[frame.state];
    const center = element("div", "center");
    const subtitle = element("span", "", eng);
    subtitle.lang = "en";
    center.append(icon(path), jp, subtitle);
    stage.append(center);
    return;
  }
  const list = element("div", "rows");
  const visible = frame.rows.slice(-9);
  visible.forEach((row, i) => list.append(pair(row, visible[i - 1]?.who === row.who)));
  stage.append(list);
  fit(list, visible[visible.length - 1]);
}

function applyFrame(next: CaptionFrame) {
  if (!newerFrame(frame, next)) return;
  // 表示停止は同期的に消去。再描画時にも本文を復元しない。
  frame = next.state === "live" ? next : { ...next, rows: [] };
  paint();
}

for (const name of ["contextmenu", "dragstart", "dragover", "drop"]) {
  document.addEventListener(name, (event) => event.preventDefault());
}
new ResizeObserver(paint).observe(root);
const channel = new Channel<CaptionFrame>();
channel.onmessage = applyFrame;
void invoke<CaptionFrame>("caption_ready", { channel }).then(applyFrame).catch(() => {
  frame = undefined;
  paint();
});
