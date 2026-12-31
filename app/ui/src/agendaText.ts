import { prepNotesToDoc, stripPrepImages, type NNode } from "./notesMarkdown";

/** リスト内の改行は同じ議題の続き。リンク名の途中で書式が変わっても URL は一度だけ添える。 */
function plainText(nodes: NNode[]): string {
  const href = (n: NNode) => n.marks?.find((m) => m.type === "link")?.attrs?.href;
  let text = "";
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const url = href(n);
    let label = n.type === "hardBreak" ? " " : n.text ?? "";
    if (url) {
      while (i + 1 < nodes.length && href(nodes[i + 1]) === url) label += nodes[++i].text ?? "";
      if (label !== url) label += `（${url}）`;
    }
    text += label;
  }
  return text.trim();
}

// 旧入力欄で手書きした行頭記号。年、金額、小数、負数の数字には触れない。
const legacyBullet = /^(?:[・•*]|-(?![\d０-９¥￥$])|\d{1,3}(?:[、)）]|\.(?![\d０-９])))\s*/;

/** 議題の件数と共有文に使う本文。送信側で番号を振るので、編集用の書式は外す。 */
export function agendaLines(agenda: string): string[] {
  const lines: string[] = [];
  function visit(node: NNode, prefix = "") {
    const children = node.content ?? [];
    if (node.type === "codeBlock") {
      for (const line of stripPrepImages(children[0]?.text ?? "").split("\n")) {
        if (line.trim()) lines.push(line.trim());
      }
    } else if (node.type === "paragraph" || node.type === "heading") {
      let body = plainText(children);
      if (!children[0]?.marks?.some((m) => m.type === "code")) {
        body = body.replace(legacyBullet, "");
        if (/^(?:#{1,6}|[・•*+\s-]+|\[[ xX]?\]|[☐☑])$/.test(body)) return;
      }
      if (body) lines.push(prefix + body);
    } else {
      const check = node.type === "taskItem" ? (node.attrs?.checked ? "☑ " : "☐ ") : "";
      for (const child of children) visit(child, check);
    }
  }
  visit(prepNotesToDoc(agenda));
  return lines;
}
