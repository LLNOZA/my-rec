(() => {
  // この画面例はメモリ内のサンプルデータだけを使う。
  const app = document.getElementById("product-preview");
  const $ = (s) => app.querySelector(s),
    all = (s) => Array.from(app.querySelectorAll(s));
  const el = (tag, txt, cls) => {
    const n = document.createElement(tag);
    if (txt != null) n.textContent = txt;
    if (cls) n.className = cls;
    return n;
  };
  const button = (txt, fn, cls) => {
    const b = el("button", txt, cls);
    b.onclick = fn;
    return b;
  };
  const press = (b, on) => b.setAttribute("aria-pressed", String(!!on));
  const check = (text, on, cb) => {
    const label = el("label", null, "mm-check"),
      input = el("input");
    input.type = "checkbox";
    input.checked = on;
    input.onchange = () => cb(input.checked);
    label.append(input, el("span", text));
    return label;
  };
  const norm = (s) => s.normalize("NFKC").toLowerCase().trim();
  const DAY = 86400000,
    base = Date.UTC(2026, 11, 30),
    d = (n) => new Date(base + n * DAY),
    wd = "日月火水木金土";
  const dayname = (n) =>
    d(n).getUTCMonth() + 1 + "月" + d(n).getUTCDate() + "日（" + wd[d(n).getUTCDay()] + "）";
  const iso = (n) => d(n).toISOString().slice(0, 10),
    idx = (s) => Math.round((Date.parse(s + "T00:00:00Z") - base) / DAY);
  const monday = (n) => n - ((d(n).getUTCDay() + 6) % 7);
  const two = (n) => String(n).padStart(2, "0"),
    hm = (m) => two(Math.floor(m / 60)) + ":" + two(m % 60);
  const history = [
    {
      name: "開発チーム朝会",
      day: 0,
      start: 570,
      len: 28,
      who: ["佐藤", "田中", "田辺"],
      kinds: ["字幕", "要約"],
      summary: "カレンダーの修正を優先",
      lines: ["予定が重なるときの表示を先に直す。", "次回のリリース前に全員で動作を確認する。"],
      tasks: ["田中さんが修正案を共有する", "田辺さんが確認会を設定する"],
      memo: "確認会では週表示と日表示を両方見る。",
      quotes: [
        "予定を重ねて登録すると、件名が読みにくいです。",
        "カレンダーの修正を優先しましょう。",
        "次のリリース前に確認会を開きます。",
      ],
    },
    {
      name: "北山商事 導入打ち合わせ",
      day: -1,
      start: 840,
      len: 60,
      who: ["高橋", "森", "田辺"],
      kinds: ["字幕", "録音", "要約"],
      summary: "4月の全社導入に向けた準備",
      lines: [
        "4月1日に全社での利用を開始する。",
        "2月に営業部の10名で先行導入する。",
        "データ移行には2週間を確保する。",
      ],
      tasks: ["田辺さんが導入スケジュール案を共有する", "森さんが先行利用者を選ぶ"],
      memo: "次回は先行導入の対象者と、移行中に使えない機能を確認する。",
      quotes: [
        "全社で使い始めるのは4月1日でお願いします。",
        "先に営業部の10名で試しましょう。2月なら動けます。",
        "データ移行には2週間必要です。日程案をまとめて共有します。",
      ],
    },
    {
      name: "デザインレビュー",
      day: -2,
      start: 660,
      len: 60,
      who: ["木村", "田辺"],
      kinds: ["字幕", "録画", "要約"],
      summary: "会議履歴とノートを横に並べる",
      lines: ["会議の一覧からノートを直接開けるようにする。", "予定は週カレンダーで確認する。"],
      tasks: ["木村さんが試作画面を共有する"],
      memo: "小さい画面での折り返しもチェック。",
      quotes: ["履歴は左側に残しておきたいです。", "予定はカレンダーで全体を見渡したいですね。"],
    },
    {
      name: "企画ミーティング",
      day: -7,
      start: 780,
      len: 60,
      who: ["田中", "田辺"],
      kinds: ["字幕", "要約"],
      summary: "導入事例の取材先を選定",
      lines: ["事例取材を2社に依頼する。", "来月の展示会で事例を紹介する。"],
      tasks: ["田中さんが取材の依頼文を書く"],
      memo: "展示会用のパネルの締め切りも確認する。",
      quotes: ["2社にインタビューをお願いしましょう。", "来月の展示会に間に合わせたいですね。"],
    },
  ];
  const calendars = ["チーム", "社外の予定", "myrec の会議記録"];
  const ev = (name, day, start, len, cal = 0, who = ["田辺", "木村"], link = -1) => ({
    name,
    day,
    start,
    len,
    cal,
    who,
    link,
  });
  const events = [
    ev("週次定例", -2, 540, 60),
    ev("デザインレビュー", -2, 660, 60, 0, history[2].who, 2),
    ev("採用面談", -2, 930, 60, 1, ["田辺", "高橋"]),
    ev("企画会議", -1, 630, 90),
    ev("北山商事 導入打ち合わせ", -1, 840, 60, 1, history[1].who, 1),
    ev("開発チーム朝会", 0, 570, 30, 0, history[0].who, 0),
    ev("パートナー定例", 0, 660, 60, 1, ["田辺", "藤田"]),
    ev("来期の計画", 0, 810, 90, 0, ["田中", "佐藤", "田辺"]),
    ev("資料レビュー", 0, 960, 60),
    ev("年末振り返り", 1, 600, 90),
    ev("北山商事 進捗確認", 1, 870, 60, 1, history[1].who),
    ev("企画ミーティング", -7, 780, 60, 0, history[3].who, 3),
    ev("年初の全体会", 5, 600, 90),
    ev("北山商事 定例", 6, 840, 60, 1, history[1].who),
  ];
  const fields = ["参加者", "要約", "記録の種類（字幕・録音・録画・要約）", "長さ"];
  let page = 1,
    fold = false,
    selected = 1,
    kind = "すべて",
    cols = [true, true, true, true],
    filters = [true, true, true],
    reading = false,
    mode = "週",
    anchor = 0,
    activeEvent = null,
    editingEvent = null,
    back = null,
    rate = 0;
  const current = () => history[selected];
  const textMatch = (h, q) =>
    norm([h.name, ...h.who, h.summary, h.memo, ...h.lines, ...h.tasks, ...h.quotes].join(" ")).includes(q);
  const modes = ["日", "週", "月", "リスト"];
  const fieldCheck = () =>
    $(".checks").replaceChildren(
      ...fields.map((s, i) =>
        check(s, cols[i], (on) => {
          cols[i] = on;
          drawHistory();
        }),
      ),
    );
  const calCheck = () =>
    $(".cal-checks").replaceChildren(
      ...calendars.map((s, i) =>
        check(s, filters[i], (on) => {
          filters[i] = on;
          drawCal();
        }),
      ),
    );
  const btns = all(".filters button"),
    person = $(".people select");
  for (const p of new Set(history.flatMap((h) => h.who))) person.append(new Option(p, p));
  function drawHistory() {
    const q = norm($("#mh-q").value),
      list = $(".mr-entries");
    const found = history.filter(
      (h) =>
        (kind === "すべて" || h.kinds.includes(kind)) &&
        (!person.value || h.who.includes(person.value)) &&
        textMatch(h, q),
    );
    if (found.length && !found.includes(current())) {
      selected = history.indexOf(found[0]);
      reading = false;
    }
    list.replaceChildren();
    $(".count").textContent = found.length + "件";
    $("#clear").hidden = !(q || person.value || kind !== "すべて");
    btns.forEach((b) => press(b, kind === b.textContent));
    let group = "";
    for (const h of found) {
      const key = h.day === 0 ? "今日" : h.day >= -2 ? "今週" : "先週";
      if (group !== key) {
        group = key;
        list.append(el("h4", key));
      }
      const b = button(null, () => {
        selected = history.indexOf(h);
        reading = false;
        if (app.clientWidth <= 710) {
          fold = true;
          showList();
        }
        drawHistory();
        (fold ? $(".mr-fold") : $(".mr-entries [aria-pressed=true]"))?.focus({ preventScroll: true });
      });
      b.classList.add("mm-item");
      press(b, h === current());
      const stamp = el("small");
      stamp.append(
        el(
          "span",
          d(h.day).getUTCMonth() +
            1 +
            "/" +
            d(h.day).getUTCDate() +
            " " +
            hm(h.start) +
            (cols[3] ? " · " + h.len + "分" : ""),
        ),
      );
      if (cols[2]) stamp.append(el("span", h.kinds.join(" · ")));
      b.append(stamp, el("strong", h.name));
      if (cols[0]) b.append(el("span", h.who.join("、"), "meta"));
      if (cols[1]) b.append(el("span", h.summary, "meta"));
      if (q && !norm(b.textContent).includes(q)) b.append(el("span", "発言・メモ・要約に一致", "meta hit"));
      list.append(b);
    }
    $("#empty").hidden = !!found.length;
    $("article").hidden = !found.length;
    if (!found.length) list.append(button("絞り込みを解除", reset, "mm-btn mm-ghost"));
    if (found.length) drawNote();
  }
  function drawNote() {
    const h = current();
    $("#when").textContent = dayname(h.day) + "　" + hm(h.start) + " – " + hm(h.start + h.len);
    $("#duration").textContent = h.len + "分";
    $("#meeting-title").textContent = h.name;
    $(".mr-faces").replaceChildren(...h.who.map((p) => el("b", p[0])));
    $(".mr-guests>span").textContent = h.who.join("、");
    $(".mr-topics ol").replaceChildren(...h.lines.map((t) => el("li", t)));
    h.done ??= [];
    const progress = () =>
      ($("#progress").textContent = h.done.filter(Boolean).length + " / " + h.tasks.length + " 完了");
    $(".mr-context-body").replaceChildren(
      ...h.tasks.map((t, i) =>
        check(t, !!h.done[i], (on) => {
          h.done[i] = on;
          progress();
        }),
      ),
    );
    progress();
    $(".memo p").textContent = h.memo || "メモを追加";
    $(".memo p").hidden = false;
    $(".memo textarea").hidden = true;
    $("#edit span").textContent = "編集";
    $(".recording").hidden = !h.kinds.includes("録音") && !h.kinds.includes("録画");
    $("#length").textContent = two(h.len) + ":00";
    $(".mr-transcript select").replaceChildren(
      new Option("すべての話者", ""),
      ...h.who.map((s) => new Option(s, s)),
    );
    $("#ts-search").value = "";
    switchNote();
  }
  function switchNote() {
    press($("#summary"), !reading);
    press($("#transcript"), reading);
    $(".mr-body").hidden = reading;
    $(".mr-transcript").hidden = !reading;
    if (reading) drawQuotes();
  }
  function drawQuotes() {
    const h = current(),
      q = norm($("#ts-search").value),
      speaker = $(".mr-transcript select").value;
    const lines = h.quotes
      .map((s, i) => {
        const who = h.who[i % h.who.length];
        if ((speaker && who !== speaker) || !norm(s).includes(q)) return null;
        const p = el("p");
        p.append(el("b", who + "　" + ["02:14", "08:36", "14:27"][i]), document.createTextNode(s));
        return p;
      })
      .filter(Boolean);
    $(".quotes").replaceChildren(...(lines.length ? lines : [el("p", "該当する字幕はありません。")]));
  }
  function reset() {
    kind = "すべて";
    person.value = "";
    $("#mh-q").value = "";
    drawHistory();
  }
  btns.forEach(
    (b) =>
      (b.onclick = () => {
        kind = b.textContent;
        drawHistory();
      }),
  );
  $("#mh-q").oninput = drawHistory;
  person.onchange = () => {
    drawHistory();
  };
  $("#clear").onclick = reset;
  $("#summary").onclick = () => {
    reading = false;
    switchNote();
  };
  $("#transcript").onclick = () => {
    reading = true;
    switchNote();
  };
  $("#ts-search").oninput = drawQuotes;
  $(".mr-transcript select").onchange = drawQuotes;
  $("#edit").onclick = () => {
    const ta = $(".memo textarea"),
      p = $(".memo p");
    if (ta.hidden) {
      ta.value = current().memo;
      ta.hidden = false;
      p.hidden = true;
      ta.focus();
      $("#edit span").textContent = "完了";
    } else {
      p.textContent = current().memo || "メモを追加";
      ta.hidden = true;
      p.hidden = false;
      $("#edit span").textContent = "編集";
    }
  };
  $(".memo textarea").oninput = (e) => (current().memo = e.target.value);
  $("#speed").onclick = () => {
    rate = (rate + 1) % 4;
    $("#speed").textContent = [1, 1.25, 1.5, 2][rate] + "×";
  };
  $("#linked").onclick = () => {
    const item = events.find((e) => e.link === selected);
    if (item) {
      anchor = item.day;
      mode = "週";
      $("#cal-search").value = "";
      filters[item.cal] = true;
      setPage(0);
      showEvent(item);
    }
  };
  $("#reset-cols").onclick = () => {
    cols = fields.map(() => true);
    fieldCheck();
    drawHistory();
  };
  function showList() {
    $("#mr-hist").hidden = fold;
    $(".meeting").classList.toggle("closed", fold);
    const b = $(".mr-fold"),
      label = fold ? "一覧を表示" : "一覧を閉じる";
    b.setAttribute("aria-label", label);
    b.setAttribute("aria-expanded", String(!fold));
    b.title = label;
  }
  $(".mr-fold").onclick = () => {
    fold = !fold;
    showList();
  };
  function setPage(n) {
    page = n;
    $(".meeting").hidden = $(".meeting-tools").hidden = $(".mr-fold").hidden = n === 0;
    $(".calendar").hidden = $(".calendar-tools").hidden = n === 1;
    if (n) {
      showList();
      drawHistory();
    } else drawCal();
    app.dispatchEvent(new CustomEvent("screenchange", { detail: n ? "meetings" : "calendar" }));
  }
  app.addEventListener("showexample", (e) => setPage(e.detail === "calendar" ? 0 : 1));
  // カレンダーの各表示は同じ予定と記録を使う
  const visibleEvents = (search = true) =>
    events.filter(
      (e) =>
        (filters[e.cal] || (filters[2] && e.link >= 0)) &&
        (!search || norm(e.name + e.who.join(" ")).includes(norm($("#cal-search").value))),
    );
  const timeOf = (e) => hm(e.start) + " – " + hm(e.start + e.len);
  const toDay = (n) => {
    anchor = n;
    mode = "日";
    drawCal();
  };
  const go = (step) => {
    if (mode === "月") {
      const t = d(anchor);
      anchor = (Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + step, 1) - base) / DAY;
    } else anchor += step * (mode === "日" ? 1 : 7);
    drawCal();
  };
  $("#prev").onclick = () => go(-1);
  $("#next").onclick = () => go(1);
  $("#today").onclick = () => {
    anchor = 0;
    if (mode === "リスト") mode = "日";
    drawCal();
  };
  $("#cal-search").oninput = drawCal;
  all(".cal-tools .switch button").forEach(
    (b) =>
      (b.onclick = () => {
        mode = b.textContent;
        drawCal();
      }),
  );
  function drawCal() {
    const small = app.clientWidth <= 640,
      view = small && mode === "週" ? "日" : mode,
      grid = $(".schedule"),
      when = d(anchor);
    const from = view === "週" ? monday(anchor) : anchor,
      days = view === "週" ? 7 : 1;
    const pool = visibleEvents(),
      inDay = (n) => pool.filter((e) => e.day === n).sort((a, b) => a.start - b.start);
    const first = (Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), 1) - base) / DAY;
    const heading = when.getUTCFullYear() + "年" + (when.getUTCMonth() + 1) + "月";
    all(".cal-tools .switch button").forEach((b) => {
      press(b, b.textContent === view);
      b.hidden = small && b.textContent === "週";
    });
    $("#period").textContent =
      view === "日"
        ? dayname(anchor)
        : view === "リスト"
          ? "新しい順"
          : view === "週" && d(from).getUTCMonth() !== d(from + 6).getUTCMonth()
            ? d(from).getUTCMonth() +
              1 +
              "月" +
              d(from).getUTCDate() +
              "日 〜 " +
              (d(from + 6).getUTCMonth() + 1) +
              "月" +
              d(from + 6).getUTCDate() +
              "日"
            : heading;
    $("#prev").hidden = $("#next").hidden = view === "リスト";
    grid.replaceChildren();
    let count = 0;
    if (view === "月") {
      grid.className = "schedule month";
      for (const k of "月火水木金土日") grid.append(el("span", k));
      const end = (Date.UTC(when.getUTCFullYear(), when.getUTCMonth() + 1, 0) - base) / DAY;
      for (let n = monday(first); n <= monday(end) + 6; n++) {
        const items = inDay(n),
          b = button(null, () => toDay(n), n === 0 ? "today" : "");
        if (n < first || n > end) b.style.opacity = ".52";
        else count += items.length;
        b.append(el("strong", String(d(n).getUTCDate())));
        if (items.length)
          b.append(
            el(
              "small",
              small
                ? items.length + "件"
                : items[0].name + (items.length > 1 ? " ほか" + (items.length - 1) + "件" : ""),
            ),
          );
        b.setAttribute("aria-label", dayname(n) + " " + items.length + "件");
        grid.append(b);
      }
    } else if (view === "リスト") {
      grid.className = "schedule";
      count = pool.length;
      for (const e of pool.sort((a, b) => b.day - a.day || b.start - a.start)) {
        const b = button(null, () => showEvent(e), "agenda-row");
        b.append(el("span", dayname(e.day)), el("span", timeOf(e)), el("strong", e.name));
        grid.append(b);
      }
      if (!count) grid.append(el("p", "条件に合う予定はありません。"));
    } else {
      grid.className = "schedule week";
      grid.style.setProperty("--days", days);
      const entries = pool.filter((e) => e.day >= from && e.day < from + days);
      const startHour = Math.min(9, ...entries.map((e) => Math.floor(e.start / 60))),
        endHour = Math.max(18, ...entries.map((e) => Math.ceil((e.start + e.len) / 60)));
      const height = endHour - startHour + " * var(--hour)";
      grid.append(el("div", "", "clock-title"));
      for (let n = from; n < from + days; n++) {
        const b = button(null, () => toDay(n), "day-title" + (n === 0 ? " today" : ""));
        b.append(el("span", wd[d(n).getUTCDay()]), el("strong", String(d(n).getUTCDate())));
        b.setAttribute("aria-label", dayname(n) + "の日表示");
        grid.append(b);
      }
      const clock = el("div", null, "timecol");
      clock.style.height = "calc(" + height + ")";
      for (let h = startHour; h < endHour; h++) {
        const s = el("span", hm(h * 60));
        s.style.top = "calc(" + (h - startHour) + " * var(--hour) + 3px)";
        clock.append(s);
      }
      grid.append(clock);
      for (let n = from; n < from + days; n++) {
        const col = el("div", null, "daycol" + ([6, 0].includes(d(n).getUTCDay()) ? " weekend" : ""));
        col.style.height = "calc(" + height + ")";
        for (let h = startHour; h < endHour; h++) {
          const s = button(null, () => newEvent(n, h * 60), "slot");
          s.setAttribute("aria-label", dayname(n) + " " + hm(h * 60) + " に予定を作成");
          col.append(s);
        }
        const items = inDay(n);
        for (const e of items) {
          count++;
          const b = button(
            null,
            () => showEvent(e),
            "mm-event event" +
              (e.cal === 1 ? " mm-external" : "") +
              (e.len >= 60 ? " long" : days === 1 ? " short" : ""),
          );
          b.style.top = "calc(" + (e.start / 60 - startHour) + " * var(--hour) + 2px)";
          b.style.height = "calc(" + e.len / 60 + " * var(--hour) - 4px)";
          const others = items.filter((a) => a.start < e.start + e.len && a.start + a.len > e.start);
          if (others.length > 1) {
            b.style.left = "calc(" + (100 * others.indexOf(e)) / others.length + "% + 2px)";
            b.style.width = "calc(" + 100 / others.length + "% - 4px)";
          }
          b.append(el("strong", e.name));
          if (e.len >= 60 || days === 1)
            b.append(el("small", days === 7 && app.clientWidth < 750 ? hm(e.start) : timeOf(e)));
          b.title = e.name + "　" + timeOf(e);
          b.setAttribute("aria-label", b.title);
          col.append(b);
        }
        grid.append(col);
      }
    }
    $(".cal-foot span").textContent = count + "件" + (!count ? "　表示する予定がありません" : "");
  }
  const titles = {
    mic: "音声の確認",
    record: "今すぐ記録",
    bot: "録音ボットを呼ぶ",
    import: "録音・文字起こしを取り込む",
    fields: "履歴に表示する項目",
    ask: "AI に聞く",
    export: "字幕を書き出す",
    more: "その他の操作",
    rename: "名前を変更",
    replace: "検索と置換",
    play: "再生プレビュー",
    free: "空き日程",
    calendars: "月・カレンダーを選ぶ",
    new: "予定を作成",
    event: "予定の詳細",
  };
  const overlay = $("#overlay");
  function popup(type, title) {
    if (!overlay.open) back = document.activeElement;
    all("[data-pane]").forEach((item) => (item.hidden = !item.dataset.pane.split(" ").includes(type)));
    $("#dialogtitle").textContent = title || titles[type];
    $("#feedback").hidden = true;
    if (type === "fields") fieldCheck();
    if (type === "rename") $("#rename").value = current().name;
    if (type === "replace") $("#find-word").value = $("#ts-search").value;
    if (type === "calendars") {
      $("#datepick").value = iso(anchor);
      calCheck();
    }
    if (type === "free") {
      const box = $(".free-times");
      box.replaceChildren();
      for (let n = monday(anchor); n < monday(anchor) + 5; n++) {
        let cursor = 540;
        const slots = [];
        for (const e of visibleEvents(false)
          .filter((e) => e.day === n)
          .sort((a, b) => a.start - b.start)) {
          if (Math.min(e.start, 1080) - cursor >= 60)
            slots.push(hm(cursor) + "–" + hm(Math.min(e.start, 1080)));
          cursor = Math.max(cursor, e.start + e.len);
        }
        if (1080 - cursor >= 60) slots.push(hm(cursor) + "–18:00");
        box.append(el("p", dayname(n) + "　" + (slots.join(" / ") || "空きなし")));
      }
    }
    overlay.classList.toggle("wide", type === "event");
    if (!overlay.open) overlay.showModal();
    $("#close").focus({ preventScroll: true });
  }
  function closePopup() {
    overlay.close();
    if (back?.isConnected) back.focus({ preventScroll: true });
  }
  function feedback(t) {
    $("#feedback").hidden = false;
    $("#feedback").textContent = t;
  }
  $("#close").onclick = closePopup;
  overlay.onclick = (e) => {
    if (e.target === overlay) closePopup();
  };

  all("[data-dismiss]").forEach((b) => (b.onclick = closePopup));
  all("[data-open]").forEach(
    (b) =>
      (b.onclick = () => {
        if (b.dataset.open === "new") return newEvent(anchor, 600);
        if (b.closest("[data-pane=event]")) {
          $("#recName").value = activeEvent.name;
          $("#recUrl").value = "https://meet.example.com/abc-defg-hij";
        }
        popup(b.dataset.open);
      }),
  );
  all("[data-demo]").forEach(
    (b) =>
      (b.onclick = () => {
        if (b.closest("[data-pane=bot]") && !/^https?:[/][/][^ ]+/.test($("#recUrl").value)) {
          feedback("会議URLを入力してください。");
          $("#recUrl").focus();
          return;
        }
        feedback("プレビューのため、" + b.dataset.demo + "は実行しません。");
      }),
  );
  const recButtons = all(".rec-mode button");
  function recMode(n) {
    recButtons.forEach((b, i) => press(b, i === n));
    $("#rec-hint").textContent = n
      ? "この端末のマイクだけを使い、OpenAI で文字にします。録音中は画面をつけておいてください。停止すると音声も保存します。"
      : "OpenAI で文字にします。Chrome・Edge で会議のタブを選んで「タブの音声も共有する」をオンにしてください。";
  }
  recButtons.forEach((b, i) => (b.onclick = () => recMode(i)));
  recMode(0);
  $("#rename-save").onclick = () => {
    const name = $("#rename").value.trim();
    if (!name) return feedback("会議名を入力してください。");
    current().name = name;
    drawHistory();
    closePopup();
  };
  $("#replace-now").onclick = () => {
    const a = $("#find-word").value,
      b = $("#replace-word").value;
    if (!a || !current().quotes.some((t) => t.includes(a))) return feedback("一致する文字がありません。");
    current().quotes = current().quotes.map((s) => s.split(a).join(b));
    $("#ts-search").value = "";
    drawQuotes();
    closePopup();
  };
  $("#datepick").onchange = (e) => {
    if (e.target.value) {
      anchor = idx(e.target.value);
      if (mode === "リスト") mode = "日";
      drawCal();
    }
  };
  function showEvent(e) {
    activeEvent = e;
    $("#ev-when").textContent = calendars[e.cal] + "　" + dayname(e.day) + "　" + timeOf(e);
    $("#ev-who").textContent = "参加者　" + e.who.join("、");
    $("#ev-linked").hidden = e.link < 0;
    $("#ev-agenda").value =
      e.agenda ??
      (e.who.includes("高橋")
        ? ["導入日程の確認", "先行利用者の選定", "データ移行の進め方"].join(String.fromCharCode(10))
        : "");
    $("#ev-agenda").placeholder = "議題を1行ずつ入力";
    $("#ev-note").value = e.note ?? "";
    $("#ev-note").placeholder = "AI に伝えておきたい背景";
    popup("event", e.name);
  }
  $("#ev-agenda").oninput = (e) => (activeEvent.agenda = e.target.value);
  $("#ev-note").oninput = (e) => (activeEvent.note = e.target.value);
  $("#ev-linked").onclick = () => {
    closePopup();
    selected = activeEvent.link;
    reading = false;
    kind = "すべて";
    person.value = "";
    $("#mh-q").value = "";
    fold = false;
    setPage(1);
  };
  function newEvent(n, t, source = null, edit = false) {
    editingEvent = edit ? source : null;
    $("#new-name").value = source?.name || "";
    $("#new-at").value = iso(n) + "T" + hm(t);
    $("#new-length").value = String(source?.len || 60);
    $("#new-add").textContent = edit ? "プレビューを更新" : "プレビューに追加";
    popup("new", edit ? "予定を編集" : source ? "予定を複製" : "予定を作成");
  }
  $("#ev-edit").onclick = () => newEvent(activeEvent.day, activeEvent.start, activeEvent, true);
  $("#ev-copy").onclick = () => newEvent(activeEvent.day, activeEvent.start, activeEvent);
  $("#new-add").onclick = () => {
    const raw = $("#new-at").value,
      name = $("#new-name").value.trim();
    if (!raw || !name) return feedback("件名と開始日時を入力してください。");
    const n = idx(raw.slice(0, 10)),
      t = Number(raw.slice(11, 13)) * 60 + Number(raw.slice(14, 16)),
      len = Number($("#new-length").value);
    if (t + len > 1440) return feedback("このプレビューでは同じ日のうちに終了する時間を選べます。");
    if (editingEvent) Object.assign(editingEvent, { name, day: n, start: t, len });
    else events.push(ev(name, n, t, len));
    filters[editingEvent?.cal || 0] = true;
    anchor = n;
    $("#cal-search").value = "";
    closePopup();
    drawCal();
  };
  let lastWidth = app.clientWidth;
  new ResizeObserver(() => {
    if (app.clientWidth !== lastWidth) {
      lastWidth = app.clientWidth;
      if (page === 0) drawCal();
    }
  }).observe(app);
  setPage(1);
})();
