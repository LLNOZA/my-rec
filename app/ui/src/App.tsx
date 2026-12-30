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

  // 一覧・カレンダーから開いた会議は、その画面を後ろに残したままモーダルで出す
  const modal = useMeetingModal();
  const inModal = route.name === "meeting" && modal !== null;
  const screen = inModal ? modal!.bg : route;
  const inMeetings = screen.name === "home" || screen.name === "meeting";
  // 17.54 左のメニューを細く（アイコンだけ）。この端末に覚える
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
  const tip = (label: string) => (compact ? label : undefined);

  return (
    <div className="app">
      <nav className={`nav${compact ? " compact" : ""}`} aria-label="メインメニュー">
        {/* 17.59 ロゴを押すとカレンダー */}
        <a className="nav-logo" href={href({ name: "calendar" })} title="カレンダーを開く" aria-label="myrec（カレンダーを開く）">
          {compact ? <BrandMark /> : <BrandLogo className="nav-brand" />}
        </a>
        <a className="nav-item" href={href({ name: "calendar" })} aria-current={screen.name === "calendar" ? "page" : undefined} title={tip("カレンダー")}>
          <NavIcon d="M5 5h14v15H5zM5 10h14M9 3v4M15 3v4" />
          <span className="nav-label">カレンダー</span>
        </a>
        <a className="nav-item" href={href({ name: "home" })} aria-current={inMeetings ? "page" : undefined} title={tip("会議")}>
          <NavIcon d="M4 5h16M4 10h16M4 15h10M4 20h7" />
          <span className="nav-label">会議</span>
        </a>
        <a className="nav-item" href={href({ name: "directory" })} aria-current={screen.name === "directory" ? "page" : undefined} title={tip("会社・人")}>
          <NavIcon d="M4 20V6l7-3v17M11 9h9v11M4 20h16M7 9h1M7 13h1M14 13h3M14 16h3" />
          <span className="nav-label">会社・人</span>
        </a>
        <a className="nav-item" href={href({ name: "ask" })} aria-current={screen.name === "ask" ? "page" : undefined} title={tip("AI に聞く")}>
          <NavIcon d="M4 5h16v11H9l-5 4zM8 9h8M8 12h5" />
          <span className="nav-label">AI に聞く</span>
        </a>
        <a className="nav-item" href={href({ name: "settings" })} aria-current={screen.name === "settings" ? "page" : undefined} title={tip("設定")}>
          <NavIcon d="M4 7h10M18 7h2M4 17h4M12 17h8M16 5v4M10 15v4" />
          <span className="nav-label">設定</span>
        </a>
        <button
          type="button"
          className="nav-item nav-fold"
          aria-pressed={compact}
          title={compact ? "メニューを広げる" : "メニューを細くする（アイコンだけ）"}
          onClick={() => setCompact(!compact)}
        >
          <NavIcon d={compact ? "M4 5h16v14H4zM9 5v14M13 10l2 2-2 2" : "M4 5h16v14H4zM9 5v14M16 10l-2 2 2 2"} />
          <span className="nav-label">メニューを細く</span>
        </button>
        <NavUpdate />
        <AccountBadge onLogout={isWeb ? onLogout : undefined} />
      </nav>
      <div className="main">
        {isTauri && <CaptionBanner meetingId={route.name === "meeting" ? route.id : undefined} />}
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
        {screen.name === "meeting" && <MeetingScreen key={screen.id} id={screen.id} />}
        {inModal && route.name === "meeting" && <MeetingModal id={route.id} ids={modal!.ids} />}
      </div>
      <ToastHost />
    </div>
  );
}

/** 17.54 細いメニューの上に出す、ロゴのマークだけ（文字の色に合わせる：暗い画面でも見える） */
function BrandMark() {
  return (
    <span className="nav-mark" role="img" aria-label="myrec">
      <svg viewBox="151 323 475 261" width="32" height="18" aria-hidden="true">
        <path d="M161 574 V465 C161 392.1 219.5 333 292 333 C329.6 333 363.9 346.8 388 369 C412.1 346.8 446.4 333 483 333 C556.4 333 616 392.1 616 465 V574 H335 V477 C335 452.8 316.2 433 292 433 C267.8 433 248 452.8 248 477 V574 Z" fill="currentColor" />
        <circle cx="483" cy="476" r="50.5" fill="#4fd1a5" />
      </svg>
    </span>
  );
}

/** メニューの小さな絵（スマホの下のタブと、細いメニューで使う。広いメニューでは隠す） */
function NavIcon({ d }: { d: string }) {
  return (
    <svg className="nav-icon" width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
