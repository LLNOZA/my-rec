// iPhone 版の議題エディタを 1 つのローカル HTML にまとめる。外部のページは読み込まない。
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const ui = new URL("../../app/ui/", import.meta.url);
const { build } = createRequire(new URL("package.json", ui))("esbuild");
const { outputFiles } = await build({
  absWorkingDir: fileURLToPath(ui), entryPoints: ["src/iosPrep.tsx"],
  bundle: true, minify: true, write: false, outdir: "dist", jsx: "automatic",
  target: "safari17", define: { "process.env.NODE_ENV": '"production"' },
});
const read = ext => outputFiles.find(file => file.path.endsWith(ext)).text;
const html = `<!doctype html><html lang="ja" class="mm"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob: https:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>${read(".css")}</style><body><div id="root"></div><script>${read(".js").replace(/<\/script/gi,"<\\/script")}</script></body></html>`;
writeFileSync(process.argv[2], html);
