// node check.mjs で共通CSSの公開トークン・配色・選択表示を確認する。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = file => readFileSync(new URL(['components.css', 'tokens.css'].includes(file) ? '../../app/ui/src/mono-mint/' + file : file, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const tokens = css('tokens.css');
const blocks = [...tokens.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
function palette(selector) {
  const rule = blocks.find(([, name]) => selector.test(name.trim()));
  assert(rule, '配色の定義がありません ' + selector);
  return Object.fromEntries([...rule[2].matchAll(/--([\w-]+)\s*:\s*([^;}]+)/g)].map(([, key, value]) => [key, value.trim()]));
}
const light = palette(/^\.mm$/);
const dark = palette(/^:where\(html\[data-theme="dark"\]/);
const gray = palette(/^:where\(html\[data-dark="gray"\]/);
assert.deepEqual(palette(/^:where\(html:not\(/), dark, 'OS連動と手動のダーク配色が異なります');

const required = [
  'surface', 'sunken', 'line', 'ink', 'muted', 'action', 'on-action', 'mint', 'mint-ink',
  'mint-soft', 'mint-on-action', 'danger', 'sans', 'mono',
  ...[1, 2, 3, 4, 5, 6, 8, 10].map(n => 'space-' + n),
  'radius-sm', 'radius-md', 'radius-lg', 'height-sm', 'height-md', 'height-lg',
  'text-title', 'text-section', 'text-body', 'text-control', 'text-meta', 'text-small',
];
for (const key of required) assert(light['mm-' + key], '必須トークンがありません --mm-' + key);
for (const file of ['components.css', 'patterns.css', 'guide.css']) {
  const source = css(file);
  for (const [, key] of source.matchAll(/var\(\s*--(mm-[\w-]+)/g)) {
    assert(light[key], file + ' が未定義の --' + key + ' を参照しています');
  }
  if (file === 'components.css') {
    assert.doesNotMatch(source, /\bborder-(?:left|right|inline-start|inline-end)(?:-(?:width|color|style))?\s*:|\bbox-shadow\s*:[^;}]*\binset\b/i,
      '選択表示に片側の罫線・内側の影を使わないでください');
  }
}

function luminance(hex) {
  assert.match(hex, /^#[\da-f]{6}$/i, '配色は6桁のHEX値で指定してください');
  const [r, g, b] = hex.slice(1).match(/../g).map(s => parseInt(s, 16) / 255)
    .map(x => x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}
for (const [theme, colors] of Object.entries({ light, dark: { ...light, ...dark }, gray: { ...light, ...dark, ...gray } })) {
  const resolve = key => colors[key]?.replace(/^var\(--([\w-]+)\)$/, (_, name) => resolve(name));
  const check = (fg, bg) => {
    const [a, b] = [fg, bg].map(key => luminance(resolve('mm-' + key)));
    const ratio = (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
    assert(ratio >= 4.5, theme + ' ' + fg + ' / ' + bg + ' のコントラスト不足 ' + ratio.toFixed(2));
  };
  for (const bg of ['surface', 'sunken', 'mint-soft']) {
    for (const fg of ['ink', 'muted', 'mint-ink', 'danger']) check(fg, bg);
  }
  check('on-action', 'action');
}
console.log('Mono Mint OK｜必須トークン ' + required.length + '件、CSS参照、3配色の文字コントラスト、片側の帯');
