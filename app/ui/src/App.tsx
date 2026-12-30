import { meetingStart } from "./meetingStart";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";

// 17.45 開いたときに要る画面だけを最初に読む。ほかは開いたときに読む（最初の読み込みを軽くする）
const AskAllScreen = lazy(() => import("./screens/AskAll").then((m) => ({ default: m.AskAllScreen })));
const SettingsScreen = lazy(() => import("./screens/Settings").then((m) => ({ default: m.SettingsScreen })));
const DirectoryScreen = lazy(() => import("./screens/Directory").then((m) => ({ default: m.DirectoryScreen })));
const CalendarScreen = lazy(() => import("./screens/Calendar").then((m) => ({ default: m.CalendarScreen })));
const WebLogin = lazy(() => import("./screens/WebLogin").then((m) => ({ default: m.WebLogin })));
const WebSettings = lazy(() => import("./screens/WebSettings").then((m) => ({ default: m.WebSettings })));
import { CaptionBanner, CaptionProvider } from "./components/CaptionControls";
import { api, errorMessage, isTauri, isWeb, on } from "./api";
import type { Notice } from "./types";
import { expandMeetingModal, href, navigate, useMeetingModal, useRoute } from "./router";
import { MeetingModal } from "./components/MeetingModal";
import { AccountBadge } from "./components/AccountBadge";
import { NavUpdate } from "./components/NavUpdate";
import { NoticeStack } from "./components/NoticeStack";
import { ToastHost, toast } from "./components/Toast";
import { Home } from "./screens/Home";
import { Icon } from "./components/Icon";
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
  const shell = <Shell onLogout={async () => {
    await (await web()).clearWebData();
    location.hash = "#/";
    location.reload();
  }} />;
  return isTauri ? <CaptionProvider>{shell}</CaptionProvider> : shell;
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
    const un3 = on("navigate", ({ route, focus, fromStart }) => {
      const hash = route.startsWith("#") ? route : `#${route.startsWith("/") ? "" : "/"}${route}`;
      let meetingId: string | undefined;
      if (hash.startsWith("#/meeting/")) {
        try { meetingId = decodeURIComponent(hash.slice("#/meeting/".length).split("/")[0]); }
        catch { return; }
      }
      if (fromStart && !meetingStart.acceptsNotification(meetingId)) return;
      if (hash.startsWith("#/meeting/")) expandMeetingModal();
      if (location.hash !== hash) location.hash = hash;
      if (focus === "bot" || focus === "url") setFocusUrl(Date.now());
    });
    // 会議を最小化している間も、自動で元のエンジンに戻ったことを知らせる。
    const unSpeech = !isWeb && on("speechmatics_state", (e) => {
      if (!e.active && e.error) toast(e.error);
    });
    return () => {
      if (unSpeech) unSpeech();
      un1();
      un2();
      un3();
    };
  }, [reloadNotices]);

  const onAction = async (n: Notice, actionId: string) => {
    setBusy(n.id);
    try {
      if (n.id.startsWith("upcoming:") && (actionId === "start_transcription" || actionId === "call_bot")) {
        await meetingStart.run(() => api.startFromEvent(n.id.slice("upcoming:".length), actionId === "start_transcription", actionId === "call_bot"));
      } else {
        await api.noticeAction(n.id, actionId);
      }
      if (actionId === "reconnect_browser") {
        toast("ブラウザ音声が戻ると警告が消えます。");
        return;
      }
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

  // カレンダーなどの別画面から開いた会議は、その画面を後ろに残したままモーダルで出す
  const modal = useMeetingModal();
  const inModal = route.name === "meeting" && modal !== null;
  const screen = inModal ? modal!.bg : route;
  const inMeetings = screen.name === "home" || screen.name === "meeting";
  // メニューのラベルを隠す設定は端末ごとに引き継ぐ
  const [compact, setCompactState] = useState(() => {
    try {
      return localStorage.getItem("myrec.navCompact") === "1";
    } catch {
      return false;
    }
  });
  const setCompact = (v: boolean) => {
    setCompactState(v);
    try {
      localStorage.setItem("myrec.navCompact", v ? "1" : "0");
    } catch {
      /* 覚えられなくても続ける */
    }
  };
  const foldTitle = compact ? "メニューに文字を表示" : "メニューをアイコンだけにする";
  const links = [
    ["calendar", "カレンダー", "calendar"],
    ["home", "会議", "audio-lines"],
    ["directory", "会社・人", "people"],
    ["ask", "AI に聞く", "chat"],
    ["settings", "設定", "sliders"],
  ] as const;

  return (
    <div className="app">
      <header className={`app-bar${compact ? " compact" : ""}`}>
        <a className="nav-logo" href={href({ name: "calendar" })} title="カレンダーを開く" aria-label="myrec（カレンダーを開く）">
          <BrandMark /><span>myrec</span>
        </a>
        <div id="meeting-history-toggle" />
        <nav className="nav" aria-label="メインメニュー">
          {links.map(([name, label, icon]) => (
            <a key={name} className="nav-item" href={href({ name })} title={label}
              aria-current={(name === "home" ? inMeetings : screen.name === name) ? "page" : undefined}>
              <Icon name={icon} className="nav-icon" size={18} />
              <span className="nav-label">{label}</span>
            </a>
          ))}
          <button type="button" className="nav-fold" aria-pressed={compact} aria-label={foldTitle} title={foldTitle}
            onClick={() => setCompact(!compact)}>
            <Icon name={compact ? "expand" : "shrink"} />
          </button>
          <NavUpdate />
          <AccountBadge onLogout={isWeb ? onLogout : undefined} />
        </nav>
        <div id="meeting-actions" />
        <div id="calendar-actions" />
      </header>
      <div className="main">
        {isTauri && <CaptionBanner meetingId={route.name === "meeting" ? route.id : undefined} />}
        <NoticeStack notices={notices} busy={busy} onAction={onAction} />
        {inMeetings && (
          <main className="main-fill meetings-page">
            <Home meetingId={screen.name === "meeting" ? screen.id : undefined} focusUrl={focusUrl} onFocused={() => setFocusUrl(null)} />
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
        {screen.name === "directory" && (
          <main className="main-scroll">
            <Suspense fallback={null}><DirectoryScreen route={screen} /></Suspense>
          </main>
        )}
        {screen.name === "settings" && (
          <main className="main-scroll">
            <Suspense fallback={null}>{isWeb ? <WebSettings onLogout={onLogout} /> : <SettingsScreen />}</Suspense>
          </main>
        )}
        {inModal && route.name === "meeting" && <MeetingModal id={route.id} ids={modal!.ids} />}
      </div>
      <ToastHost />
    </div>
  );
}

/** ヘッダーのロゴ（文字の色に合わせる：暗い画面でも見える） */
function BrandMark() {
  return (
    <span className="nav-mark" aria-hidden="true">
      <svg viewBox="151 323 475 261" width="32" height="18" aria-hidden="true">
        <path d="M161 574 V465 C161 392.1 219.5 333 292 333 C329.6 333 363.9 346.8 388 369 C412.1 346.8 446.4 333 483 333 C556.4 333 616 392.1 616 465 V574 H335 V477 C335 452.8 316.2 433 292 433 C267.8 433 248 452.8 248 477 V574 Z" fill="currentColor" />
        <circle cx="483" cy="476" r="50.5" fill="var(--mm-mint)" />
      </svg>
    </span>
  );
}
