import { useEffect, useState } from "react";

/** 17.69 会社・人：一覧（tab）か、会社・人 1 件（kind と id） */
export type DirRoute = { name: "directory"; tab?: "companies" | "people" | "unlinked" | "log"; kind?: "company" | "person"; id?: string };
export type Route = { name: "home" } | { name: "ask" } | { name: "meeting"; id: string } | { name: "settings" } | { name: "calendar"; day?: string } | DirRoute;

export function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "settings") return { name: "settings" };
  if (parts[0] === "ask") return { name: "ask" };
  if (parts[0] === "calendar") return { name: "calendar", day: /^\d{4}-\d{2}-\d{2}$/.test(parts[1] ?? "") ? parts[1] : undefined };
  if (parts[0] === "directory") {
    if ((parts[1] === "company" || parts[1] === "person") && parts[2]) {
      try {
        return { name: "directory", kind: parts[1], id: decodeURIComponent(parts[2]) };
      } catch {
        return { name: "directory" };
      }
    }
    return { name: "directory", tab: parts[1] === "people" || parts[1] === "unlinked" || parts[1] === "log" ? parts[1] : "companies" };
  }
  if (parts[0] === "meeting" && parts[1]) {
    try {
      return { name: "meeting", id: decodeURIComponent(parts[1]) };
    } catch {
      return { name: "home" };
    }
  }
  return { name: "home" };
}

export function href(r: Route): string {
  switch (r.name) {
    case "home":
      return "#/";
    case "settings":
      return "#/settings";
    case "ask":
      return "#/ask";
    case "calendar":
      return r.day ? `#/calendar/${r.day}` : "#/calendar";
    case "directory":
      if (r.kind && r.id) return `#/directory/${r.kind}/${encodeURIComponent(r.id)}`;
      return r.tab && r.tab !== "companies" ? `#/directory/${r.tab}` : "#/directory";
    case "meeting":
      return `#/meeting/${encodeURIComponent(r.id)}`;
  }
}

export function navigate(r: Route) {
  location.hash = href(r);
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash(location.hash));
  useEffect(() => {
    const f = () => {
      const r = parseHash(location.hash);
      if (r.name !== "meeting") setModal(null); // 会議から離れたら（戻るボタンなど）モーダルは終わり
      setRoute(r);
    };
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  return route;
}

// ---- 会議のモーダル：一覧・カレンダーから開いた会議は、その上に重ねて出す ----
/** bg：後ろに残す画面。ids：↑↓で移れる会議の並び */
export type MeetingModal = { bg: Route; ids: string[] };
let modal: MeetingModal | null = null;
const modalListeners = new Set<() => void>();
function setModal(m: MeetingModal | null) {
  if (modal === m) return;
  modal = m;
  modalListeners.forEach((f) => f());
}

/** 一覧から会議を開く（モーダル）。リンクを直接開いたときや、新しく作った会議は navigate で全画面 */
export function openMeeting(id: string, ids: string[] = []) {
  const bg = parseHash(location.hash);
  setModal({ bg: bg.name === "meeting" ? (modal?.bg ?? { name: "home" }) : bg, ids });
  location.hash = href({ name: "meeting", id });
}

/** 会議を開いて、その時刻（会議の頭からの ms）へ移る。会議の画面が読み込んだら takeJump で受け取る */
let pendingJump: { id: string; ms: number } | null = null;
export function openMeetingAt(id: string, ms: number | null, ids: string[] = []) {
  pendingJump = ms == null ? null : { id, ms };
  openMeeting(id, ids);
}
export function takeJump(id: string): number | null {
  if (!pendingJump || pendingJump.id !== id) return null;
  const ms = pendingJump.ms;
  pendingJump = null;
  return ms;
}

/** モーダルを閉じる：開く前の画面に戻る（履歴を1つ戻す） */
export function closeMeetingModal() {
  if (!modal) return;
  history.back();
}

/** 前後の会議へ（履歴は増やさない） */
export function switchMeetingInModal(id: string) {
  location.replace(href({ name: "meeting", id }));
}

/** モーダルをやめて全画面で見る */
export function expandMeetingModal() {
  setModal(null);
}

export function useMeetingModal(): MeetingModal | null {
  const [, tick] = useState(0);
  useEffect(() => {
    const f = () => tick((n) => n + 1);
    modalListeners.add(f);
    return () => {
      modalListeners.delete(f);
    };
  }, []);
  return modal;
}
