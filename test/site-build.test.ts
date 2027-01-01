import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { ALL_LOCALES } from "../src/locales.ts";

const textIds = [
  "t-hero", "t-sub", "t-gap", "t-shift", "t-shift-body", "t-how", "t-how-body",
  "t-proof", "t-proof-body", "t-cta", "t-foot",
];

test("build:site ships 70 complete static pages with lazy text fitting", async () => {
  const out = mkdtempSync(join(tmpdir(), "translator-site-"));
  try {
    const site = "https://example.org";
    const build = Bun.spawnSync(["bun", "run", "build:site", "--out", out], {
      env: { ...process.env, SITE_URL: `${site}///` },
    });
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    const home = await Bun.file(`${out}/index.html`).text();
    const data = home.match(/name="ta-locales" content="(\/data\/locales-[\w-]+\.json)"/)?.[1];
    expect(data).toBeDefined();
    const json = await Bun.file(`${out}${data}`).text();
    expect(json).not.toMatch(/71|७१|၇၁|৭১|۷۱|٧١|７１/);
    const locales: { code: string; texts: Record<string, string>; description: string }[] = JSON.parse(json);
    expect(locales).toHaveLength(70);
    expect(locales.map(l => l.code).sort()).toEqual(["en", ...ALL_LOCALES].sort());
    expect(home.match(/<style>(.*?)<\/style>/s)?.[1]).toContain("touch-action:manipulation");
    expect(home).not.toContain("user-scalable=no");
    expect(home).toContain('<meta property="og:locale" content="en_US">');
    expect(home).toContain('<link rel="describedby" type="application/json" href="/.well-known/agent.json">');
    expect(home).toContain("AI Transcreation for Global Websites, Not Just Translation");
    const image = await Bun.file(`${out}/og.png`).bytes();
    expect([...image.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const header = new DataView(image.buffer, image.byteOffset);
    expect([header.getUint32(16), header.getUint32(20)]).toEqual([1200, 630]);
    const robots = await Bun.file(`${out}/robots.txt`).text();
    expect(robots).toContain(`Sitemap: ${site}/sitemap.xml`);
    for (const bot of ["*", "GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot"]) {
      expect(robots).toContain(`User-agent: ${bot}`);
    }
    const sitemap = await Bun.file(`${out}/sitemap.xml`).text();
    const urls = sitemap.match(/<url>.*?<\/url>/gs) ?? [];
    expect(urls).toHaveLength(70);
    const paths = ["/", ...ALL_LOCALES.map(code => `/${code}`)];
    const alternates = paths.map(path => `hreflang="${path.slice(1) || "en"}" href="${site}${path}"`);
    alternates.push(`hreflang="x-default" href="${site}/"`);
    alternates.sort();
    const links = (markup: string) => Array.from(markup.match(/hreflang="[^"]+" href="[^"]+"/g) ?? []).sort();
    expect(urls.map(url => url.match(/<loc>(.*?)<\/loc>/)?.[1]).sort()).toEqual(paths.map(path => site + path).sort());
    for (const url of urls) {
      expect(links(url)).toEqual(alternates);
    }
    const brief = await Bun.file(`${out}/llms.txt`).text();
    const full = await Bun.file(`${out}/llms-full.txt`).text();
    expect(brief).toContain(`${site}/llms-full.txt`);
    expect(brief).toMatch(/AI transcreation/i);
    const mcp = await Bun.file(`${out}/.well-known/mcp.json`).json();
    expect(mcp).toMatchObject({ command: "bunx", args: ["translator-agent", "mcp"], transport: "stdio" });
    const names = ["extract_segments", "quote_translation", "translate_project", "build_localized", "verify_catalog", "list_payment_rails"];
    expect(mcp.tools).toHaveLength(names.length);
    for (const name of names) {
      expect(full).toContain(name);
      expect(mcp.tools).toContainEqual(expect.objectContaining({ name, description: expect.any(String),
        inputSchema: expect.objectContaining({ properties: expect.any(Object) }) }));
    }
    const agent = await Bun.file(`${out}/.well-known/agent.json`).json();
    expect(agent).toMatchObject({ name: "translator-agent", description: expect.stringMatching(/transcreation/i) });
    for (const { code, texts, description } of locales) {
      expect(Object.keys(texts).sort()).toEqual([...textIds].sort());
      expect(Object.values(texts).every(text => text.trim())).toBe(true);
      expect(description).not.toMatch(/[<>]/);
      const html = code === "en" ? home : await Bun.file(`${out}/${code}/index.html`).text();
      const dir = ["ar", "fa", "he", "ur"].includes(code) ? "rtl" : "ltr";
      expect(html).toContain(`<html lang="${code}" dir="${dir}">`);
      expect(html).toContain(`<h1 id="t-hero">${Bun.escapeHTML(texts["t-hero"] ?? "")}</h1>`);
      expect(html.match(/<style>(.*?)<\/style>/s)?.[1]).toMatch(/\{[^}]+:[^}]+\}/);
      const canonical = site + (code === "en" ? "/" : `/${code}`);
      expect(html).toContain(`<link rel="canonical" href="${canonical}">`);
      expect(html).toContain(`<meta property="og:url" content="${canonical}">`);
      expect(html).toContain(`<meta property="og:image" content="${site}/og.png">`);
      expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
      expect(html).toContain(`<meta name="twitter:image" content="${site}/og.png">`);
      expect(links(html)).toEqual(alternates);
      const graph = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)?.[1] ?? "")["@graph"];
      expect(graph).toContainEqual(expect.objectContaining({ "@type": "SoftwareApplication", description: expect.stringMatching(/transcreation/i) }));
      expect(graph).toContainEqual(expect.objectContaining({ "@type": "FAQPage", mainEntity: expect.arrayContaining([
        expect.objectContaining({ name: expect.stringMatching(/transcreation/i) }),
      ]) }));
      expect(full).toContain(`](${canonical})`);
      expect(html).toMatch(/<a href="\/ja"[^>]*>ja<\/a>/);
      expect(html).not.toMatch(/body\s*\{[^}]*opacity:\s*0|fonts\.googleapis\.com/);
    }
    const entry = home.match(/src="(\/js\/app-[\w-]+\.js)"/)?.[1];
    expect(entry).toBeDefined();
    const script = Bun.file(`${out}${entry}`);
    expect(script.size).toBeLessThan(10_000);
    expect(Bun.gzipSync(await script.bytes()).byteLength).toBeLessThan(4096);
    const chunk = (await script.text()).match(/import\(["']\.\/(chunk-[\w-]+\.js)["']\)/)?.[1];
    expect(chunk).toBeDefined();
    expect(await Bun.file(`${out}/js/${chunk}`).text()).toContain("measureText");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("initialization including idle time defers locales and fitting until language intent", async () => {
  const requests: string[] = [];
  const listeners = new Map<string, () => void>();
  const node = {
    children: [], querySelectorAll: () => [],
    addEventListener: (name: string, handler: () => void) => listeners.set(name, handler),
  };
  const document = { ...node, documentElement: node, querySelector: () => node };
  const source = await Bun.file("www/js/app.js").text();
  // Run the real entry without network access. Treat dynamic imports as requests, too.
  runInNewContext(source.replace(/\bimport\(/g, "loadChunk("), {
    document, location: { href: "https://example.org/" }, URL,
    ResizeObserver: class { observe() {} },
    window: {}, setTimeout: (callback: () => void) => callback(),
    fetch: async () => { requests.push("locales"); return { ok: true, json: () => [] }; },
    loadChunk: async () => { requests.push("fit"); },
  });
  expect(requests).toEqual([]);
  listeners.get("pointerover")?.();
  expect(requests.sort()).toEqual(["fit", "locales"]);
});
