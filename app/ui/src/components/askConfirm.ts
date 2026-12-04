/** 確かめる画面（はい・いいえ）。Mac アプリの WebView では window.confirm が出ずに「いいえ」になるので、こちらを使う */
export function askConfirm(body: string, opts: { title?: string; ok?: string; danger?: boolean } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const d = document.createElement("dialog");
    d.className = "confirm";
    const h = document.createElement("h2");
    h.textContent = opts.title ?? "確認";
    const p = document.createElement("p");
    p.textContent = body;
    const box = document.createElement("div");
    box.className = "dialog-actions";
    const done = (v: boolean) => {
      if (d.open) d.close();
      d.remove();
      resolve(v);
    };
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "btn btn-md";
    cancel.textContent = "やめる";
    cancel.onclick = () => done(false);
    const ok = document.createElement("button");
    ok.type = "button";
    ok.className = `btn btn-md ${opts.danger ? "btn-danger-fill" : "btn-primary"}`;
    ok.textContent = opts.ok ?? "OK";
    ok.onclick = () => done(true);
    box.append(cancel, ok);
    d.append(h, p, box);
    d.addEventListener("cancel", (x) => {
      x.preventDefault();
      done(false);
    });
    document.body.appendChild(d);
    d.showModal();
    ok.focus();
  });
}
