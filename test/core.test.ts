import { expect, test } from "bun:test";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ALL_LOCALES, resolveLocales } from "../src/locales.ts";
import { generateLocaleCSS, generateLocaleStylesheet, getLocaleStyle, isRTL } from "../src/locale-styles.ts";
import { generateMiddleware } from "../src/middleware-gen.ts";
import { resolveModel, type ProviderConfig } from "../src/provider.ts";
import type { ScannedFile } from "../src/scanner.ts";
import { buildUserPrompt, runTranslationJobs, TranslationSchema } from "../src/translator.ts";
import { translateRemote } from "../src/remote.ts";
import { NextRequest, NextResponse } from "../api/node_modules/next/server.js";
import { RequestSchema } from "../api/lib/translate.ts";
import { writeResults } from "../src/writer.ts";

function localeSelector(source: string) {
  const fragment = source.slice(source.indexOf("const LOCALES"), source.indexOf("export function middleware"));
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(fragment);
  const run = new Function("request", `${js}\nreturn getPreferredLocale(request);`);
  return (header?: string): string => run({ headers: new Headers(header ? { "accept-language": header } : {}) });
}

test("generated middleware negotiates complete language tags and finite weights", () => {
  const source = generateMiddleware(["gu", "es", "pt", "pt-BR", "zh-CN", "zh-TW", "ja", "ar", "he", "fa", "ur"]);
  const preferred = localeSelector(source);
  expect(preferred("pt-BR")).toBe("pt-BR");
  expect(preferred("zh-HK")).toBe("zh-TW");
  expect(preferred("zh-SG")).toBe("zh-CN");
  expect(preferred("ja-JP")).toBe("ja");
  expect(preferred("g,e,, -XX")).toBe("en");
  expect(preferred("ja;q=0.3,ar;q=0.9")).toBe("ar");
  expect(preferred("ja;q=0.3,ar;q=bad")).toBe("ar");
  expect(preferred("xx")).toBe("en");
  expect(preferred()).toBe("en");
  expect(source).toContain('new Set<string>(["ar","he","fa","ur"])');
  expect(source).toContain("github.com/rchasman/translator-agent");
});

test("locale styles select fonts, layout and middleware direction by script", () => {
  const rtl = ["ar", "he", "fa", "ur"];
  const ltr = ["ja", "zh-TW", "th", "my", "ru", "de"];
  const locales = [...ltr, ...rtl];
  const css = generateLocaleStylesheet(locales);
  for (const locale of locales) {
    const dir = rtl.includes(locale) ? "rtl" : "ltr";
    expect(isRTL(locale)).toBe(dir === "rtl");
    expect(getLocaleStyle(locale).dir).toBe(dir);
    expect(generateLocaleCSS(locale)).toContain(`direction: ${dir}`);
    expect(css).toContain(`[lang="${locale}"]`);
  }
  expect(css.match(/direction: rtl/g)).toHaveLength(4);
  expect(generateLocaleCSS("ar")).toContain("font-size: 110%");
  expect(generateLocaleCSS("he")).toContain("Noto Sans Hebrew");
  expect(generateLocaleCSS("ur")).toContain("Noto Nastaliq Urdu");
  expect(getLocaleStyle("ja").script).toBe("cjk");
  expect(generateLocaleCSS("ja")).toContain("Noto Sans JP");
  expect(generateLocaleCSS("zh-TW")).toContain("Noto Sans TC");
  expect(generateLocaleCSS("th")).toContain("word-break: keep-all");
  expect(generateLocaleCSS("my")).toContain("line-height: 2.2");
  expect(getLocaleStyle("ru").script).toBe("cyrillic");
  expect(getLocaleStyle("de").script).toBe("latin");
  const preferred = localeSelector(generateMiddleware(locales));
  expect(isRTL(preferred("j,ar"))).toBe(true);
});

test("writer replaces existing HTML language and direction and ships static assets", async () => {
  const root = await mkdtemp(join(tmpdir(), "translator-agent-"));
  try {
    const output = join(root, "out");
    const asset = { absolutePath: join(root, "site.css"), relativePath: "assets/site.css" };
    await Bun.write(asset.absolutePath, "body {}");
    const file: ScannedFile = {
      relativePath: "index.html", absolutePath: join(root, "index.html"), type: "html", content: "Hello",
    };
    const locales = ["ar", "ja"];
    const results = locales.map((locale) => ({
      file, locale, translated: `<html class="site" lang='en' dir="ltr">${locale}</html>`,
    }));
    const stats = await writeResults(results, [asset], output, locales);
    expect(stats).toEqual({ translated: 2, copied: 2, middleware: true });
    const read = (...parts: string[]) => Bun.file(join(output, ...parts)).text();
    for (const locale of locales) {
      const dir = locale === "ar" ? "rtl" : "ltr";
      expect(await read(locale, "index.html")).toBe(`<html lang="${locale}" dir="${dir}" class="site">${locale}</html>`);
      expect(await read(locale, "_locale.css")).toContain(`direction: ${dir}`);
      expect(await read(locale, asset.relativePath)).toBe("body {}");
    }
    expect(await read("_locales.css")).toContain('[lang="ja"]');
    expect(await read("middleware.ts")).toContain('new Set<string>(["ar"])');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prompts preserve source structure and hosted translations must match the output schema", async () => {
  const file: ScannedFile = {
    type: "json", content: '{"hello":"Hi {{name}}"}', relativePath: "en.json", absolutePath: "/en.json",
  };
  const prompt = buildUserPrompt("fr", file);
  expect(prompt).toContain("Target locale: fr");
  expect(prompt).toContain("preserve keys exactly");
  expect(prompt).toContain(file.content);
  expect(buildUserPrompt("fr", { type: "html", content: "<b>Hi</b>" })).toContain("Preserve all HTML tags");
  expect(buildUserPrompt("fr", { type: "markdown", content: "**Hi**" })).toContain("Preserve all markdown syntax");
  expect(TranslationSchema.parse({ translated: "Bonjour" })).toEqual({ translated: "Bonjour" });
  expect(TranslationSchema.safeParse({ translated: 123 }).success).toBe(false);
  expect(TranslationSchema.safeParse({}).success).toBe(false);

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({ translated: 123 }),
  });
  try {
    const { results, failures } = await translateRemote({ apiUrl: server.url.origin, files: [file], locales: ["fr"] });
    expect(results).toEqual([]);
    expect(failures[0]?.error).toContain("translated");
  } finally {
    server.stop(true);
  }
});

test("middleware forwards locale headers and leaves English and static paths in place", () => {
  const source = generateMiddleware(["fr", "zh-CN", "zh-TW", "ar"]);
  const body = source.slice(source.indexOf("const LOCALES")).replaceAll("export ", "");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(body);
  const run = new Function("NextResponse", "request", `${js}\nreturn middleware(request);`);
  function route(language: string, path = "/about"): Headers {
    const request = new NextRequest(`https://example.org${path}`, { headers: { "accept-language": language } });
    return run(NextResponse, request).headers;
  }
  for (const language of ["en-US,en;q=0.9,fr;q=0.8", "fr;q=0"]) {
    const headers = route(language);
    expect(headers.get("x-middleware-next")).toBe("1");
    expect(headers.has("x-middleware-rewrite")).toBe(false);
    expect(headers.get("x-locale")).toBe("en");
    expect(headers.get("x-middleware-request-x-locale")).toBe("en");
    expect(headers.get("x-middleware-request-x-dir")).toBe("ltr");
  }
  for (const variant of ["zh-HK", "zh-MO", "zh-Hant"]) {
    expect(route(variant).get("x-middleware-rewrite")).toBe("https://example.org/zh-TW/about");
  }
  const arabic = route("ar");
  expect(arabic.get("x-middleware-request-x-locale")).toBe("ar");
  expect(arabic.get("x-middleware-request-x-dir")).toBe("rtl");
  expect(arabic.get("x-dir")).toBe("rtl");
  for (const path of ["/api/test", "/_next/scripts", "/foo.png", "/fr/about"]) {
    const headers = route("ar", path);
    expect(headers.has("x-locale")).toBe(false);
    expect(headers.get("x-middleware-next")).toBe("1");
  }
});

test("rerunning a build replaces legacy asset links without modifying either source", async () => {
  const root = await mkdtemp(join(tmpdir(), "translator-assets-"));
  try {
    const output = join(root, "out");
    const target = join(output, "fr", "site.css");
    for (const name of ["first", "second"]) {
      const absolutePath = join(root, name, "site.css");
      await Bun.write(absolutePath, name);
      await writeResults([], [{ absolutePath, relativePath: "site.css" }], output, ["fr"]);
      if (name === "first") {
        await rm(target);
        await symlink(absolutePath, target);
      }
    }
    expect(await Bun.file(join(root, "first/site.css")).text()).toBe("first");
    for (const name of ["first", "second"]) await rm(join(root, name), { recursive: true });
    expect(await Bun.file(target).text()).toBe("second");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("translation jobs report both successful files and failures", async () => {
  const file: ScannedFile = { relativePath: "index.md", absolutePath: "/index.md", type: "markdown", content: "Hi" };
  const run = await runTranslationJobs({
    files: [file], locales: ["fr", "ja"],
    translateFn: async (locale) => {
      if (locale === "ja") throw new Error("offline");
      return { locale, file, translated: "Bonjour" };
    },
  });
  expect(run).toEqual({
    results: [{ locale: "fr", file, translated: "Bonjour" }],
    failures: [{ locale: "ja", file: "index.md", error: "offline" }],
  });
});

test("explicit provider requires its own key before scanning", () => {
  const result = Bun.spawnSync([process.execPath, "src/cli.ts", "-s", "missing-file", "-l", "ja", "-p", "google"], {
    env: { ...process.env, ANTHROPIC_API_KEY: "unused", GOOGLE_GENERATIVE_AI_API_KEY: "" },
  });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("GOOGLE_GENERATIVE_AI_API_KEY");
  expect(result.stdout.toString()).not.toContain("Scanning");
});

test("CLI only publishes complete locales and stops queued jobs on payment failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "translator-cli-"));
  let payment = false;
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      requests++;
      if (new URL(request.url).pathname !== "/api/translate") return new Response(null, { status: 404 });
      if (payment) return new Response(null, { status: 402 });
      const body = RequestSchema.parse(await request.json());
      if (body.locale === "ja" && body.content === "second") return new Response(null, { status: 500 });
      return Response.json({ translated: body.locale });
    },
  });
  const source = join(root, "source");
  async function run(output: string) {
    const child = Bun.spawn([process.execPath, "src/cli.ts", "-s", source, "-l", "ja,fr", "-o", output,
      "-c", "1", "--api-url", `${server.url.origin}///`], {
      env: { ...process.env, ANTHROPIC_API_KEY: "unused" }, stdout: "pipe", stderr: "pipe",
    });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(1);
    return stderr;
  }
  try {
    await Bun.write(join(source, "first.md"), "first");
    await Bun.write(join(source, "second.md"), "second");
    const output = join(root, "partial");
    expect(await run(output)).toContain("1 translation(s) failed");
    expect(await Bun.file(join(output, "fr/first.md")).text()).toBe("fr");
    expect(await Bun.file(join(output, "ja/first.md")).exists()).toBe(false);
    expect(await Bun.file(join(output, "middleware.ts")).text()).not.toContain('"ja"');
    payment = true;
    requests = 0;
    const failed = join(root, "failed");
    const stderr = await run(failed);
    expect(stderr.match(/Payment required/g)).toHaveLength(1);
    expect(requests).toBe(1);
    expect(await Bun.file(join(failed, "middleware.ts")).exists()).toBe(false);
  } finally {
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test("hosted requests require bounded content and locale tags", () => {
  for (const content of ["", "a".repeat(100_001)]) {
    expect(RequestSchema.safeParse({ locale: "fr", content }).success).toBe(false);
  }
  for (const locale of ["a", "en_US", "ja-", "../../ja", "ja x"]) {
    expect(RequestSchema.safeParse({ locale, content: "x" }).success).toBe(false);
  }
  expect(RequestSchema.parse({ locale: "zh-Hant-TW", content: "a".repeat(100_000) }).type).toBe("json");
});

test("API rejects invalid payment configuration and malformed JSON, then settles actual usage", () => {
  // Isolate environment-dependent route imports and mock only the payment gate and model call.
  const script = `
    import { mock } from "bun:test";
    import { NextRequest } from "next/server";
    import * as payments from "@x402/next";
    import * as ai from "ai";
    const usages = [{ inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      { totalTokens: 1000 }, { totalTokens: 1 }, { totalTokens: 50000 }];
    mock.module("@x402/next", () => ({ ...payments, withX402: handler => handler }));
    mock.module("ai", () => ({ ...ai, generateText: async (options) => {
      if (options.model.provider !== "gateway" || options.model.modelId !== "openai/gpt-6.2-sol") throw new Error("Expected Gateway");
      if (options.maxOutputTokens !== 16384) throw new Error("Missing output bound");
      return { output: { translated: "Bonjour" }, usage: usages.shift() };
    }}));
    const { POST } = await import("./app/api/translate/route.ts");
    const send = body => POST(new NextRequest("https://example.org/api/translate", { method: "POST", body }));
    const invalid = await send("{");
    console.log(invalid.status, (await invalid.json()).error);
    if (invalid.status === 400) {
      for (let i = 0; i < 4; i++) {
        const response = await send(JSON.stringify({ locale: "fr", content: "Hi" }));
        console.log((await response.json()).usage.cost, JSON.parse(response.headers.get("Settlement-Overrides")).amount);
      }
    }
  `;
  const request = (payTo: string) => {
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, "../api"),
      env: {
        ...process.env, AI_GATEWAY_API_KEY: "test", AI_GATEWAY_MODEL: " ", ANTHROPIC_API_KEY: "other",
        X402_NETWORK: " ", X402_PAY_TO: payTo, X402_MAX_PRICE: " $0.02 ",
      },
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    return result.stdout.toString().trim().split("\n");
  };
  expect(request("invalid")).toEqual(["503 Payments are not configured"]);
  expect(request(`0x${"a".repeat(40)}`)).toEqual([
    "400 Invalid JSON body", "$0.004000 $0.004000", "$0.006000 $0.006000",
    "$0.001000 $0.001000", "$0.020000 $0.020000",
  ]);
});

const cli = (...args: string[]) => Bun.spawnSync([process.execPath, "src/cli.ts", ...args]);

test("CLI advertises the 69 unique translation targets plus English", () => {
  expect(ALL_LOCALES).toHaveLength(69);
  expect(new Set(ALL_LOCALES).size).toBe(69);
  expect(ALL_LOCALES).toEqual(expect.arrayContaining(["zh-TW", "ja", "ar", "th", "de"]));
  expect(resolveLocales("all")).toEqual([...ALL_LOCALES]);
  expect(resolveLocales(" ja, zh-TW ,de ")).toEqual(["ja", "zh-TW", "de"]);
  const help = cli("--help");
  expect(help.exitCode).toBe(0);
  expect(help.stdout.toString().replace(/\s+/g, " ")).toContain("69 locales (70 languages with English)");
});

test("CLI rejects invalid options before scanning files or choosing a payment path", () => {
  for (const [flag, value, message] of [
    ["--provider", "unknown", "anthropic"],
    ["--concurrency", "3.5", "positive integer"],
    ["--locales", "ja,,de", "locale"],
  ] satisfies [string, string, string][]) {
    const result = cli("-s", "missing-file", "-l", "ja", flag, value);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(message);
    expect(result.stdout.toString()).not.toContain("Scanning");
  }
});

const defaults: Record<ProviderConfig["provider"], string> = {
  gateway: "openai/gpt-6.2-sol",
  anthropic: "claude-sonnet-5-6",
  openai: "gpt-6.2-sol",
  google: "gemini-helium",
};

for (const provider of ["gateway", "anthropic", "openai", "google"] satisfies ProviderConfig["provider"][]) {
  test(`${provider} uses the current model unless overridden`, () => {
    const override = provider === "gateway" ? "google/gemini-4-neon-fast" : "custom-model";
    for (const model of [undefined, override]) {
      const resolved = resolveModel({ provider, model });
      if (typeof resolved === "string") throw new Error("Expected a provider model");
      expect(resolved.modelId).toBe(model ?? defaults[provider]);
      expect(resolved.provider).toContain(provider);
      expect(typeof resolved.doGenerate).toBe("function");
    }
  });
}
