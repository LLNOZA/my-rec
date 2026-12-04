import { lazy, Suspense, useCallback, useEffect, useState } from "react";

// 17.45 開いたときに要る画面だけを最初に読む。ほかは開いたときに読む（最初の読み込みを軽くする）
const AskAllScreen = lazy(() => import("./screens/AskAll").then((m) => ({ default: m.AskAllScreen })));
const SettingsScreen = lazy(() => import("./screens/Settings").then((m) => ({ default: m.SettingsScreen })));
const CalendarScreen = lazy(() => import("./screens/Calendar").then((m) => ({ default: m.CalendarScreen })));
const WebLogin = lazy(() => import("./screens/WebLogin").then((m) => ({ default: m.WebLogin })));
const WebSettings = lazy(() => import("./screens/WebSettings").then((m) => ({ default: m.WebSettings })));
import { api, errorMessage, isWeb, on } from "./api";
import type { Notice } from "./types";
import { href, navigate, useMeetingModal, useRoute } from "./router";
import { MeetingModal } from "./components/MeetingModal";
import { AccountBadge } from "./components/AccountBadge";
import { NavUpdate } from "./components/NavUpdate";
import { NoticeStack } from "./components/NoticeStack";
import { BrandLogo } from "./components/BrandLogo";
import { ToastHost, toast } from "./components/Toast";
import { Home } from "./screens/Home";
import { MeetingScreen } from "./screens/MeetingScreen";
import { getWebToken, setWebToken } from "./webAuth";
// ログイン・確かめ・消去はブラウザ版だけ。web.ts はブラウザ版のときに読み込む
const web = () => import("./web");

/**
 * 知らせのボタンのうち、画面の移動を伴うもの（notice_action を呼んだあとに画面側でも移動する）。
 * コア側でこの id を使ってもらう前提（CONTRACTS には未記載）。
 */
const NAV_ACTIONS: Record<string, "settings" | "meeting"> = {
  open_settings: "settings",
  open_meeting: "meeting",
  fix_url: "meeting",
};

export default function App() {
  const [authed, setAuthed] = useState(() => !isWeb || !!getWebToken());
  if (!authed) {
    return (
      <Suspense fallback={null}>
      <WebLogin
        onPassword={async (email, pw) => {
          const r = await (await web()).loginWithPassword(email, pw);
          if ("error" in r) return r.error;
          setWebToken(r.token);
          setAuthed(true);
          return null;
        }}
        onToken={async (t) => {
          const r = await (await web()).checkToken(t);
          if (!r.ok) return r.message;
          setWebToken(t);
          setAuthed(true);
          return null;
        }}
      />
      </Suspense>
    );
  }
  return <Shell onLogout={async () => {
    await (await web()).clearWebData();
    location.hash = "#/";
    location.reload();
  }} />;
}

function Shell({ onLogout }: { onLogout: () => void }) {
  const route = useRoute();
  const [notices, setNotices] = useState<Notice[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  // navigate 事件の focus（"bot" / "url"）。ホームが会議URL欄にフォーカスしたら null に戻す
  const [focusUrl, setFocusUrl] = useState<number | null>(null);

  const reloadNotices = useCallback(() => {
    api.listNotices().then(setNotices, () => {});
  }, []);

  useEffect(() => {
    reloadNotices();
    const un1 = on("notice", (n) => setNotices((list) => [...list.filter((x) => x.id !== n.id), ...(n.kind === "dismissed" || !n.title ? [] : [n])]));
    const un2 = on("meeting_changed", () => reloadNotices());
    // 6.2：コアがショートカットや通知から画面を移す
    const un3 = on("navigate", ({ route, focus }) => {
      const hash = route.startsWith("#") ? route : `#${route.startsWith("/") ? "" : "/"}${route}`;
      if (location.hash !== hash) location.hash = hash;
      if (focus === "bot" || focus === "url") setFocusUrl(Date.now());
    });
    return () => {
      un1();
      un2();
      un3();
    };
  }, [reloadNotices]);

  const onAction = async (n: Notice, actionId: string) => {
    setBusy(n.id);
    try {
      await api.noticeAction(n.id, actionId);
      setNotices((list) => list.filter((x) => x.id !== n.id));
      const nav = NAV_ACTIONS[actionId];
      if (nav === "settings") navigate({ name: "settings" });
      if (nav === "meeting" && n.meetingId) navigate({ name: "meeting", id: n.meetingId });
    } catch (e) {
      toast(`操作できませんでした：${errorMessage(e)}`);
    } finally {
      setBusy(null);
      reloadNotices();
    }
  };

  // 一覧・カレンダーから開いた会議は、その画面を後ろに残したままモーダルで出す
  const modal = useMeetingModal();
  const inModal = route.name === "meeting" && modal !== null;
  const screen = inModal ? modal!.bg : route;
  const inMeetings = screen.name === "home" || screen.name === "meeting";

  return (
    <div className="app">
      <nav className="nav" aria-label="メインメニュー">
        <BrandLogo className="nav-brand" />
        <a className="nav-item" href={href({ name: "home" })} aria-current={inMeetings ? "page" : undefined}>
          <NavIcon d="M4 5h16M4 10h16M4 15h10M4 20h7" />
          <span>会議</span>
        </a>
        <a className="nav-item" href={href({ name: "ask" })} aria-current={screen.name === "ask" ? "page" : undefined}>
          <NavIcon d="M4 5h16v11H9l-5 4zM8 9h8M8 12h5" />
          <span>AI に聞く</span>
        </a>
        <a className="nav-item" href={href({ name: "calendar" })} aria-current={screen.name === "calendar" ? "page" : undefined}>
          <NavIcon d="M5 5h14v15H5zM5 10h14M9 3v4M15 3v4" />
          <span>カレンダー</span>
        </a>
        <a className="nav-item" href={href({ name: "settings" })} aria-current={screen.name === "settings" ? "page" : undefined}>
          <NavIcon d="M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4" />
          <span>設定</span>
        </a>
        <NavUpdate />
        <AccountBadge onLogout={isWeb ? onLogout : undefined} />
      </nav>
      <div className="main">
        <NoticeStack notices={notices} busy={busy} onAction={onAction} />
        {screen.name === "home" && (
          <main className="main-scroll">
            <Home focusUrl={focusUrl} onFocused={() => setFocusUrl(null)} />
          </main>
        )}
        {screen.name === "ask" && (
          <main className="main-fill">
            <Suspense fallback={null}><AskAllScreen /></Suspense>
          </main>
        )}
        {screen.name === "calendar" && (
          <main className="main-scroll">
            <Suspense fallback={null}><CalendarScreen key={screen.day ?? "today"} day={screen.day} /></Suspense>
          </main>
        )}
        {screen.name === "settings" && (
          <main className="main-scroll">
            <Suspense fallback={null}>{isWeb ? <WebSettings onLogout={onLogout} /> : <SettingsScreen />}</Suspense>
          </main>
        )}
        {screen.name === "meeting" && <MeetingScreen key={screen.id} id={screen.id} />}
        {inModal && route.name === "meeting" && <MeetingModal id={route.id} ids={modal!.ids} />}
      </div>
      <ToastHost />
    </div>
  );
}

/** メニューの小さな絵（スマホの下のタブで使う。パソコンでは隠す） */
function NavIcon({ d }: { d: string }) {
  return (
    <svg className="nav-icon" width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
