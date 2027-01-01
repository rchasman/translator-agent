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

    const locales: {
      code: string; script: string; fontStack: string; texts: Record<string, string>; description: string; brand: string;
      ui: Record<string, string>;
      wm: { k: "dot"; w: number; h: number; d: string } | { k: "text"; t: string };
    }[] = JSON.parse(json);
    expect(JSON.stringify(locales.map(({ wm, ...locale }) => locale))).not.toMatch(/71|७१|၇၁|৭১|۷۱|٧١|７１/);
    expect(home.match(/<(?:script[^>]* src=|link rel="icon"|img |iframe |link rel="(?:preload|stylesheet|modulepreload)")/g)).toHaveLength(2);
    const labels: Record<string, string> = {
      en: "translator-agent", de: "Übersetzer-Agent", ru: "агент-переводчик", he: "סוכן-תרגום",
      ja: "翻訳エージェント", ar: "وكيل الترجمة",
    };
    expect(locales).toHaveLength(70);
    expect(locales.map(l => l.code).sort()).toEqual(["en", ...ALL_LOCALES].sort());
    expect(home.match(/<style>(.*?)<\/style>/s)?.[1]).toContain("touch-action:manipulation");
    const css = home.match(/<style>(.*?)<\/style>/s)?.[1] ?? "";
    expect(css).toMatch(/pre\{[^}]*white-space:pre[;}]/);
    expect(css).toMatch(/pre\{[^}]*overflow-x:auto/);
    expect(css).not.toMatch(/text-wrap:(pretty|balance)/);
    expect(css).toMatch(/\.quickstart\{[^}]*flex-wrap:nowrap/);
    expect(css).toMatch(/\.quickstart\{[^}]*flex-direction:column/);
    expect(css).toMatch(/\[role=tab\]\{[^}]*white-space:nowrap/);
    expect(css).toMatch(/\.links\{[^}]*white-space:nowrap/);
    expect(css).toMatch(/\.nuance tr\{[^}]*grid-template-columns:/);
    expect(css).toMatch(/\.nuance tbody span\[data-ui\]\{[^}]*display:block/);
    expect(home).not.toContain("user-scalable=no");
    expect(home).toContain('<meta property="og:locale" content="en_US">');
    expect(home).toContain('<link rel="describedby" type="application/json" href="/.well-known/agent.json">');
    expect(home).toContain("AI Transcreation for Global Websites, Not Just Translation");
    const image = await Bun.file(`${out}/og.png`).bytes();
    expect([...image.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const header = new DataView(image.buffer, image.byteOffset);
    expect([header.getUint32(16), header.getUint32(20)]).toEqual([1200, 630]);
    const robots = await Bun.file(`${out}/robots.txt`).text();
    const skill = await Bun.file("skills/translator-agent/SKILL.md").text();
    expect(skill).toMatch(/^---\nname: translator-agent\ndescription: .+\n---\n/);
    expect(await Bun.file(`${out}/skill.md`).text()).toBe(skill);
    const skillUrl = `${site}/skill.md`;
    expect(robots).toContain(skillUrl);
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
    expect(brief).toContain(skillUrl);
    expect(full).toContain(skillUrl);
    expect(brief).toMatch(/AI transcreation/i);
    const mcp = await Bun.file(`${out}/.well-known/mcp.json`).json();
    expect(mcp).toMatchObject({ command: "bunx", args: ["translator-agent", "mcp"], transport: "stdio" });
    const names = ["extract_segments", "quote_translation", "translate_project", "build_localized", "verify_catalog", "list_payment_rails"];
    expect(mcp.tools).toHaveLength(names.length);
    for (const name of names) {
      expect(full).toContain(name);
      expect(skill).toContain(name);
      expect(home).toContain(`<code>${name}</code>`);
      expect(mcp.tools).toContainEqual(expect.objectContaining({ name, description: expect.any(String),
        inputSchema: expect.objectContaining({ properties: expect.any(Object) }) }));
    }
    const agent = await Bun.file(`${out}/.well-known/agent.json`).json();
    expect(mcp.skillUrl).toBe(skillUrl);
    expect(agent.skillUrl).toBe(skillUrl);
    expect(agent).toMatchObject({ name: "translator-agent", description: expect.stringMatching(/transcreation/i) });
    for (const { code, script, fontStack, texts, ui, description, brand, wm } of locales) {
      expect(Object.keys(texts).sort()).toEqual([...textIds].sort());
      expect(Object.values(texts).every(text => text.trim())).toBe(true);
      expect(description).not.toMatch(/[<>]/);
      const html = code === "en" ? home : await Bun.file(`${out}/${code}/index.html`).text();
      const dir = ["ar", "fa", "he", "ur"].includes(code) ? "rtl" : "ltr";
      expect(html).not.toMatch(/@font-face|\.(?:ttf|woff2?)\b/);
      expect(brand.trim()).not.toBe("");
      if (labels[code]) expect(brand).toBe(labels[code]);
      expect(html).toContain(`class="brand" href="/" data-code="en" aria-label="${Bun.escapeHTML(brand)}"`);
      expect(html).toContain('<svg class="mark" aria-hidden="true"');
      if (["en", "de", "ru", "he"].includes(code)) expect(wm.k).toBe("dot");
      if (["ja", "ar"].includes(code)) expect(wm.k).toBe("text");
      if (wm.k === "dot") {
        expect(wm.d).toMatch(/^M[0-9mh -]+$/);
        expect(html).toContain(`<svg class="wm-dot" viewBox="0 0 ${wm.w} ${wm.h}"><path d="${wm.d}"`);
      } else {
        expect(wm.t).toBe(brand);
        expect(html).toContain(`<span class="wm-text" lang="${code}" dir="${dir}">${Bun.escapeHTML(brand)}</span>`);
      }
      expect(html).toContain(`<html lang="${code}" dir="${dir}" translate="no" class="notranslate">`);
      expect(html).toContain('<meta name="google" content="notranslate">');
      if (["Latin", "Cyrillic", "Greek"].includes(script)) {
        expect(fontStack).not.toMatch(/system-ui|-apple-system/);
        expect(fontStack).toStartWith('"Helvetica Neue", Arial');
      }
      const header = html.match(/<header[^>]*>(.*?)<\/header>/s)?.[1] ?? "";
      expect([...header.matchAll(/<nav[^>]*>(.*?)<\/nav>/gs)].flatMap(match =>
        Array.from(match[1]?.matchAll(/data-code="([^"]+)"/g) ?? [], link => link[1])
      )).toEqual(["en", "ja", "ar", "de", "fr", "es", "ko", "hi"]);
      expect(header).toMatch(/<a class="icon-link" href="https:\/\/github.com\/rchasman\/translator-agent"[^>]*aria-label="GitHub">\s*<svg[^>]*width="17" height="17"[^>]*><path d="[^"]+"\/><\/svg>\s*<\/a>\s*<button id="all"/);
      expect(header.trim()).toEndWith(`<button id="all" aria-haspopup="dialog" aria-label="Switch language (70 available)"><span id="active-code">${code}</span></button>`);
      expect(html).toContain(`<h1 id="t-hero">${Bun.escapeHTML(texts["t-hero"] ?? "")}</h1>`);
      expect(html.match(/<style>(.*?)<\/style>/s)?.[1]).toMatch(/\{[^}]+:[^}]+\}/);
      expect(html).toContain('<link rel="alternate" type="text/markdown" title="Agent Skill" href="/skill.md">');
      expect(html).toContain('<section id="start" class="workbench">');
      const nuance = html.match(/<section class="nuance">(.*?)<\/section>/s)?.[1] ?? "";
      expect(nuance).toContain('<bdi lang="fa">«۷۵ میلیون تومن کارت‌به‌کارت کن»</bdi>');
      expect(nuance).toContain('<bdi lang="ja">お名前カード</bdi>');
      expect(nuance).toContain('<bdi lang="ar">شريك حياتك</bdi>');
      const keys = ["title", "sub", "col_src", "col_lit", "col_tr", "col_why", "why_1", "why_2", "why_3", "why_4", "why_5", "why_6"];
      for (const key of keys) {
        const value = ui[`nuance_${key}`] ?? "";
        expect(value.trim()).not.toBe("");
        expect(nuance).toContain(Bun.escapeHTML(value));
      }
      if (code === "en") expect(nuance).toContain("Nuance in Production");
      if (code === "ja") expect(nuance).toContain("直訳の罠");
      if (code === "ar") expect(nuance).toContain("فخ الترجمة الحرفية");
      const tabs = [...html.matchAll(/<button role="tab" id="([\w-]+)" aria-controls="([\w-]+)" aria-selected="(true|false)"[^>]*>([^<]+)<\/button>/g)];
      expect(tabs).toHaveLength(4);
      if (code === "en") expect(tabs.map(tab => tab[4])).toEqual(["Hosted", "CLI (BYOK)", "MCP", "Agent Skill"]);
      if (code === "ja") expect(html).toContain("30秒ではじめられます");
      if (code === "ar") expect(html).toContain("ابدأ خلال 30 ثانية");
      expect(html).not.toContain("Vercel Workflows");
      expect(html).not.toContain("Vercel Blob");
      for (const [index, [, tab, panel, selected]] of tabs.entries()) {
        expect(selected).toBe(String(index === 0));
        expect(html).toContain(`role="tabpanel" id="${panel}" aria-labelledby="${tab}"`);
      }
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
    expect(script.size).toBeLessThan(8_000);
    expect(Bun.gzipSync(await script.bytes()).byteLength).toBeLessThan(3_500);
    const chunk = (await script.text()).match(/import\(["']\.\/(chunk-[\w-]+\.js)["']\)/)?.[1];
    expect(chunk).toBeDefined();
    const fitter = await Bun.file(`${out}/js/${chunk}`).text();
    expect(fitter).toContain("measureText");
    expect(fitter).toContain("scrollHeight");
    const entryText = await script.text();
    expect(entryText).toContain("paddingLeft");
    expect(entryText).toContain("paddingRight");
    expect(entryText).toContain("letterSpacing");
    expect(entryText).toContain("scrollWidth");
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
