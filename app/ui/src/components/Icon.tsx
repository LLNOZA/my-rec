// ナビ・会議・カレンダーの操作には同じ線幅と余白を使う。名前はボタン側に付ける。
const paths = {
  lock: "M6 10h12q2 0 2 2v7q0 2-2 2H6q-2 0-2-2v-7q0-2 2-2ZM7 10V7a5 5 0 0 1 10 0v3m-5 5v2",
  pencil: "m4 16 12-12q2-2 4 0t0 4L8 20l-5 1 1-5ZM14 6l4 4",
  list: "M4 6h.1M4 12h.1M4 18h.1M9 6h12M9 12h12M9 18h12",
  calendar: "M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2ZM3 10h18M8 3v4m8-4v4M8 14h.1m3.9 0h.1m3.9 0h.1M8 17.5h.1m3.9 0h.1",
  "audio-lines": "M3 10v4m4.5-8v12M12 3v18m4.5-13v8M21 10v4",
  people: "M15 20v-1.5a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4V20M12 7.5a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM16 4.2a3.5 3.5 0 0 1 0 6.6m2 3.9q4 .5 4 5.3",
  chat: "M5 4h14q2 0 2 2v10q0 2-2 2H9l-6 4V6q0-2 2-2ZM8 9h8m-8 4h5",
  sliders: "M3 7h9m6 0h3M3 17h3m6 0h9M18 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM12 17a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
  "panel-left": "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM9 4v16",
  expand: "M9 5H4v5M15 5h5v5M4 14v5h5M15 19h5v-5",
  shrink: "M4 10h5V5m6 0v5h5M4 14h5v5m6 0v-5h5",
  clock: "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM12 6.5V12l3.5 2",
  plus: "M5 12h14M12 5v14",
  search: "M17.5 10.5a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM16 16l5 5",
  "chevron-left": "m15 6-6 6 6 6",
  "chevron-right": "m9 6 6 6-6 6",
  "chevron-down": "m6 9 6 6 6-6",
  x: "M6 6l12 12M6 18 18 6",
  mic: "M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 10v1a7 7 0 1 0 14 0v-1M12 18v4",
  bot: "M6 7h12q2 0 2 2v9q0 2-2 2H6q-2 0-2-2V9q0-2 2-2ZM12 7V3H9m0 10v2m6-2v2M2 12v3m20-3v3",
  upload: "M12 16V3m-5 5 5-5 5 5M4 15v4q0 2 2 2h12q2 0 2-2v-4",
  download: "M12 3v12m-5-5 5 5 5-5M4 15v4q0 2 2 2h12q2 0 2-2v-4",
  check: "m4 12 5 5L20 6",
  sparkles: "M10 4q.8 8 8 9-7.2.8-8 9-.8-8.2-8-9 7.2-1 8-9ZM19 2v6m-3-3h6",
  "more-horizontal": "M5 12h.1M12 12h.1M19 12h.1",
  columns: "M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2ZM12 4v16",
};

export function Icon({ name, size = 16, className }: { name: keyof typeof paths; size?: number; className?: string }) {
  return (
    <svg aria-hidden="true" className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={name === "more-horizontal" ? 3.5 : 1.8} strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
