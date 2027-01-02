import { expect, test } from "bun:test";
import { validateSegment, verifySegmentTranslation as hostedVerify } from "../api/lib/batch-translate";
import { extractDocument, applyDocument } from "../src/adapters/index.ts";
import { HydratedHtmlError } from "../src/adapters/html.ts";
import { verifySegmentTranslation, verifyHtmlStructure } from "../src/verify.ts";
import { ProjectConfigSchema, computeRecipeHash, computeSegmentKey, countWords } from "../src/ir.ts";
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
import { glossaryFor, loadCatalog, saveCatalog } from "../src/catalog.ts";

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
      expect(await quoteProject(opts)).toMatchObject({ hits: 25, misses: 76 });
      const result = await translateProject(opts);
      expect(result.spentMicros).toBe(48n);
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

test("glossary orientation is global, term-first wins ties and profile terms override", () => {
  const config = ProjectConfigSchema.parse({
    glossary: { he: { app: "יישום", boy: "ילד", SSA: "SSA", it: "זה" }, ru: { app: "приложение" } },
    locales: { he: { glossary: { app: "אפליקציה" } } },
  });
  expect(config.glossary.app).toEqual({ he: "יישום", ru: "приложение" });
  expect(glossaryFor(config, "he")).toEqual({ app: "אפליקציה", boy: "ילד", SSA: "SSA", it: "זה" });
  expect(ProjectConfigSchema.parse({ glossary: { he: { it: "lui" } } }).glossary).toEqual({
    he: { it: "lui" },
  });
  for (const locale of ["pt-PT", "es-419", "sr-Latn", "zh-Hans", "zh-Hant", "nb", "tl", "iw", "in", "HE"]) {
    expect(ProjectConfigSchema.parse({ glossary: { word: { [locale]: "x" } } }).glossary.word).toEqual({
      [locale]: "x",
    });
  }
  for (const input of [
    { glossary: { word: { he: "a" }, ru: { boy: "b" } } },
    { glossary: { word: { app: "x" } } },
    { voic: "x" },
    { locales: { "bad/locale": {} } },
    { locales: { he: { adress: "x" } } },
    { locales: { ru: { examples: [{ source: "a", translated: "b", typo: true }] } } },
  ])
    expect(ProjectConfigSchema.safeParse(input).success).toBe(false);
});

test("printf position, Unicode length and editorial punctuation have distinct gates", () => {
  const item = {
    id: "id",
    file: "a.json",
    kind: "label",
    placeholders: [],
    source: "%@ %lld",
  } satisfies import("../src/ir.ts").Segment;
  const verify = (text: string) => verifySegmentTranslation(item, text, {});
  expect(verify("%2$lld для %1$@").ok).toBe(true);
  for (const text of ["%lld %@", "%@", "%@ %lld %s"]) expect(verify(text).ok).toBe(false);
  const sale = { ...item, source: "20% off https://a.test/x%20a %%d" };
  expect(verifySegmentTranslation(sale, "Скидка 20% https://a.test/x%20a", {}).ok).toBe(true);
  expect(verifySegmentTranslation({ ...item, source: "x", maxChars: 1 }, "😀😀", {}).styleErrors).toContain(
    "Exceeds maxChars (1)"
  );
  const config = ProjectConfigSchema.parse({
    forbiddenPunctuation: ["—", ";"],
    locales: { he: { forbiddenPunctuation: ["!"] } },
  });
  const check = (text: string, targetLocale?: string) =>
    verifySegmentTranslation({ ...item, source: "x" }, text, { ...config, targetLocale });
  expect(check("а — б;")).toMatchObject({
    ok: true,
    errors: [],
    styleErrors: [expect.any(String), expect.any(String)],
  });
  expect(check("а – б").styleErrors).toHaveLength(1);
  expect(check("א־ב 1–5 &nbsp; &amp; &#123; &#x1F;").styleErrors).toEqual([]);
  expect(check("א — ב;", "he").styleErrors).toEqual([]);
  expect(check("הי!", "he").styleErrors).toHaveLength(1);
});

test("JSON style hints keep human and legacy AI label keys; recipe changes invalidate only versioned AI", () =>
  project(async (sourceDir) => {
    const content = JSON.stringify({
      title: "Name",
      closeLabel: "Close",
      meta: "Meta",
      saveButton: "Save",
      story: "Story",
      x: "Plain",
    });
    const doc = extractDocument({ type: "json", relativePath: "a.json", content });
    expect(doc.segments.map((item) => item.styleHint)).toEqual([
      "heading",
      "attr",
      "meta",
      "cta",
      "body",
      "label",
    ]);
    expect(doc.segments.every((item) => item.kind === "label")).toBe(true);
    await writeFile(join(sourceDir, "a.json"), content);
    const entries = Object.fromEntries(
      doc.segments.map(({ id, source }, i) => [
        id,
        {
          source,
          translated: "текст",
          origin: i === 1 ? "human" : "ai",
          kind: "label",
          status: "ok",
          recipeHash: i === 0 || i === 1 ? "old" : undefined,
          key: computeSegmentKey({
            source,
            sourceLocale: "en",
            targetLocale: "ru",
            kind: "label",
            voiceVersion: "1",
            matchingGlossary: {},
          }),
        } satisfies import("../src/catalog.ts").CatalogEntry,
      ])
    );
    await saveCatalog(join(sourceDir, ".translator"), { locale: "ru", entries });
    expect(await quoteProject({ sourceDir, locales: ["ru"] })).toMatchObject({ hits: 5, misses: 1 });
  }));

test("remote retries include the failed native draft and keep final style warnings without English fallback", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ saveButton: "Save" }));
    await writeFile(
      join(sourceDir, "translator.config.json"),
      JSON.stringify({
        formality: "plain",
        locales: { he: { register: "casual", forbiddenPunctuation: ["—"] } },
      })
    );
    const requests: unknown[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        requests.push(await req.json());
        return Response.json({
          reviewed: false,
          promptVersion: "3",
          results: [{ id: "a.json#saveButton", translated: "שמרו — עכשיו" }],
        });
      },
    });
    try {
      const result = await translateProject({
        sourceDir,
        locales: ["he"],
        mode: "remote",
        apiUrl: server.url.href,
      });
      expect(result).toMatchObject({ needsReview: 0, calls: 2 });
      expect(requests[0]).toMatchObject({
        review: true,
        formality: "plain",
        forbiddenPunctuation: ["—"],
        localeProfile: { register: "casual" },
      });
      expect(requests[1]).toMatchObject({
        review: true,
        segments: [
          {
            context: "saveButton",
            styleHint: "cta",
            previous: "שמרו — עכשיו",
            errors: [expect.stringContaining("—")],
          },
        ],
      });
      const entry = (await loadCatalog(join(sourceDir, ".translator"), "he")).entries["a.json#saveButton"];
      expect(entry).toMatchObject({
        translated: "שמרו — עכשיו",
        status: "ok",
        warnings: expect.arrayContaining([expect.stringContaining("—")]),
        reviewed: false,
        recipeHash: expect.any(String),
        model: expect.any(String),
      });
    } finally {
      server.stop(true);
    }
  }));

test("already retried hosted style warnings do not cause another paid request", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ title: "Names" }));
    await writeFile(
      join(sourceDir, "translator.config.json"),
      JSON.stringify({ forbiddenPunctuation: [";"] })
    );
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          results: [{ id: "a.json#title", translated: "Имена;", retried: true }],
          billing: { amountMicros: "100" },
        });
      },
    });
    try {
      const result = await translateProject({
        sourceDir,
        locales: ["ru"],
        mode: "remote",
        apiUrl: server.url.href,
      });
      expect(result.calls).toBe(1);
      expect(result.spentMicros).toBe(100n);
      expect((await loadCatalog(join(sourceDir, ".translator"), "ru")).entries["a.json#title"]).toMatchObject(
        {
          translated: "Имена;",
          status: "ok",
          warnings: [expect.stringContaining(";")],
        }
      );
    } finally {
      server.stop(true);
    }
  }));

test("BYOK gateway uses the configured editor, filters the brief, and stores the reviewed native revision", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ saveButton: "Save name" }));
    await writeFile(
      join(sourceDir, "translator.config.json"),
      JSON.stringify({
        reviewModel: "editor/test",
        glossary: { name: { he: "שם" }, unused: { he: "מיותר" } },
        locales: { he: { addressPolicy: "plural", glossary: { extra: "נוסף" } } },
      })
    );
    const script = `
      import { mock } from "bun:test";
      import * as ai from "ai";
      const calls = [];
      mock.module("ai", () => ({ ...ai, generateText: async ({ model, prompt }) => {
        const payload = JSON.parse(prompt);
        calls.push({ model: model.modelId, ...payload });
        const { id, draft } = payload.segments[0];
        return { output: draft ? { reviews: [{ id, category: "register", rating:"stiff", issue: "address", translated: "שמרו את השם" }] }
          : { results: [{ id, translated: "שמור את השם" }] } };
      }}));
      const { translateProject } = await import("./src/pipeline.ts");
      await translateProject({ sourceDir: process.env.TEST_DIR, mode: "byok", provider: "gateway", model: "draft/test", locales: ["he"] });
      console.log(JSON.stringify(calls));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, TEST_DIR: sourceDir, AI_GATEWAY_API_KEY: "test" },
    });
    expect(result.exitCode).toBe(0);
    const calls = JSON.parse(result.stdout.toString());
    expect(calls).toMatchObject([
      {
        model: "draft/test",
        brief: { targetLocale: "he", localeProfile: { addressPolicy: "plural" } },
        segments: [{ styleHint: "cta", context: "saveButton" }],
      },
      { model: "editor/test", segments: [{ draft: "שמור את השם" }] },
    ]);
    expect(calls[0].brief.glossary).toEqual({ name: "שם" });
    expect(calls[0].brief.localeProfile.glossary).toEqual({});
    expect(
      (await loadCatalog(join(sourceDir, ".translator"), "he")).entries["a.json#saveButton"]
    ).toMatchObject({
      translated: "שמרו את השם",
      model: "draft/test",
      reviewed: true,
      status: "ok",
    });
  }));

test("ISO and project-specific glossary codes, schema hints, case-insensitive profiles and selective recipe caching", () => {
  const config = ProjectConfigSchema.parse({
    $schema: "config.json",
    defaultLocales: ["xyz"],
    locales: { abc: {}, "PT-br": { register: "warm", glossary: { tea: "chá" } } },
    glossary: { hi: { eu: "kaixo", cy: "helo", xyz: "x", abc: "a" } },
  });
  expect(config.glossary.hi?.eu).toBe("kaixo");
  expect(glossaryFor(config, "pt-BR")).toEqual({ tea: "chá" });
  const hash = computeRecipeHash(config, "pt-BR");
  const glossaryOnly = ProjectConfigSchema.parse({ locales: { he: { glossary: { app: "יישום" } } } });
  expect(computeRecipeHash(glossaryOnly, "he")).toBe(computeRecipeHash(ProjectConfigSchema.parse({}), "he"));
  config.locales["PT-br"]!.glossary.tea = "different";
  expect(computeRecipeHash(config, "PT-br")).toBe(hash);
  config.locales["PT-br"]!.register = "formal";
  expect(computeRecipeHash(config, "pt-BR")).not.toBe(hash);
});

test("JSON hints use complete key tokens, not health or variant substrings", () => {
  const doc = extractDocument({
    type: "json",
    relativePath: "a.json",
    content: JSON.stringify({
      health: "OK",
      variant: "B",
      closeLabel: "Close",
      "hero/aria-label": "Hi",
      saveCTA: "Save",
    }),
  });
  expect(doc.segments.map((s) => s.styleHint)).toEqual(["label", "label", "attr", "attr", "cta"]);
});

test("ICU branches compare placeholders per alternative, require balanced other and preserve select keys", () => {
  const check = (source: string, text: string, ok: boolean) => {
    const item = {
      id: "a",
      file: "a.json",
      kind: "label",
      placeholders: [],
      source,
    } satisfies import("../src/ir.ts").Segment;
    expect(verifySegmentTranslation(item, text, {}).ok).toBe(ok);
    expect(
      validateSegment({ ...item, placeholders: ["<1>", "</1>"].filter((tag) => source.includes(tag)) }, text)
    ).toBe(ok);
  };
  const source = "{n, plural, one {<1>{name}</1> %@ name} other {<1>{name}</1> %@ names}}";
  const ru =
    "{n, plural, one {<1>{name}</1> %@ имя} few {<1>{name}</1> %@ имени} many {<1>{name}</1> %@ имён} other {<1>{name}</1> %@ имени}}";
  check(source, ru, true);
  for (const broken of [
    ru.slice(0, -1),
    ru + "}",
    ru.replace("other", "zero"),
    ru.replace("{name}", "{foo}"),
    ru.replace("%@", "%s"),
    ru.replace("<1>", "<2>"),
  ])
    check(source, broken, false);
  const nested = "{g, select, male {" + source + "} female {She} other {They}}";
  check(nested, nested.replace(source, ru), true);
  check(nested, nested.replace("female", "x"), false);
});

test("printf width, precision and dynamic widths preserve argument order without Hungarian or percentage false positives", () => {
  for (const [source, text, ok] of [
    ["%.1f %@", "%@ %.1f", false],
    ["%.1f %@", "%2$@ %1$.2f", true],
    ["%02d", "", false],
    ["50% off", "50%-a", true],
    ["20% off", "20%", true],
    ["%*d", "%d", false],
    ["%.*f", "%f", false],
    ["%.*f", "%*f", false],
  ] satisfies [string, string, boolean][]) {
    const item = {
      id: "a",
      file: "a.json",
      source,
      kind: "body",
      placeholders: [],
    } satisfies import("../src/ir.ts").Segment;
    expect(verifySegmentTranslation(item, text || "x", {}).ok).toBe(ok);
    expect(validateSegment(item, text || "x")).toBe(ok);
  }
});

test("counts and local character budgets warn without rejecting human copy; omitted protected terms still fail", () => {
  const item = {
    id: "a",
    file: "a.json",
    source: "Acme Acme",
    kind: "label",
    placeholders: [],
  } satisfies import("../src/ir.ts").Segment;
  const config = { doNotTranslate: ["Acme"] };
  expect(verifySegmentTranslation({ ...item, maxChars: 2 }, "Acme", config)).toMatchObject({
    ok: true,
    styleErrors: [expect.any(String), expect.any(String)],
  });
  expect(hostedVerify(item, "Acme", config)).toMatchObject({ ok: true, styleErrors: [expect.any(String)] });
  expect(verifySegmentTranslation(item, "א", config).ok).toBe(false);
  expect(validateSegment(item, "א", config.doNotTranslate)).toBe(false);
});

test("local orchestration keeps reviewed style-only drafts after a broken or transient retry", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ title: "Save %@" }));
    await writeFile(
      join(sourceDir, "translator.config.json"),
      JSON.stringify({ forbiddenPunctuation: [";", "—"] })
    );
    let retry: string | undefined;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const initial = JSON.parse(await req.text()).segments[0].previous === undefined;
        if (!initial && retry === undefined) return new Response("busy", { status: 503 });
        return Response.json({
          promptVersion: "3",
          results: [{ id: "a.json#title", reviewed: initial, translated: initial ? "שמרו; %@" : retry }],
        });
      },
    });
    try {
      for (retry of ["שמרו", "חדש; — %@", "Save %@", undefined]) {
        const result = await translateProject({
          sourceDir,
          locales: ["he"],
          mode: "remote",
          apiUrl: server.url.href,
          refresh: true,
        });
        expect(result.calls).toBe(2);
        expect(result.unreviewed).toBe(0);
        expect(
          (await loadCatalog(join(sourceDir, ".translator"), "he")).entries["a.json#title"]
        ).toMatchObject({
          translated: "שמרו; %@",
          reviewed: true,
          status: "ok",
          warnings: [expect.stringContaining(";")],
        });
      }
    } finally {
      server.stop(true);
    }
  }));

test("versioned refresh failures preserve prior AI text, its recipe and stale verification", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ title: "Save" }));
    let translated = "Сохранить";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ promptVersion: "3", results: [{ id: "a.json#title", translated }] });
      },
    });
    const opts = { sourceDir, locales: ["ru"], mode: "remote", apiUrl: server.url.href } satisfies Parameters<
      typeof translateProject
    >[0];
    try {
      await translateProject(opts);
      const before = await loadCatalog(join(sourceDir, ".translator"), "ru");
      await writeFile(join(sourceDir, "translator.config.json"), JSON.stringify({ voice: "warm" }));
      expect((await verifyProject(opts)).stale).toBe(1);
      translated = "";
      expect((await translateProject(opts)).calls).toBe(2);
      expect(await loadCatalog(join(sourceDir, ".translator"), "ru")).toEqual(before);
      expect((await quoteProject(opts)).misses).toBe(1);
    } finally {
      server.stop(true);
    }
  }));

test("hosted version and review diagnostics reach summary; legacy responses do not claim a current recipe", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify(["Hi", "Bye"]));
    let promptVersion: string | undefined = "1";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({
          promptVersion,
          reviewError: "timeout",
          reviewed: false,
          results: [
            { id: "a.json#0", translated: "Salut", reviewed: true },
            { id: "a.json#1", translated: "Adieu", reviewed: false },
          ],
        });
      },
    });
    const opts = { sourceDir, locales: ["fr"], mode: "remote", apiUrl: server.url.href } satisfies Parameters<
      typeof translateProject
    >[0];
    try {
      await expect(translateProject(opts)).rejects.toThrow(/promptVersion/);
      promptVersion = undefined;
      const report = await translateProject(opts);
      expect(report).toMatchObject({ unreviewed: 1, reviewError: "timeout" });
      expect(report.warnings.join(" ")).toContain("promptVersion");
      const entries = (await loadCatalog(join(sourceDir, ".translator"), "fr")).entries;
      expect(entries["a.json#0"]?.recipeHash).toBeUndefined();
      expect(entries["a.json#0"]?.reviewed).toBe(true);
      expect(entries["a.json#1"]?.reviewed).toBe(false);
    } finally {
      server.stop(true);
    }
  }));

test("remote reservations enforce character floors and voice bounds before network access", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify(["x".repeat(51)]));
    let sent = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        sent++;
        return new Response(null, { status: 400 });
      },
    });
    const opts = { sourceDir, locales: ["fr"], mode: "remote", apiUrl: server.url.href } satisfies Parameters<
      typeof translateProject
    >[0];
    try {
      await expect(translateProject({ ...opts, maxSpendUsd: "0.001" })).rejects.toThrow(/max-spend/);
      await writeFile(join(sourceDir, "translator.config.json"), JSON.stringify({ voice: "x".repeat(4001) }));
      await expect(translateProject(opts)).rejects.toThrow(/voice/);
      expect(sent).toBe(0);
    } finally {
      server.stop(true);
    }
  }));

test("shared gates and prompts are byte-identical in the standalone API", async () => {
  for (const file of ["gates.ts", "transcreate.ts"]) {
    const bytes = (dir: string) => readFile(join(import.meta.dir, "..", dir, file));
    expect((await bytes("src")).equals(await bytes("api/lib"))).toBe(true);
  }
});

const sampleSegment = (source: string) =>
  ({
    file: "a.json",
    id: "a",
    source,
    kind: "label",
    placeholders: [],
  }) satisfies import("../src/ir.ts").Segment;
test("both verifiers reject corruption and mixed scripts, preserving shaping marks, brand names and source scripts", () => {
  for (const check of [verifySegmentTranslation, hostedVerify]) {
    const run = (targetLocale: string, text: string, source = "Save now") =>
      check(sampleSegment(source), text, { targetLocale });
    for (const bad of ["\u001c", "\r\x7f", "\r", "\uFFFD", "\ud800", "\udc00"])
      expect(run("fr", `Salut${bad}`).ok).toBe(false);
    expect(run("fr", "Salut\r\n\t👩‍💻\u200c\u200b\u200e\u200f\u2066\u2067\u2068\u2069").ok).toBe(true);
    for (const locale of ["km", "ta", "te", "gu", "kn", "ml"])
      expect(run(locale, "iOS 漢").errors).toContain("Foreign script character detected (Han)");
    for (const locale of ["ka", "ml"])
      expect(run(locale, "א").errors).toContain("Foreign script character detected (Hebrew)");
    expect(run("te", "ক").errors).toContain("Foreign script character detected (Bengali)");
    for (const [locale, text] of Object.entries({
      sr: "Здраво iOS SSA",
      ja: "設定をリセット",
      ko: "韓國 한국",
      "zh-TW": "中文",
      km: "ខ្មែរ SSA",
    }))
      expect(run(locale, text)).toMatchObject({ ok: true, styleErrors: [] });
    expect(run("fr", "Salut 漢", "Hello 漢").ok).toBe(true);
  }
});

test("hygiene separates forbidden terms from retryable language, phrase and plural diagnostics", () => {
  const config = ProjectConfigSchema.parse({
    forbiddenTerms: ["namebloom"],
    locales: { uk: { forbiddenPhrases: ["bad copy"], avoid: ["ordinary"] } },
  });
  const run = (targetLocale: string, text: string, source = "Hello world") =>
    verifySegmentTranslation(sampleSegment(source), text, { ...config, targetLocale });
  expect(run("fr", "NameBloom").errors).toContain("Forbidden term: namebloom");
  expect(run("fr", "NameBloom", "namebloom").ok).toBe(true);
  expect(run("uk", "BAD COPY ы")).toMatchObject({
    ok: true,
    styleErrors: expect.arrayContaining(["Forbidden phrase: bad copy", expect.stringContaining("ы")]),
  });
  expect(run("uk", "ordinary ы", "ы").styleErrors).toEqual([]);
  for (const letter of ["ي", "ك"]) expect(run("fa", letter).styleErrors.join()).toContain(letter);
  expect(run("hi", "Hello world").styleErrors).toContain("Missing native script for hi");
  for (const text of ["%@ · %@", "%lld/%lld", "iOS", "{longArgument}", "https://example.com/abc"])
    expect(run("hi", text, text).styleErrors).toEqual([]);
  const plural = "{n, plural, one {# file} other {# files}}";
  expect(run("ru", plural.replaceAll("file", "файл"), plural).styleErrors.join()).toMatch(
    /Missing plural categories: .*few.*many/
  );
  for (const tag of ["fr", "pt-BR", "it", "es"]) expect(run(tag, plural, plural).styleErrors).toEqual([]);
});

test("glossary hashes and prompts agree on Unicode boundaries and unspaced scripts", async () => {
  const { relevantGlossary } = await import("../src/transcreate.ts");
  const terms = { card: "x", pet: "x", дом: "x", בית: "x", 猫: "x", ไทย: "x", "a+b": "x" };
  const source = "Discard petal дома הבית 小猫咪 ภาษาไทยดี A+B";
  expect(relevantGlossary(terms, [{ id: "x", source, kind: "body" }])).toEqual({
    猫: "x",
    ไทย: "x",
    "a+b": "x",
  });
  const key = (matchingGlossary: Record<string, string>) =>
    computeSegmentKey({
      source,
      sourceLocale: "en",
      targetLocale: "fr",
      kind: "label",
      matchingGlossary,
      voiceVersion: "1",
    });
  expect(key({ card: "carte" })).toBe(key({}));
  expect(key({ 猫: "chat" })).not.toBe(key({}));
});

test("locale failures do not strand other locales; telemetry counts rejected drafts and their corrections", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ title: "Hello" }));
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const {
          locale,
          segments: [{ id, previous, errors }],
          review,
        } = JSON.parse(await req.text());
        if (locale === "de") return new Response("bad locale", { status: 500 });
        if (previous)
          expect({ previous, errors, review }).toEqual({
            previous: "Bonjour",
            errors: ["sense"],
            review: true,
          });
        return Response.json({
          promptVersion: "3",
          results: [
            previous
              ? { id, translated: "Salut", reviewed: true, revised: true }
              : {
                  id,
                  translated: "Bonjour",
                  reviewed: false,
                  reviewIssue: "sense",
                  broken: true,
                  briefError: true,
                },
          ],
        });
      },
    });
    try {
      const result = await translateProject({
        sourceDir,
        mode: "remote",
        locales: ["de", "fr"],
        concurrency: 1,
        apiUrl: server.url.href,
      });
      expect(result).toMatchObject({
        translated: 1,
        localeErrors: { de: expect.stringContaining("500") },
        revised: 1,
        broken: 1,
        briefErrors: 1,
        unresolved: 0,
        unreviewed: 0,
      });
      expect(
        (await loadCatalog(join(sourceDir, ".translator"), "fr")).entries["a.json#title"]?.translated
      ).toBe("Salut");
    } finally {
      server.stop(true);
    }
  }));

test("semantic batches keep dotted siblings together and reuse only matching cache hits", () =>
  project(async (sourceDir) => {
    const data = {
      "keepsakes.title": "Title",
      ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`about.${i}`, `About ${i}`])),
      "keepsakes.body": "Body",
    };
    const file = join(sourceDir, "a.json");
    await writeFile(file, JSON.stringify(data));
    const calls: { segments: { id: string }[]; references: unknown[] }[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const body = JSON.parse(await req.text());
        calls.push(body);
        return Response.json({
          promptVersion: "3",
          results: body.segments.map(({ id }: { id: string }) => ({
            id,
            translated: "Traduit",
            reviewed: true,
          })),
        });
      },
    });
    const opts = {
      sourceDir,
      mode: "remote",
      locales: ["fr"],
      concurrency: 1,
      apiUrl: server.url.href,
    } satisfies Parameters<typeof translateProject>[0];
    try {
      await translateProject(opts);
      expect(calls.map((call) => call.segments.length)).toEqual([2, 25]);
      await writeFile(file, JSON.stringify({ ...data, "keepsakes.title": "Changed" }));
      await translateProject(opts);
      expect(calls[2]?.references).toEqual([
        { id: "a.json#keepsakes~1body", source: "Body", translated: "Traduit" },
      ]);
    } finally {
      server.stop(true);
    }
  }));

test("routes resolve per field without changing recipes; explicit glossary and policy override auto briefs", async () => {
  const { withBrief } = await import("../src/briefs.ts");
  const { resolveLocaleModels } = await import("../src/pipeline.ts");
  const config = ProjectConfigSchema.parse({
    glossary: { Card: { hi: "explicit" } },
    locales: { hi: { register: "formal", glossary: { Tea: "human" }, forbiddenPhrases: ["no"] } },
    modelRoutes: {
      "*": { model: "base", reviewModel: "critic" },
      "script:Deva": { model: "script" },
      hi: { reviewModel: "exact" },
    },
  });
  const hash = computeRecipeHash(config, "hi");
  expect(resolveLocaleModels(config, {}, "hi")).toEqual({ model: "script", reviewModel: "exact" });
  expect(resolveLocaleModels(config, {}, "ne")).toEqual({ model: "script", reviewModel: "critic" });
  expect(resolveLocaleModels(config, {}, "fr")).toEqual({ model: "base", reviewModel: "critic" });
  expect(resolveLocaleModels(config, { model: "cli", reviewModel: "editor" }, "hi")).toEqual({
    model: "cli",
    reviewModel: "editor",
  });
  config.modelRoutes = {};
  expect(computeRecipeHash(config, "hi")).toBe(hash);
  const merged = withBrief(config, "hi", {
    glossary: { card: "auto", TEA: "auto", coffee: "auto" },
    register: "casual",
    addressPolicy: "respectful",
    forbiddenPhrases: ["auto"],
    forbiddenPunctuation: ["!"],
  });
  expect(glossaryFor(merged, "hi")).toEqual({ Card: "explicit", Tea: "human", coffee: "auto" });
  expect(merged.locales.hi).toMatchObject({
    register: "formal",
    addressPolicy: "respectful",
    forbiddenPhrases: ["no"],
  });
  expect(merged.locales.hi?.forbiddenPunctuation).toBeUndefined();
  expect(computeRecipeHash(merged, "hi")).not.toBe(hash);
});

test("brief CLI samples both sources, audits blind across vendors, drops disagreements, loads shared files and preserves humans", () =>
  project(async (sourceDir) => {
    const sample = join(sourceDir, ".extra");
    await Bun.write(join(sample, "more.json"), JSON.stringify({ title: "Second source" }));
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ body: "Tea and coffee" }));
    await writeFile(
      join(sourceDir, "translator.config.json"),
      JSON.stringify({
        briefsDir: "shared",
        forbiddenTerms: ["Leak"],
        modelRoutes: { "*": { model: "openai/draft", reviewModel: "anthropic/audit" } },
      })
    );
    const script = `
    import {mock} from "bun:test";
    import * as ai from "ai";
    const calls=[];
    mock.module("ai",()=>({...ai, generateText:async({model,prompt})=>{
      const body=JSON.parse(prompt);calls.push({model:model.modelId,body});
      return {output: calls.length===1 ? {addressPolicy:"vous",register:"polite",notes:["a","b","c","d"],avoid:["a","b","c","d","e"],glossary:[{term:"Tea",translated:" Thé "},{term:"Coffee",translated:"wrong"},{term:"Save",translated:"verb"}],examples:[{source:"A",translated:"LEAK"},{source:"B",translated:"Bien"}]} : calls.length===2 ? {addressPolicy:"vous",termCandidates:[{term:"Tea",acceptable:["thé"]},{term:"Coffee",acceptable:["café"]}]} : {addressPolicy:"vous",resolved:true,terms:[]}};
    }}));
    process.execArgv=[];
    process.argv=["bun","translator-agent","brief","-s",process.env.TEST_DIR,"-l",process.env.TEST_LOCALE,"-p","gateway","--sample",process.env.EXTRA,"--json",...process.env.REFRESH?["--refresh"]:[]];
    await import("./src/cli.ts");
    console.log(JSON.stringify(calls));`;
    function run(refresh = false, locale = "fr") {
      const child = Bun.spawnSync([process.execPath, "-e", script], {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          TEST_DIR: sourceDir,
          EXTRA: sample,
          TEST_LOCALE: locale,
          AI_GATEWAY_API_KEY: "test",
          REFRESH: refresh ? "1" : "",
        },
      });
      expect(child.stderr.toString()).toBe("");
      expect(child.exitCode).toBe(0);
      return JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!);
    }
    const calls = run();
    expect(calls).toHaveLength(3);
    expect(calls[0].model).toBe("openai/draft");
    expect(calls[1]).toEqual({
      model: "anthropic/audit",
      body: {
        sourceLocale: "en",
        targetLocale: "fr",
        voice: "",
        formality: "",
        coreTerms: ["Tea", "Coffee"],
        sampleSources: expect.arrayContaining(["Second source", "Tea and coffee"]),
      },
    });
    const file = join(sourceDir, "shared/fr.json");
    const brief = JSON.parse(await readFile(file, "utf8"));
    expect(brief.profile.glossary).toEqual({ Tea: "Thé" });
    expect(brief.profile.examples).toEqual([{ source: "B", translated: "Bien" }]);
    expect(brief.droppedTerms).toContain("Coffee");
    expect(brief.audited).toBe(true);
    expect(run()).toEqual([]);
    expect(run(true)).toHaveLength(3);
    expect(run(false, "km")).toHaveLength(3);
    expect(JSON.parse(await readFile(join(sourceDir, "shared/km.json"), "utf8")).profile.examples).toEqual(
      []
    );
    const opts = { sourceDir, locales: ["fr"], mode: "byok", mockLlm: true } satisfies Parameters<
      typeof translateProject
    >[0];
    expect((await translateProject(opts)).quote.misses).toBe(1);
    const catalogDir = join(sourceDir, ".translator");
    const catalog = await loadCatalog(catalogDir, "fr");
    catalog.entries["a.json#body"]!.origin = "ai";
    catalog.entries["a.json#body"]!.reviewed = true;
    await saveCatalog(catalogDir, catalog);
    expect((await quoteProject(opts)).hits).toBe(1);
    brief.origin = "human";
    brief.profile.register = "personal";
    await writeFile(file, JSON.stringify(brief));
    expect(run(true)).toEqual([]);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(brief);
    expect((await quoteProject(opts)).misses).toBe(1);
  }));

test("cache planning, refresh fallback, verification and rendering reject foreign scripts for the target locale", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ title: "Choose" }));
    const opts = { sourceDir, mode: "byok", locales: ["fr"], mockLlm: true } satisfies Parameters<
      typeof translateProject
    >[0];
    await translateProject(opts);
    const dir = join(sourceDir, ".translator");
    const catalog = await loadCatalog(dir, "fr");
    const entry = catalog.entries["a.json#title"]!;
    entry.translated = "錯";
    entry.origin = "ai";
    await saveCatalog(dir, catalog);
    expect((await quoteProject(opts)).misses).toBe(1);
    expect((await verifyProject(opts)).failed).toBe(1);
    expect((await buildProject({ ...opts, outputDir: join(sourceDir, ".out") })).fallbackSegments).toBe(1);
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return Response.json({ promptVersion: "3", results: [] });
      },
    });
    try {
      await translateProject({
        ...opts,
        mode: "remote",
        mockLlm: false,
        apiUrl: server.url.href,
        refresh: true,
      });
      expect((await loadCatalog(dir, "fr")).entries["a.json#title"]?.status).toBe("needs_review");
    } finally {
      server.stop(true);
    }
  }));

test("BYOK keeps a rejected native draft on broken retry and isolates malformed editor output", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ title: "Hello %@" }));
    await writeFile(
      join(sourceDir, "translator.config.json"),
      JSON.stringify({
        modelRoutes: { "script:Latn": { model: "vendor/writer" }, "*": { reviewModel: "other/editor" } },
      })
    );
    const script = `
    import {mock} from "bun:test";
    import * as ai from "ai";
    const calls=[];
    mock.module("ai",()=>({...ai,generateText:async({model,prompt})=>{
      const {brief,segments:[{id,previous,draft,errors}]}=JSON.parse(prompt);
      const locale=brief.targetLocale;
      calls.push({model:model.modelId,locale,previous,errors});
      if(!draft)return {output:{results:[{id,translated:previous?"Salut":locale==="fr"?"Bonjour %@":"Hallo %@"}]}};
      if(locale==="de")return {output:{reviews:[{}]}};
      return {output:{reviews:[{id,issue:"wrong greeting",category:"brief_error",rating:"broken",translated:null}]}};
    }}));
    const {translateProject}=await import("./src/pipeline.ts");
    const {unreviewed,unresolved,briefErrors,broken,reviewError}=await translateProject({mode:"byok",provider:"gateway",locales:["de","fr"],sourceDir:process.env.TEST_DIR,concurrency:1});
    console.log(JSON.stringify({unreviewed,unresolved,briefErrors,broken,reviewError,calls}));`;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, TEST_DIR: sourceDir, AI_GATEWAY_API_KEY: "test" },
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      unreviewed: 2,
      unresolved: 1,
      briefErrors: 1,
      broken: 1,
      reviewError: expect.stringContaining("Malformed"),
      calls: [
        { model: "vendor/writer", locale: "de" },
        { model: "other/editor" },
        { model: "other/editor" },
        { model: "vendor/writer", locale: "fr" },
        { model: "other/editor" },
        { previous: "Bonjour %@", errors: ["wrong greeting"] },
        { model: "other/editor" },
      ],
    });
    expect((await loadCatalog(join(sourceDir, ".translator"), "fr")).entries["a.json#title"]).toMatchObject({
      translated: "Bonjour %@",
      reviewed: false,
      status: "ok",
      warnings: ["wrong greeting"],
    });
  }));

test("English glossary plurals affect prompts and keys without substring collisions", async () => {
  const { matchesTerm } = await import("../src/transcreate.ts");
  for (const [term, text] of Object.entries({
    family: "families",
    keepsake: "KEEPSAKES",
    box: "boxes",
    toy: "toys",
  }))
    expect(matchesTerm(text, term)).toBe(true);
  expect(matchesTerm("discard", "card")).toBe(false);
  expect(matchesTerm("petal", "pet")).toBe(false);
  const key = (matchingGlossary: Record<string, string>) =>
    computeSegmentKey({
      source: "Families",
      sourceLocale: "en",
      targetLocale: "es",
      kind: "label",
      matchingGlossary,
      voiceVersion: "1",
    });
  expect(key({ family: "familia" })).not.toBe(key({}));
});

test("BYOK rate limits leave later batches and locales running and translate CLI reports failure", () =>
  project(async (sourceDir) => {
    await writeFile(
      join(sourceDir, "a.json"),
      JSON.stringify(Array.from({ length: 26 }, (_, i) => `row ${i}`))
    );
    const script = `
    import {mock} from "bun:test";
    import * as ai from "ai";
    const schedule=globalThis.setTimeout;
    let sleeps=0;
    globalThis.setTimeout=(fn,ms,...args)=>{
      if(ms!==500)return schedule(fn,ms,...args);
      sleeps++;
      return schedule(fn,0,...args);
    };
    mock.module("ai",()=>({...ai,generateText:async({prompt})=>{
      const {brief,segments}=JSON.parse(prompt);
      if(brief.targetLocale==="fr"&&segments.length===25)throw Object.assign(new Error("rate limited"),{statusCode:429});
      return {output:{results:segments.map(({id})=>({id,translated:"OK"}))}};
    }}));
    process.execArgv=[];process.argv=["bun","agent","translate","-s",process.env.TEST_DIR,"-l","fr,de","-p","gateway","--no-review","-c","1","--json"];
    await import("./src/cli.ts");
    if(sleeps!==1)process.exitCode=2;`;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, TEST_DIR: sourceDir, AI_GATEWAY_API_KEY: "test" },
    });
    expect(child.exitCode).toBe(1);
    expect(JSON.parse(child.stdout.toString())).toMatchObject({
      translated: 27,
      localeErrors: { fr: "rate limited" },
    });
  }));

test("only versioned unreviewed AI entries are replanned when review is enabled", () =>
  project(async (sourceDir) => {
    const opts = { sourceDir, locales: ["fr"] };
    await writeFile(join(sourceDir, "a.json"), JSON.stringify(["One", "Two", "Three", "Four"]));
    await translateProject({ ...opts, mode: "byok", mockLlm: true });
    const dir = join(sourceDir, ".translator");
    const catalog = await loadCatalog(dir, "fr");
    for (const entry of Object.values(catalog.entries)) entry.origin = "ai";
    delete catalog.entries["a.json#1"]!.reviewed;
    delete catalog.entries["a.json#2"]!.recipeHash;
    catalog.entries["a.json#3"]!.reviewed = true;
    await saveCatalog(dir, catalog);
    expect(await quoteProject(opts)).toMatchObject({ misses: 1, hits: 3 });
    expect((await translateProject({ ...opts, mode: "byok", review: false, dryRun: true })).quote.hits).toBe(
      4
    );
    await writeFile(join(sourceDir, "translator.config.json"), JSON.stringify({ review: false }));
    expect((await quoteProject(opts)).hits).toBe(4);
  }));

test("human brief phrase bans survive empty config defaults but AI bans never apply", async () => {
  const { withBrief } = await import("../src/briefs.ts");
  const config = ProjectConfigSchema.parse({ locales: { fr: { register: "warm" } } });
  const profile = { forbiddenPhrases: ["à éviter"] };
  expect(withBrief(config, "fr", profile, "human").locales.fr?.forbiddenPhrases).toEqual(["à éviter"]);
  expect(withBrief(config, "fr", profile, "ai").locales.fr?.forbiddenPhrases).toEqual([]);
});

test("brief command repairs once, clamps locally, adjudicates policy and reports only failed locales", () =>
  project(async (sourceDir) => {
    await writeFile(join(sourceDir, "a.json"), JSON.stringify({ title: "Tea" }));
    const script = `
    import {mock} from "bun:test";
    import * as ai from "ai";
    import {z} from "zod";
    const counts={};const models=[];const adjudicated=[];
    mock.module("ai",()=>({...ai,Output:{...ai.Output,object:({schema})=>{
      if(/minItems|maxItems|minLength|maxLength/.test(JSON.stringify(z.toJSONSchema(schema))))throw new Error("unsupported schema constraints");
      return {schema};
    }},generateText:async({model,prompt})=>{
      const {targetLocale:locale,coreTerms,mismatches,draftPolicy,auditPolicy}=JSON.parse(prompt);
      models.push(model.modelId);
      if(mismatches){adjudicated.push([locale,draftPolicy,auditPolicy]);return {output:{addressPolicy:"Collective",resolved:locale==="es",terms:[]}};}
      if(coreTerms)return {output:{addressPolicy:"Formal",termCandidates:[]}};
      counts[locale]=(counts[locale]??0)+1;
      return {output:{addressPolicy:locale==="de"||counts[locale]===1?"  ":" Informal ",register:" Warm ",notes:[" one "],avoid:["x".repeat(400)],glossary:[],examples:[]}};
    }}));
    process.execArgv=[];process.argv=["bun","agent","brief","-s",process.env.TEST_DIR,"-l","de,fr,es","-p","gateway","--json","-c","1"];
    await import("./src/cli.ts");
    console.log(JSON.stringify({counts,models,adjudicated}));`;
    const child = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, TEST_DIR: sourceDir, AI_GATEWAY_API_KEY: "test" },
    });
    expect(child.exitCode).toBe(1);
    const lines = child.stdout.toString().trim().split("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({
      generated: ["fr", "es"],
      skipped: [],
      failed: { de: expect.any(String) },
    });
    const calls = JSON.parse(lines[1]!);
    expect(calls.counts).toEqual({ de: 2, fr: 2, es: 2 });
    expect(calls.models).toContain("anthropic/claude-sonnet-5.6");
    expect(calls.adjudicated).toEqual([
      ["fr", "Informal", "Formal"],
      ["es", "Informal", "Formal"],
    ]);
    const brief = async (locale: string) =>
      JSON.parse(await readFile(join(sourceDir, ".translator", "briefs", `${locale}.json`), "utf8"));
    expect(await brief("fr")).toMatchObject({
      audited: false,
      profile: { register: "Warm", notes: ["one"], avoid: ["x".repeat(200)] },
    });
    expect(await brief("es")).toMatchObject({ audited: true, profile: { addressPolicy: "Collective" } });
  }));

test("review routing strips configured direct-provider prefixes, requires keys, and warns once for same-vendor Gateway reviews", async () => {
  const { resolveReviewModel } = await import("../src/briefs.ts");
  const original = process.env.OPENAI_API_KEY;
  const warnings: string[] = [];
  const warn = console.warn;
  try {
    delete process.env.OPENAI_API_KEY;
    expect(() => resolveReviewModel("anthropic", "claude", "openai/critic")).toThrow(/OPENAI_API_KEY/);
    process.env.OPENAI_API_KEY = "test";
    expect(resolveReviewModel("anthropic", "claude", "openai/critic")).toMatchObject({
      modelId: "critic",
      provider: expect.stringContaining("openai"),
    });
    expect(() => resolveReviewModel("google", "gemini", "unknown/model")).toThrow(/unknown/i);
    console.warn = (message) => warnings.push(String(message));
    for (let i = 0; i < 2; i++)
      expect(resolveReviewModel("gateway", "vendor-a/draft", "vendor-a/critic")).toMatchObject({
        modelId: "vendor-a/critic",
      });
    expect(warnings).toHaveLength(1);
  } finally {
    console.warn = warn;
    if (original === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = original;
  }
});
