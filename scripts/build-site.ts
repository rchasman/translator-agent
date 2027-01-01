import { mkdir, readdir, rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import locales from "../www/data/locales.json";

const start = performance.now();
const { values } = parseArgs({
  args: process.argv.slice(2), options: { out: { type: "string" }, serve: { type: "boolean" } },
});
const out = resolve(values.out ?? "www-out");
const template = await Bun.file("www/index.html").text();
const json = JSON.stringify(locales);
const hash = new Bun.CryptoHasher("sha256").update(json).digest("hex").slice(0, 16);
const data = `/data/locales-${hash}.json`;
const favicon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#09090b"/><path d="M6 9l8 7-8 7m10 0h10" fill="none" stroke="#34d399" stroke-width="3"/></svg>';

if (out === resolve("www-out")) {
  await rm(out, { recursive: true, force: true });
} else {
  // A user-supplied path may contain unrelated files. Never recursively delete it.
  await mkdir(out, { recursive: true });
  if ((await readdir(out)).length) throw new Error(`Expected an empty output directory: ${out}`);
}
const [scripts, styles] = await Promise.all([
  Bun.build({
    entrypoints: ["www/js/app.js"], outdir: `${out}/js`, splitting: true, minify: true,
    naming: { entry: "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]" }, target: "browser",
  }),
  Bun.build({ entrypoints: ["www/css/style.css"], minify: true, target: "browser" }),
]);
const app = scripts.outputs.find(file => file.kind === "entry-point");
const cssFile = styles.outputs[0];
if (!scripts.success || !styles.success || !app || !cssFile) {
  throw new AggregateError([...scripts.logs, ...styles.logs], "Site bundling failed");
}
const entry = `/js/${basename(app.path)}`;
const css = (await cssFile.text()).trim();
const showcase = ["en", "ja", "ar", "de", "fr", "es", "ko", "hi"];

const pathFor = (code: string) => code === "en" ? "/" : `/${code}`;

function render(locale: typeof locales[number]) {
  const { code, native, name, dir, script } = locale;
  const details = [native === name ? null : name, code, script === name ? null : script, dir.toUpperCase()]
    .filter(Boolean).map(part => ` · ${part}`).join("");
  const pills = showcase.concat(showcase.includes(code) ? [] : [code]).map(item =>
    `<a href="${pathFor(item)}" data-code="${item}"${item === code ? ' aria-current="page"' : ''}>${item}</a>`
  ).join("");
  const values: Record<string, unknown> = {
    ...locale, ...locale.texts, wordBreak: locale.wordBreak ?? "normal", details, entry, data, canonical: pathFor(code),
  };
  return template.replace(/\{\{([\w-]+)\}\}/g, (_, key: string) => {
    if (key === "css") return css;
    if (key === "pills") return pills;
    if (values[key] == null) throw new Error(`Missing ${code} field ${key}`);
    return Bun.escapeHTML(String(values[key]));
  });
}

await Promise.all([
  Bun.write(out + data, json),
  Bun.write(`${out}/favicon.svg`, favicon),
  ...locales.map(locale => {
    const folder = locale.code === "en" ? out : `${out}/${locale.code}`;
    return Bun.write(`${folder}/index.html`, render(locale));
  }),
]);
console.log(`Built ${locales.length} pages in ${(performance.now() - start).toFixed(1)}ms`);

if (values.serve) {
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 4321,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const path = pathname.includes(".") ? pathname : `${pathname.replace(/\/$/, "")}/index.html`;
      const file = Bun.file(out + path);
      return await file.exists() ? new Response(file) : new Response("Not found", { status: 404 });
    },
  });
  console.log(server.url.href);
}
