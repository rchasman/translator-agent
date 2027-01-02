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
          promptVersion: "2",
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
        review: false,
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
        return { output: draft ? { reviews: [{ id, verdict: "revise", issue: "address", translated: "שמרו את השם" }] }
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
        const initial = JSON.parse(await req.text()).review;
        if (!initial && retry === undefined) return new Response("busy", { status: 503 });
        return Response.json({
          promptVersion: "2",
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
        return Response.json({ promptVersion: "2", results: [{ id: "a.json#title", translated }] });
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
