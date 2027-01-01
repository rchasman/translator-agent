import { expect, test } from "bun:test";
import { extractDocument, applyDocument } from "../src/adapters/index.ts";
import { HydratedHtmlError } from "../src/adapters/html.ts";
import { verifySegmentTranslation, verifyHtmlStructure } from "../src/verify.ts";
import { ProjectConfigSchema, computeSegmentKey, countWords } from "../src/ir.ts";
import {
  createMockProviderRail,
  createMockX402Rail,
  createMockL402Rail,
  signMockL402Payment,
  signMockX402Payment,
  InMemoryLedger,
} from "../src/billing/mock.ts";
import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile, readFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { translateProject, buildProject, verifyProject, quoteProject } from "../src/pipeline.ts";
import { loadCatalog, saveCatalog } from "../src/catalog.ts";

const html = `<!DOCTYPE html><html lang='en'><head><title>Tea</title><meta name="description" content='Good &amp; hot'></head>
<body><h1>Tea &amp; cakes</h1><p>See <a href="/buy" title='Go'><strong>our tea</strong></a><br> <code>x &lt; y</code>.</p>
<script>let x = 1</script><div translate="no"><p>Secret</p></div><img alt="Cup"></body></html>`;
const markdown =
  "---\r\ntitle: Secret\r\n---\r\n# Tea\r\n- See [tea](https://tea.test) and `code`\r\n~~~js\r\nSecret\r\n~~~\r\n";
for (const [type, content] of Object.entries({ html, markdown })) {
  test(`${type} round-trips exactly and protects opaque content`, () => {
    const doc = extractDocument({
      relativePath: "page",
      type: type === "html" ? "html" : "markdown",
      content,
    });
    const sources = Object.fromEntries(doc.segments.map((s) => [s.id, s.source]));
    expect(Object.values(sources).join(" ")).not.toMatch(/Secret|href|https:|code|let x/);
    expect(Object.values(sources)).toContain(
      type === "html" ? "See <0><1>our tea</1></0><2/> <3/>." : "See <0>tea</0> and <1/>"
    );
    expect(applyDocument(doc, sources, { injectHtmlAttrs: false })).toBe(content);
    const translated = Object.fromEntries(
      doc.segments.map((s) => [s.id, s.source.replace("See", "Voir").replace("Go", "Allez")])
    );
    expect(applyDocument(doc, translated)).toBe(content.replace("See", "Voir").replaceAll("Go", "Allez"));
  });
}

test("HTML guard and escaping prevent unsafe output", () => {
  for (const content of [
    "__NEXT_DATA__",
    "self.__next_f",
    "<astro-island>",
    "<div data-reactroot>",
    "<div data-v-app>",
  ]) {
    expect(() => extractDocument({ relativePath: "x", content, type: "html" })).toThrow(HydratedHtmlError);
  }
  const doc = extractDocument({ relativePath: "x", content: '<p title="safe">Hello</p>', type: "html" });
  const out = applyDocument(
    doc,
    Object.fromEntries(doc.segments.map((s) => [s.id, '"<script>alert(1)</script>']))
  );
  expect(out).toBe(
    '<p title="&quot;&lt;script&gt;alert(1)&lt;/script&gt;">"&lt;script&gt;alert(1)&lt;/script&gt;</p>'
  );
});

const source = "Hello <0><1>Tea</1></0> {{user}} {count} Acme https://tea.test";
const invalid = [
  source.replace("{{user}}", ""),
  source.replace("</1></0>", "</0></1>"),
  source.replace("tea.test", "coffee.test"),
  source.replace("Acme", "Tea"),
];
test("QA enforces placeholders, nesting, URLs, terms, ICU names and HTML structure", () => {
  const segment = {
    id: "1",
    file: "x",
    source,
    placeholders: [],
    kind: "body",
  } satisfies import("../src/ir.ts").Segment;
  const config = ProjectConfigSchema.parse({ doNotTranslate: ["Acme"] });
  for (const value of invalid) expect(verifySegmentTranslation(segment, value, config).ok).toBe(false);
  expect(verifySegmentTranslation(segment, source.replace("Hello", "Bonjour"), config).ok).toBe(true);
  expect(
    verifySegmentTranslation(
      { ...segment, source: "{n, plural, other {# items}}" },
      "{x, plural, other {# éléments}}",
      config
    ).ok
  ).toBe(false);
  expect(verifyHtmlStructure("<p>Hi</p>", "<p><img></p>").ok).toBe(false);
});
test("JSON preserves indentation, paths and ICU arguments without freezing branch text", () => {
  const content =
    '{\n\t"hero": {\n\t\t"title": "{count, plural, one {apple} other {apples}}"\n\t},\n\t"index": 4\n}\n';
  const doc = extractDocument({ type: "json", relativePath: "catalog.json", content });
  const segment = doc.segments[0]!;
  expect(segment.context).toContain("hero.title");
  const value = "{count, plural, one {pomme} other {pommes}}";
  expect(verifySegmentTranslation(segment, value, {}).ok).toBe(true);
  expect(applyDocument(doc, { [segment.id]: value })).toBe(content.replace(segment.source, value));
});
test("keys ignore irrelevant terms and count multilingual text", () => {
  const key = (matchingGlossary: Record<string, string>) =>
    computeSegmentKey({
      source: "Tea",
      matchingGlossary,
      sourceLocale: "en",
      targetLocale: "fr",
      kind: "label",
      voiceVersion: "1",
    });
  expect(key({})).toBe(key({ cake: "gâteau" }));
  expect(key({})).not.toBe(key({ tea: "thé" }));
  expect(countWords("Hello <0>世界</0>!")).toBe(3);
});

const intent = { intentId: "123", account: "user", amountMicros: 300n };
test("raw provider callbacks are authenticated, idempotent and reversible", () => {
  const rail = createMockProviderRail({ secret: "test" });
  const ledger = new InMemoryLedger();
  expect(rail.createCheckout(intent).checkoutUrl).toContain("123");
  for (const type of ["settled", "reversed"] satisfies ("settled" | "reversed")[]) {
    const raw = Buffer.from(JSON.stringify({ type, intentId: "123" }));
    const headers = new Headers({
      "x-mock-signature": createHmac("sha256", "test").update(raw).digest("hex"),
    });
    expect(() => rail.parseWebhook(Buffer.concat([raw, Buffer.from(" ")]), headers)).toThrow();
    ledger.credit(rail.parseWebhook(raw, headers));
    ledger.credit(rail.parseWebhook(raw, headers));
    expect(ledger.balance("user")).toBe(type === "settled" ? 300n : 0n);
    expect(rail.lookup("123")?.type).toBe(type);
  }
});
test("challenge rails reject invalid credentials, settle once and support partial capture", () => {
  for (const rail of [createMockX402Rail(), createMockL402Rail()]) {
    const challenge = rail.challenge(intent);
    const proof = challenge.has("payment-required")
      ? signMockX402Payment(intent)
      : signMockL402Payment(challenge);
    expect(rail.verify(intent, new Headers())).toBe(false);
    expect(rail.verify(intent, proof)).toBe(true);
    const result = rail.settle(intent, proof);
    if (!result.ok) throw new Error(result.error);
    expect(rail.settle(intent, proof)).toEqual(result);
    const ledger = new InMemoryLedger();
    ledger.credit(result.settlement);
    ledger.reserve("user", "job", 300n);
    ledger.reserve("user", "job", 300n);
    expect(ledger.balance("user")).toBe(0n);
    ledger.capture("job", 100n);
    ledger.capture("job", 100n);
    ledger.release("job");
    expect(ledger.balance("user")).toBe(200n);
  }
});

async function project(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "translator-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test("dry run, cap, cache, human edits and offline build", () =>
  project(async (root) => {
    const opts = { sourceDir: root, locales: ["fr"], mode: "mock-x402", mockLlm: true } satisfies Parameters<
      typeof translateProject
    >[0];
    const dir = join(root, ".translator");
    const file = join(root, "index.html");
    await writeFile(file, "<html><body><h1>Hello world</h1></body></html>");
    await writeFile(join(root, "logo.svg"), "asset");
    expect((await quoteProject(opts)).costMicros).toBe(200n);
    expect((await translateProject({ ...opts, dryRun: true })).spentMicros).toBe(0n);
    await expect(translateProject({ ...opts, maxSpendUsd: 0.0001 })).rejects.toThrow(/max-spend/);
    await expect(access(dir)).rejects.toThrow();
    expect((await translateProject(opts)).spentMicros).toBe(200n);
    const second = await translateProject(opts);
    expect(second.spentMicros).toBe(0n);
    expect(second.calls).toBe(0);
    const outputDir = join(root, "dist");
    await buildProject({ ...opts, outputDir, generateMiddleware: true });
    expect(await readFile(join(outputDir, "fr/index.html"), "utf8")).toBe(
      `<html lang="fr" dir="ltr"><body><h1>[fr] Bonjour world</h1></body></html>`
    );
    for (const name of ["fr/_locale.css", "_locales.css", "middleware.ts", "fr/logo.svg"])
      await access(join(outputDir, name));
    expect((await quoteProject(opts)).misses).toBe(0);
    await buildProject({ ...opts, outputDir });
    await expect(access(join(outputDir, "middleware.ts"))).rejects.toThrow();
    expect(await verifyProject(opts)).toMatchObject({ passed: 1, failed: 0 });
    const catalog = await loadCatalog(dir, "fr");
    const entry = Object.values(catalog.entries)[0]!;
    entry.origin = "human";
    entry.translated = "Salut";
    await saveCatalog(dir, catalog);
    await writeFile(file, "<h1>Good morning</h1>");
    expect((await translateProject(opts)).calls).toBe(0);
    expect(Object.values((await loadCatalog(dir, "fr")).entries)[0]).toMatchObject({
      translated: "Salut",
      status: "stale",
    });
    expect((await verifyProject(opts)).stale).toBe(1);
  }));

test("failed gates retry once, fall back to source and cost nothing", () =>
  project(async (root) => {
    await writeFile(join(root, "translator.config.json"), JSON.stringify({ doNotTranslate: ["Acme"] }));
    await writeFile(join(root, "data.json"), JSON.stringify(invalid.map(() => source)));
    let calls = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const body = await req.text();
        calls++;
        if (calls === 2 && !body.includes("Placeholder mismatch")) return new Response(null, { status: 400 });
        return Response.json({
          results: invalid.map((translated, i) => ({ id: `data.json#${i}`, translated })),
        });
      },
    });
    try {
      const opts = { sourceDir: root, locales: ["fr"] };
      const report = await translateProject({ ...opts, mode: "remote", apiUrl: server.url.href });
      expect(report.spentMicros).toBe(0n);
      expect(calls).toBe(2);
      const catalog = await loadCatalog(join(root, ".translator"), "fr");
      expect(Object.values(catalog.entries).map((e) => e.translated)).toEqual(invalid.map(() => source));
      expect((await verifyProject(opts)).needsReview).toBe(4);
    } finally {
      server.stop(true);
    }
  }));

test("build protects unmanaged files and reports exact fallback counts", () =>
  project(async (sourceDir) => {
    const outputDir = join(sourceDir, "out");
    const opts = { sourceDir, outputDir, locales: ["fr"] };
    await writeFile(join(sourceDir, "index.html"), "<p>Hi</p>");
    await Bun.write(join(outputDir, "important.txt"), "keep");
    await expect(buildProject({ ...opts, allowIncomplete: true })).rejects.toThrow(
      /Refusing to overwrite non-empty directory/
    );
    expect(await readFile(join(outputDir, "important.txt"), "utf8")).toBe("keep");
    await rm(join(outputDir, "important.txt"));
    await expect(buildProject(opts)).rejects.toThrow(/translator-agent translate/);
    expect(await buildProject({ ...opts, allowIncomplete: true })).toMatchObject({
      translatedSegments: 0,
      fallbackSegments: 1,
    });
    expect(await Bun.file(join(outputDir, ".translator-build")).json()).toMatchObject({
      generator: "translator-agent",
      builtAt: expect.any(String),
    });
    await translateProject({ ...opts, mode: "mock-provider", mockLlm: true });
    expect(await buildProject(opts)).toMatchObject({ translatedSegments: 1, fallbackSegments: 0 });
  }));

test("mock entries require opt-in and cannot satisfy a real request", () =>
  project(async (sourceDir) => {
    const opts = { sourceDir, locales: ["fr"], provider: "openai", mode: "mock-x402" } satisfies Parameters<
      typeof translateProject
    >[0];
    const prior = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      await writeFile(join(sourceDir, "index.html"), "<p>Hello</p>");
      await expect(translateProject(opts)).rejects.toThrow(/API key/);
      await expect(access(join(sourceDir, ".translator"))).rejects.toThrow();
      await translateProject({ ...opts, mockLlm: true });
      const catalog = await loadCatalog(join(sourceDir, ".translator"), "fr");
      expect(catalog.entries["index.html#0"]?.origin).toBe("mock");
      expect((await quoteProject(opts)).misses).toBe(1);
      await expect(translateProject(opts)).rejects.toThrow(/API key/);
    } finally {
      if (prior !== undefined) process.env.OPENAI_API_KEY = prior;
    }
  }));

test("paragraph shifts move existing translations once and restored human text clears stale", () =>
  project(async (sourceDir) => {
    const opts = { sourceDir, locales: ["fr"], mode: "mock-l402", mockLlm: true } satisfies Parameters<
      typeof translateProject
    >[0];
    const path = join(sourceDir, "index.html"),
      dir = join(sourceDir, ".translator");
    const before = "<p>One</p><p>Two</p>";
    await writeFile(path, before);
    await translateProject(opts);
    const catalog = await loadCatalog(dir, "fr");
    Object.assign(catalog.entries["index.html#0"]!, { origin: "human", translated: "Un" });
    await saveCatalog(dir, catalog);
    await writeFile(path, "<p>New</p>" + before);
    expect(await quoteProject(opts)).toMatchObject({ hits: 2, misses: 1 });
    await translateProject(opts);
    expect((await loadCatalog(dir, "fr")).entries["index.html#1"]).toMatchObject({
      origin: "human",
      translated: "Un",
      status: "ok",
    });
    await writeFile(path, "<p>New</p><p>Changed</p><p>Two</p>");
    await translateProject(opts);
    expect((await verifyProject(opts)).stale).toBe(1);
    await writeFile(path, "<p>New</p>" + before);
    await translateProject(opts);
    expect((await loadCatalog(dir, "fr")).entries["index.html#1"]?.status).toBe("ok");
  }));

test("MDX blocks executable markup and accepts localized URL punctuation", () => {
  const segment = extractDocument({
    relativePath: "page.mdx",
    type: "markdown",
    content: "Visit https://example.com.",
  }).segments[0]!;
  const safe = "確認 https://example.com。";
  expect(verifySegmentTranslation(segment, safe, {}).ok).toBe(true);
  for (const value of ["<script>alert(1)</script>", "{globalThis.pwn()}", "{(() => {alert(1)})()}"]) {
    expect(verifySegmentTranslation(segment, value + " " + segment.source, {}).ok).toBe(false);
  }
});

test("direct text in leaf elements is translatable without reserializing HTML", () => {
  const content =
    "<div>Welcome</div><span>Tea</span><fieldset><legend>Language</legend><select><option>English</option></select></fieldset><table><caption>Prices</caption></table>";
  const doc = extractDocument({ type: "html", relativePath: "a.html", content });
  expect(doc.segments.map((s) => s.source)).toEqual(["Welcome", "Tea", "Language", "English", "Prices"]);
  expect(applyDocument(doc, Object.fromEntries(doc.segments.map((s) => [s.id, s.source])))).toBe(content);
});

test("a late 429 checkpoints the paid batch, skips queued work and resumes from disk", () =>
  project(async (sourceDir) => {
    await writeFile(
      join(sourceDir, "page.json"),
      JSON.stringify(Array.from({ length: 101 }, (_, i) => `row${i}`))
    );
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        requests++;
        if (requests === 2) return new Response("rate limited", { status: 429 });
        const { segments } = JSON.parse(await req.text());
        return Response.json({
          results: segments.map(({ id }: { id: string }) => ({ id, translated: "texte" })),
          billing: { amountMicros: "12" },
        });
      },
    });
    try {
      const opts = {
        sourceDir,
        locales: ["fr"],
        mode: "remote",
        apiUrl: server.url.href,
        concurrency: 1,
      } satisfies Parameters<typeof translateProject>[0];
      await expect(translateProject(opts)).rejects.toThrow(/429/);
      expect(requests).toBe(2);
      expect(await quoteProject(opts)).toMatchObject({ hits: 50, misses: 51 });
      const result = await translateProject(opts);
      expect(result.spentMicros).toBe(24n);
      expect((await quoteProject(opts)).misses).toBe(0);
    } finally {
      server.stop(true);
    }
  }));

test("hosted challenges respect actual prior settlements and never sign an over-budget offer", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "page.html"), "<p>Hello</p>");
    let challenges = 0,
      signatures = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (!req.headers.has("payment-signature")) {
          challenges++;
          const offer = { intentId: String(challenges), accepts: [{ amount: "200" }] };
          return new Response(null, {
            status: 402,
            headers: { "payment-required": Buffer.from(JSON.stringify(offer)).toString("base64") },
          });
        }
        signatures++;
        return Response.json({
          results: [{ id: "page.html#0", translated: "Salut" }],
          billing: { amountMicros: "75" },
        });
      },
    });
    try {
      const opts = {
        sourceDir,
        locales: ["fr", "es", "de"],
        mode: "mock-x402",
        apiUrl: server.url.href,
        concurrency: 1,
        maxSpendUsd: "0.000300",
      } satisfies Parameters<typeof translateProject>[0];
      await expect(translateProject(opts)).rejects.toThrow(/max-spend/);
      expect(signatures).toBe(2);
      expect((await quoteProject(opts)).hits).toBe(2);
    } finally {
      server.stop(true);
    }
  }));

test("failed refresh retains the valid translation", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "page.md"), "Hello");
    let translated = "Bonjour";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ results: [{ id: "page.md#0", translated }] });
      },
    });
    try {
      const opts = {
        sourceDir,
        locales: ["fr"],
        mode: "remote",
        apiUrl: server.url.href,
      } satisfies Parameters<typeof translateProject>[0];
      await translateProject(opts);
      translated = "";
      expect((await translateProject({ ...opts, refresh: true })).spentMicros).toBe(0n);
      expect((await loadCatalog(join(sourceDir, ".translator"), "fr")).entries["page.md#0"]).toMatchObject({
        translated: "Bonjour",
        origin: "ai",
        status: "ok",
      });
    } finally {
      server.stop(true);
    }
  }));

test("concurrent L402 proofs reserve once and a paid in-flight response survives another batch failing", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "page.html"), "<p>Hello</p>");
    let signed = 0,
      offers = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (!req.headers.has("authorization")) {
          offers++;
          return new Response(null, {
            status: 402,
            headers: { "www-authenticate": `L402 macaroon="${offers}", invoice="lnmock200-${offers}"` },
          });
        }
        signed++;
        await Bun.sleep(20);
        return Response.json({
          results: [{ id: "page.html#0", translated: "Salut" }],
          billing: { amountMicros: "200" },
        });
      },
    });
    try {
      const opts = {
        sourceDir,
        locales: ["fr", "de"],
        mode: "mock-l402",
        apiUrl: server.url.href,
        concurrency: 2,
        maxSpendUsd: "0.000200",
      } satisfies Parameters<typeof translateProject>[0];
      await expect(translateProject(opts)).rejects.toThrow(/max-spend/);
      expect(signed).toBe(1);
      expect((await quoteProject(opts)).hits).toBe(1);
    } finally {
      server.stop(true);
    }
  }));
