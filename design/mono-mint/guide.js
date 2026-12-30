// ローカルで開ける見本帳。ネットワーク・製品のストレージを使用しない。
(() => {
  const $ = (selector) => document.querySelector(selector);
  const all = (selector) => [...document.querySelectorAll(selector)];
  const make = (tag, text, cls) => {
    const e = document.createElement(tag);
    if (text) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  };
  const icons = {
    calendar:
      "M5 5H19Q21 5 21 7V19Q21 21 19 21H5Q3 21 3 19V7Q3 5 5 5ZM7 3V7M17 3V7M3 10H21M7 14H8M12 14H13M7 17H8",
    wave: "M3 10V14M7 6V18M12 2V22M17 7V17M21 10V14",
    mic: "M9 6a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0ZM5 11V12a7 7 0 0 0 14 0v-1M12 19V22",
    bot: "M6 7H18Q21 7 21 10V17Q21 20 18 20H6Q3 20 3 17V10Q3 7 6 7ZM12 7V3H9M8 12V14M16 12V14M1 12V15M23 12V15",
    upload: "M3 15v4q0 2 2 2h14q2 0 2-2v-4M12 16V3M6 9l6-6 6 6",
    download: "M3 15v4q0 2 2 2h14q2 0 2-2v-4M12 3v13M6 10l6 6 6-6",
    "chevron-left": "M15 5l-7 7 7 7",
    "chevron-right": "M9 5l7 7-7 7",
    "lock-keyhole":
      "M6 10H18Q20 10 20 12V19Q20 21 18 21H6Q4 21 4 19V12Q4 10 6 10ZM7 10V7a5 5 0 0 1 10 0v3M12 14V17",
    clock: "M21 12a9 9 0 1 0-18 0a9 9 0 0 0 18 0M12 6V12L16 14",
    search: "M17 10a7 7 0 1 0-14 0a7 7 0 1 0 14 0M15 15L21 21",
    "panel-left": "M5 4H19Q21 4 21 6V18Q21 20 19 20H5Q3 20 3 18V6Q3 4 5 4ZM9 4V20",
    "sliders-horizontal": "M3 7H8M12 7H21M3 17H13M17 17H21M8 5H12V9H8ZM13 15H17V19H13Z",
    ellipsis: "M5 12h.3m6.6 0h.3m6.6 0h.3",
    pencil: "M4 16L17 3L21 7L8 20L3 21ZM14 6L18 10",
    plus: "M4 12H20M12 4V20",
    play: "M6 4L20 12L6 20Z",
    x: "M5 5L19 19M19 5L5 19",
    sparkles: "M10 4Q11 12 18 13Q11 14 10 22Q9 14 2 13Q9 12 10 4ZM19 2V8M16 5H22",
  };
  icons["calendar-days"] = icons["calendar-check"] = icons.calendar;
  icons["audio-lines"] = icons.wave;
  const html = document.documentElement;
  const screen = $("#product-preview");
  const nav = all(".sidebar a");
  const jump = $("#jump");
  const themeMedia = matchMedia("(prefers-color-scheme:dark)");
  function pick(btn) {
    for (const b of btn.parentNode.children)
      if (b.tagName === "BUTTON") b.setAttribute("aria-pressed", String(b === btn));
  }
  function group(selector, fn) {
    const btns = all(selector + " > button");
    btns.forEach((b, i) => {
      b.setAttribute("aria-pressed", String(b.getAttribute("aria-pressed") === "true"));
      b.onclick = () => {
        pick(b);
        fn(b, i);
      };
    });
  }
  function switchExample(which) {
    const current = $(".chapter:not([hidden])").id;
    const slot = current === "meetings" || current === "calendar" ? current : "overview";
    if (slot !== "overview" && slot !== which) {
      // 会議と予定を往復したときは、目次も現在の画面に合わせる。
      for (const id of ["meetings", "calendar"]) $("#" + id).hidden = id !== which;
      const target = $("#" + which + "-slot");
      if (screen.isConnected && screen.querySelector("dialog[open]")) screen.querySelector("dialog").close();
      target.append(screen);
      history.replaceState(null, "", "#" + which);
      setNav(which);
    }
    pick($("[data-example=" + which + "]"));
    $("#pattern-link").href = "#" + which;
  }
  screen.addEventListener("screenchange", (e) => switchExample(e.detail));
  function show(which) {
    screen.dispatchEvent(new CustomEvent("showexample", { detail: which }));
  }
  all("[data-example]").forEach((b) => (b.onclick = () => show(b.dataset.example)));
  function setNav(id) {
    nav.forEach((a) => {
      if (a.hash === "#" + id) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    jump.value = id;
    document.title = nav.find((a) => a.hash === "#" + id).textContent + " — Mono Mint · myrec";
  }
  function route() {
    const id = nav.find((a) => a.hash === location.hash)?.hash.slice(1) || "overview";
    all(".chapter").forEach((s) => (s.hidden = s.id !== id));
    setNav(id);
    if (["overview", "meetings", "calendar"].includes(id)) {
      $("#" + id + "-slot").append(screen);
      show(id === "overview" ? $("#pattern-link").hash.slice(1) : id);
    }
    window.scrollTo(0, 0);
  }
  for (const a of nav) jump.append(new Option(a.textContent, a.hash.slice(1)));
  jump.onchange = () => (location.hash = jump.value);
  addEventListener("hashchange", route);
  let noticeId;
  function notice(msg) {
    $("#notice").textContent = msg;
    clearTimeout(noticeId);
    noticeId = setTimeout(() => ($("#notice").textContent = ""), 2200);
  }
  function copyButton(text, label) {
    const b = make("button", label, "mm-btn mm-ghost mm-sm");
    b.type = "button";
    b.setAttribute("aria-label", label + " をコピー");
    b.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        notice("コピーしました");
      } catch {
        const t = make("textarea");
        t.value = text;
        document.body.append(t);
        t.select();
        const ok = document.execCommand("copy");
        t.remove();
        b.focus();
        if (ok) notice("コピーしました");
        else window.prompt("選択してコピーしてください", text);
      }
    };
    return b;
  }
  const names = {
    surface: "本文の背景",
    sunken: "履歴・補助領域",
    line: "区切り線",
    ink: "基本の文字",
    muted: "補足の文字",
    action: "主操作の面",
    "on-action": "主操作の文字",
    "mint-on-action": "主操作のアイコン",
    mint: "アクセント",
    "mint-ink": "強調する文字",
    "mint-soft": "選択中の面",
    danger: "エラー・削除",
  };
  function value(key) {
    return getComputedStyle(document.body)
      .getPropertyValue("--mm-" + key)
      .trim();
  }
  function luminance(color) {
    const [r, g, b] = color
      .slice(1)
      .match(/../g)
      .map((p) => parseInt(p, 16) / 255)
      .map((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function palette() {
    html.classList.toggle("night", getComputedStyle(document.body).colorScheme === "dark");
    for (const group of all("[data-colors]")) {
      const cells = group.dataset.colors.split(" ").map((k) => {
        const line = make("div", null, "swatch"),
          chip = make("div", null, "chip");
        chip.style.background = "var(--mm-" + k + ")";
        const hex = value(k).toUpperCase();
        line.append(chip, make("strong", names[k]), make("small", "--mm-" + k), copyButton(hex, hex));
        return line;
      });
      group.replaceChildren(...cells);
    }
    $("#contrast").replaceChildren(
      ...[
        ["ink", "surface"],
        ["muted", "sunken"],
        ["mint-ink", "mint-soft"],
        ["on-action", "action"],
        ["danger", "surface"],
      ].map(([fg, bg]) => {
        const a = luminance(value(fg)),
          b = luminance(value(bg));
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const row = make("div", null, "measure"),
          swatch = make("span", names[fg], "txt-sample");
        swatch.style.color = value(fg);
        swatch.style.background = value(bg);
        row.append(
          swatch,
          make("code", "--mm-" + fg + " / --mm-" + bg),
          make("span", ratio.toFixed(2) + " : 1", "ratio"),
        );
        return row;
      }),
    );
  }
  function theme(t) {
    if (t === "system") delete html.dataset.theme;
    else html.dataset.theme = t === "gray" ? "dark" : t;
    if (t === "gray") html.dataset.dark = "gray";
    else delete html.dataset.dark;
    pick($("#theme [data-theme=" + t + "]"));
    palette();
  }
  group("#theme", (b) => theme(b.dataset.theme));
  themeMedia.addEventListener("change", palette);
  for (const [name, sample, weight] of [
    ["title", "導入スケジュールの確認", 700],
    ["section", "次にやること", 700],
    ["body", "営業部の10名で先行利用を始めます。", 400],
    ["control", "録音ボットを呼ぶ", 500],
    ["meta", "12月29日（火）　14:00 – 15:00", 400],
    ["small", "字幕 · 録音 · 要約", 400],
  ]) {
    const row = make("div", null, "measure"),
      t = make("span", sample);
    t.style.fontSize = "var(--mm-text-" + name + ")";
    t.style.fontWeight = weight;
    row.append(t, make("code", "--mm-text-" + name + "　" + value("text-" + name) + " / " + weight));
    $("#type-scale").append(row);
  }
  for (const [sel, prefix, keys] of [
    ["#spaces", "space", [1, 2, 3, 4, 5, 6, 8, 10]],
    ["#radii", "radius", ["sm", "md", "lg"]],
  ]) {
    for (const n of keys) {
      const row = make("div", null, "measure"),
        key = prefix + "-" + n;
      const v = make("div", null, sel === "#spaces" ? "bar" : "shape");
      v.style[sel === "#spaces" ? "width" : "borderRadius"] = "var(--mm-" + key + ")";
      row.append(v, make("code", "--mm-" + key + "　" + value(key)));
      $(sel).append(row);
    }
  }
  function addSource(node) {
    const example = node.cloneNode(true);
    for (const element of example.querySelectorAll("*")) {
      element.removeAttribute("data-open");
      if (element.tagName === "BUTTON") element.type = "button";
      if (element.id && !example.querySelector('[aria-describedby="' + element.id + '"]'))
        element.removeAttribute("id");
    }
    const text = example.innerHTML.trim().replace(/^[ \t]+/gm, "");
    const details = make("details", null, "source");
    details.append(make("summary", "HTML を見る"), make("pre", text), copyButton(text, "HTML"));
    node.after(details);
  }
  for (const icon of all("[data-icon]")) {
    const key = icon.dataset.icon,
      svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    for (const [prop, v] of Object.entries({
      viewBox: "0 0 24 24",
      "aria-hidden": "true",
      stroke: "currentColor",
      "stroke-width": key === "ellipsis" ? 3.4 : 1.8,
      "stroke-linejoin": "round",
      "stroke-linecap": "round",
      fill: "none",
    }))
      svg.setAttribute(prop, v);
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", icons[key]);
    svg.append(path);
    icon.replaceWith(svg);
  }
  group(
    "#sample-tabs",
    (_, i) =>
      ($(".tab-text").textContent = i
        ? "08:36　森　まずは営業部の10名で試してみます。"
        : "先行導入は営業部の10名から始める。"),
  );
  group(
    "#sample-segment",
    (_, i) =>
      ($("#period-hint").textContent = ["12月30日（水）", "12月28日 〜 1月3日", "2026年12月", "新しい順"][i]),
  );
  group(
    "#selection .sample-items",
    (b) =>
      ($("#item-hint").textContent =
        "選択中の「" + b.querySelector("strong").textContent + "」を本文に開きます。"),
  );
  group("#people-list .sample-items", (_, i) => {
    const items = i
      ? ["森 直人", "12月28日　週次定例", "開発部での動作確認を担当。"]
      : ["高橋 美咲", "12月29日　導入打ち合わせ", "営業部での先行利用を担当。"];
    all("#people-list .mm-note > *").forEach((elem, n) => (elem.textContent = items[n]));
  });
  $("#url").oninput = (e) => {
    const ok = e.target.validity.valid && e.target.value.startsWith("https://");
    e.target.setAttribute("aria-invalid", String(!ok));
    $("#url-error").hidden = ok;
  };
  all("[data-sample]").forEach(addSource);
  const dialog = $("#example-dialog");
  const dialogs = {
    record: ["今すぐ記録", "文字起こしを開始", "記録開始とボットは別々に選べます。", "会議名（任意）"],
    bot: ["録音ボットを呼ぶ", "録音ボットを呼ぶ", "ボットは会議に参加して録音だけを行います。", "会議URL"],
    import: [
      "録音・文字起こしを取り込む",
      "取り込む",
      "音声ファイルや、貼り付けた文字起こしを取り込めます。",
      "会議名",
    ],
    remove: [
      "会議を削除しますか？",
      "削除する",
      "「導入打ち合わせ」の記録が削除されます。この操作は取り消せません。",
    ],
    edit: ["会議名を編集", "変更を保存", "会議履歴に表示する名前を変更します。", "会議名"],
    mic: ["音声の確認", "確認を開始", "マイクとブラウザから音が入るかを確認します。"],
    event: ["予定の詳細", "閉じる", "Google カレンダーの情報と myrec 専用のメモは分けて扱います。"],
  };
  all("[data-open]")
    .filter((b) => !screen.contains(b))
    .forEach(
      (btn) =>
        (btn.onclick = () => {
          const key = btn.dataset.open,
            [title, action, copy, label] = dialogs[key];
          $("#dialog-title").textContent = key === "event" ? btn.querySelector("strong").textContent : title;
          const content = $(".dialog-body");
          content.replaceChildren(make("p", copy));
          if (key === "event") content.prepend(make("strong", btn.querySelector("small").textContent));
          if (label) {
            const field = make("label", label, "mm-field"),
              input = make("input", null, "mm-input");
            input.placeholder = key === "bot" ? "https://meet.example.com/…" : "導入打ち合わせ";
            field.append(input);
            content.append(field);
          }
          $("#dialog-action").textContent = action;
          $("#dialog-action").className = "mm-btn " + (key === "remove" ? "mm-danger" : "mm-primary");
          dialog.showModal();
        }),
    );
  all("[data-close]").forEach((b) => (b.onclick = () => dialog.close()));
  $("#dialog-action").onclick = () => {
    dialog.close();
    notice("見本を閉じました");
  };
  theme("light");
  route();
})();
