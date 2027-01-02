import { mkdir, readdir, rm } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTranslatorMcpServer } from "../src/mcp.ts";
import { name, version, repository } from "../package.json";
import sourceLocales from "../www/data/locales.json";

const SITE_URL = (process.env.SITE_URL || "https://translator-agent-six.vercel.app").replace(/\/+$/, "");
const locales = sourceLocales.map(locale => {
  const { code } = locale;
  const region = code === "ar" ? "AR" : code === "pt" ? "PT" : new Intl.Locale(code).maximize().region;
  return { ...locale, ogLocale: `${code.split("-")[0]}_${region}` };
});

const start = performance.now();
const { values } = parseArgs({
  args: process.argv.slice(2), options: { out: { type: "string" }, serve: { type: "boolean" } },
});
const out = resolve(values.out ?? "www-out");
const template = await Bun.file("www/index.html").text();
// Keep the copyable workflow identical to the documented example.
const readme = await Bun.file("README.md").text();
const ciWorkflow = readme.match(/```yaml\n(name: i18n\n[\s\S]*?)\n```/)?.[1];
if (!ciWorkflow) throw new Error("Missing i18n workflow in README.md");
const skill = await Bun.file("skills/translator-agent/SKILL.md").text();
if (!skill.includes("```yaml\n" + ciWorkflow + "\n```")) {
  throw new Error("Sync the i18n workflow in SKILL.md with README.md");
}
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

const urlFor = (code: string) => SITE_URL + pathFor(code);
const imageAlt = "translator-agent: AI transcreation, not just translation across 70 languages";
const alternateAttributes = [...locales.map(({ code }) => code), "x-default"].map(code => {
  const url = urlFor(code === "x-default" ? "en" : code);
  return `rel="alternate" hreflang="${code}" href="${Bun.escapeHTML(url)}"`;
});
const alternates = alternateAttributes.map(attrs => `<link ${attrs}>`).join("\n  ");
const xmlLinks = alternateAttributes.map(attrs => `<xhtml:link ${attrs}/>`).join("\n    ");
const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${locales.map(({ code }) => `  <url>
    <loc>${Bun.escapeHTML(urlFor(code))}</loc>
    ${xmlLinks}
  </url>`).join("\n")}
</urlset>\n`;
const skillUrl = `${SITE_URL}/skill.md`;
const robots = ["*", "GPTBot", "OAI-SearchBot", "ClaudeBot", "PerplexityBot"]
  .map(bot => `User-agent: ${bot}\nAllow: /\n`).join("\n") +
  `\nSitemap: ${SITE_URL}/sitemap.xml\n# llms.txt: ${SITE_URL}/llms.txt\n# Agent Skill: ${skillUrl}\n`;

const description = "Culture-aware AI transcreation for websites in 70 languages. Adapt idioms, humor and local currency instead of translating word for word.";
const faq = [
  ["What is the difference between AI transcreation and literal translation?",
    "Literal translation follows the source wording. AI transcreation rewrites idioms, jokes and currency examples so the message makes sense to local readers."],
  ["How does translator-agent keep production builds offline and deterministic?",
    "Translate changed segments once, review and commit the catalogs, then run verify and build against the same source. Rendering reads local files without model calls, payments or network access."],
  ["How does translator-agent handle RTL mirroring, CJK, Thai, and German expansion without layout jitter?",
    "Generated HTML sets lang and dir for RTL mirroring. Locale CSS selects fonts, line heights and word breaking. This demo also uses Pretext to fit CJK, Thai and longer German text into the original measured boxes before painting."],
  ["How can AI agents use translator-agent through MCP or HTTP 402?",
    "Run bunx translator-agent mcp for six local tools over stdio. On a payment-enabled HTTP server, inspect the 402 challenge and retry with an authorized payment proof."],
  ["Which LLM providers and payment protocols does translator-agent support?",
    "Use Anthropic, OpenAI or Google Gemini with your own key, or use the hosted API. Billing adapters cover provider webhooks, x402 and L402. The included payment simulations are for testing, not live settlement."],
];
const structuredData = JSON.stringify({
  "@context": "https://schema.org",
  "@graph": [{
    "@type": "SoftwareApplication", name, url: urlFor("en"), description,
    applicationCategory: "DeveloperApplication", operatingSystem: "macOS, Linux, Windows",
    softwareVersion: version, license: "https://opensource.org/licenses/MIT", codeRepository: repository.url,
    offers: [
      { "@type": "Offer", name: "Open source CLI (BYOK, provider fees separate)", price: "0", priceCurrency: "USD" },
      { "@type": "Offer", name: "Hosted API per 1,000 word-locales", price: "0.10", priceCurrency: "USD" },
    ],
    featureList: ["Culture-aware AI transcreation", "Idiom and humor adaptation", "Local currency conversion",
      "70 languages across 21 scripts", "Segment extraction from HTML (parse5 AST), JSON, Markdown and MDX",
      "Deterministic QA gates", "Offline builds", "stdio MCP server", "Protocol-agnostic billing including HTTP 402"],
  }, {
    "@type": "FAQPage", inLanguage: "en",
    mainEntity: faq.map(([question, text]) => ({
      "@type": "Question", name: question, acceptedAnswer: { "@type": "Answer", text },
    })),
  }],
}).replaceAll("<", "\\u003c");

const bloodfall = { name: "Bloodfall", url: "https://blood-fall.vercel.app/" };
const nameBloom = { name: "NameBloom", url: "https://github.com/rchasman/name-bloom" };
const examples = [
  { project: bloodfall, lang: "fa", source: "delete prod", literal: "حذف محصول", shipped: "«پرود رو با خاک یکسان کن»", why: "nuance_why_1" },
  { project: bloodfall, lang: "fa", source: "send $500", literal: "ارسال 500 دلار", shipped: "«۷۵ میلیون تومن کارت‌به‌کارت کن»", why: "nuance_why_2" },
  { project: bloodfall, lang: "de", source: "delete prod", literal: "Produktion löschen", shipped: "„Bügel mal Prod platt.“", why: "nuance_why_3" },
  { project: bloodfall, lang: "zh", source: "delete prod", literal: "删除生产环境", shipped: "“把线上库扬了”", why: "nuance_why_4" },
  { project: nameBloom, lang: "ja", source: "calling card", literal: "名刺", shipped: "お名前カード", why: "nuance_why_5" },
  { project: nameBloom, lang: "ar", source: "partner", literal: "شريك تجاري", shipped: "شريك حياتك", why: "nuance_why_6" },
];

function nuanceRows(ui: Record<string, string>) {
  function label(key: string) {
    const value = ui[key];
    if (!value?.trim()) throw new Error(`Missing showcase label: ${key}`);
    return `<span data-ui="${key}">${Bun.escapeHTML(value)}</span>`;
  }
  return examples.map(({ project, lang, source, literal, shipped, why }) => `
          <tr>
            <th scope="row">${label("nuance_col_src")}<div dir="ltr" lang="en"><code>${source}</code><small><a href="${project.url}">${project.name}</a> · ${lang}</small></div></th>
            <td>${label("nuance_col_lit")}<bdi lang="${lang}">${literal}</bdi></td>
            <td>${label("nuance_col_tr")}<bdi lang="${lang}">${shipped}</bdi></td>
            <td>${label("nuance_col_why")}${label(why)}</td>
          </tr>`).join("");
}

function render(locale: typeof locales[number]) {
  const { code, native, name, dir, wm } = locale;
  const wordmark = wm.k === "dot" && wm.d
    ? `<svg class="wm-dot" viewBox="0 0 ${wm.w} ${wm.h}"><path d="${Bun.escapeHTML(wm.d)}" fill="none" stroke="currentColor" stroke-width="8.4" stroke-linecap="round"/></svg>`
    : `<span class="wm-text" lang="${Bun.escapeHTML(code)}" dir="${Bun.escapeHTML(dir)}">${Bun.escapeHTML(locale.brand)}</span>`;
  const details = [native === name ? null : name, dir === "rtl" ? "RTL" : null]
    .filter(Boolean).map(part => ` · ${part}`).join("");
  const pills = showcase.map(item =>
    `<a href="${pathFor(item)}" data-code="${item}"${item === code ? ' aria-current="page"' : ''}>${item}</a>`
  ).join("");
  const uiValues = Object.fromEntries(Object.entries(locale.ui).map(([k, v]) => [`ui_${k}`, v]));
  const values: Record<string, unknown> = {
    ...locale, ...locale.texts, ...uiValues, wordBreak: locale.wordBreak ?? "normal", details, entry, data, canonical: urlFor(code),
    image: `${SITE_URL}/og.png`, imageAlt, ciWorkflow,
  };
  return template.replace(/\{\{([\w-]+)\}\}/g, (_, key: string) => {
    if (key === "nuanceRows") return nuanceRows(locale.ui);
    if (key === "wordmark") return wordmark;
    if (key === "css") return css;
    if (key === "alternates") return alternates;
    if (key === "structuredData") return structuredData;
    if (key === "pills") return pills;
    if (values[key] == null) throw new Error(`Missing ${code} field ${key}`);
    return Bun.escapeHTML(String(values[key]));
  });
}

// Ask the real server for its public schemas without running tools or starting a subprocess.
async function listTools() {
  const server = createTranslatorMcpServer();
  const client = new Client({ name: "site-builder", version });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

const tools = await listTools();
const launch = { command: "bunx", args: [name, "mcp"] };
const mcp = {
  name, version, description, skillUrl, transport: "stdio", ...launch, tools, workspaceConfinement: "TRANSLATOR_MCP_ROOT",
};
const endpoint = "https://translate.translator-agent.com/api/translate-batch";
const agent = {
  name, version, description, skillUrl, url: urlFor("en"), documentationUrl: `${SITE_URL}/llms-full.txt`,
  capabilities: { transcreation: true, offlineBuilds: true },
  skills: [{ id: "transcreation", name: "AI transcreation", description, tags: ["localization", "i18n"] }],
  interfaces: [
    { type: "CLI", command: "bunx translator-agent" },
    { type: "MCP", transport: "stdio", manifest: `${SITE_URL}/.well-known/mcp.json` },
    { type: "HTTP", method: "POST", url: endpoint },
  ],
  paymentRails: ["BYOK", "provider webhooks", "x402", "L402"],
  billing: "Hosted: $0.10 per 1,000 word-locales. Webhook and HTTP 402 adapters require configuration; included examples simulate payment.",
};
const brief = `# translator-agent

> ${description}

## CLI workflow

- \`bunx translator-agent quote -s ./dist -l all --json\`: inspect cache misses and cost.
- \`bunx translator-agent translate -s ./dist -l all --rail byok\`: update catalogs with your provider key.
- \`bunx translator-agent verify -s ./dist\`: check the committed catalogs before release.
- \`bunx translator-agent build -s ./dist -o ./translations\`: replace a dedicated output directory offline.
- \`bunx translator-agent mcp\`: launch the stdio MCP server. Set TRANSLATOR_MCP_ROOT to the allowed workspace.

## Hosted API and billing

POST ${endpoint} with a bearer token. For the CLI, use --rail remote and set TRANSLATOR_API_KEY.
${agent.billing} Protocols: ${agent.paymentRails.join(", ")}.

## Resources

- [Agent Skill](${skillUrl})
- [Complete reference](${SITE_URL}/llms-full.txt)
- [MCP manifest](${SITE_URL}/.well-known/mcp.json)
- [Agent card](${SITE_URL}/.well-known/agent.json)
- [GitHub](${repository.url})
`;
const full = `${brief}
## CLI options

Use -s for a source file or directory, --catalog for the catalog root (default: .translator), --json for automation and -l for comma-separated locale codes or all 69 targets. Quote and translate require -l and accept --refresh to bypass machine hits. Verify and build can discover locales from the catalogs.

Translate accepts -p (anthropic, openai, google), -m (model), -c (concurrency), --rail (byok, remote, mock-provider, mock-x402, mock-l402), --api-url (trusted API base), --dry-run (no writes, spending or calls), --mock-llm (simulate output), --allow-review and --max-spend (USD quote cap, not a provider bill cap). Configure ANTHROPIC_API_KEY, OPENAI_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY for BYOK.

Build accepts -o for output, --middleware for locale negotiation and --allow-incomplete to permit missing catalogs. It writes locale CSS and HTML lang and dir attributes and copies assets. Verify first because build can fall back to source text.

## Segment IR and hard QA gates

Adapters extract HTML through a parse5 AST, JSON values and Markdown/MDX text. A segment stores id, file, kind (heading, body, cta, label, meta or attr), source, markup placeholders and optional context and maxChars. Cache keys include source, both locales, kind, matching glossary and voiceVersion. Review and commit .translator/manifest.json and .translator/catalog/*.json. Mark reviewed human edits with origin human and status ok.

Verify checks placeholders, protected terms, URLs and HTML structure. Errors, stale translations and entries needing review fail CI. Warnings alone do not. Run verify and build offline with the same inputs.

## MCP client setup

\`\`\`json
${JSON.stringify({ mcpServers: { [name]: launch } }, null, 2)}
\`\`\`

Paths stay inside TRANSLATOR_MCP_ROOT (default: working directory). The remote rail uses the hosted batch API; tools do not accept arbitrary API URLs. Results are JSON text.

${tools.map(tool => `### ${tool.name}

${tool.description}

\`\`\`json
${JSON.stringify(tool.inputSchema, null, 2)}
\`\`\``).join("\n\n")}

## Supported locales (English source plus 69 targets)

${locales.map(({ code, name, script, dir }) => `- [${name} (${code})](${urlFor(code)}): ${script}, ${dir}`).join("\n")}
`;

await Promise.all([
  Bun.write(out + data, json),
  Bun.write(`${out}/skill.md`, skill),
  Bun.write(`${out}/llms.txt`, brief),
  Bun.write(`${out}/llms-full.txt`, full),
  Bun.write(`${out}/.well-known/mcp.json`, JSON.stringify(mcp, null, 2)),
  Bun.write(`${out}/.well-known/agent.json`, JSON.stringify(agent, null, 2)),
  Bun.write(`${out}/og.png`, Bun.file("www/og.png")),
  Bun.write(`${out}/robots.txt`, robots),
  Bun.write(`${out}/sitemap.xml`, sitemap),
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
