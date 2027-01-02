import { z } from "zod";
import { ReviewOutputSchema, transcreate, localeCraftRules } from "../api/lib/transcreate";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { TranslationJobInput, runTranslationWorkflow } from "../api/workflows/translate-job";
import { getArtifactStore, MemoryBlobStore, resetMemoryStore } from "../api/lib/storage";
import { GET as discover } from "../api/app/api/discover/route";
import { POST as quote } from "../api/app/api/quote/route";
import { POST as translate } from "../api/app/api/translate-batch/route";
import { POST as fund } from "../api/app/api/credits/fund/route";
import { POST as webhook } from "../api/app/api/webhooks/[rail]/route";
import { POST as jobs } from "../api/app/api/jobs/route";
import { createHash } from "node:crypto";
import { BatchRequestSchema, JobRequestSchema, quoteSegments, translateSegmentBatch, isTranslationProviderReady, validateSegment } from "../api/lib/batch-translate";
import { GET as getJob } from "../api/app/api/jobs/[id]/route";
import { railNames, resetBillingState, signMockL402, signMockProviderWebhook, signMockX402 } from "../api/lib/rails";

const intentSchema = z.object({ intentId: z.string() });
const resultSchema = z.object({
  results: z.array(z.object({ translated: z.string(), status: z.string(), id: z.string() })),
  billing: z.object({ amountMicros: z.string() }),
}).passthrough();
const env = { ...process.env };
beforeEach(() => {
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.VERCEL_ENV;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.AI_GATEWAY_API_KEY;
  delete process.env.TRANSLATOR_FREE_API_KEYS;
  delete process.env.TRANSLATOR_API_KEYS;
  process.env.TRANSLATOR_ENABLE_MOCK_RAILS = "1";
  process.env.TRANSLATOR_MOCK_LLM = "1";
  resetMemoryStore();
  resetBillingState();
});
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
});

test("memory artifacts round-trip across store instances and filter paths", async () => {
  const store = getArtifactStore();
  expect(store.backend).toBe("memory");
  await store.putJson("jobs/a.json", { locale: "fr" });
  await store.putJson("other/b.json", false);
  expect(await new MemoryBlobStore().getJson<{locale: string}>("jobs/a.json")).toEqual({ locale: "fr" });
  expect(await store.listPaths("jobs/")).toEqual(["jobs/a.json"]);
  resetMemoryStore();
  expect(await store.getJson("jobs/a.json")).toBeNull();
});

const batch = { locale: "fr", segments: [{ id: "title", kind: "text", source: "Good day" }] };
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://example.test", { method: "POST", body: JSON.stringify(body), headers });

test("discovery advertises active rails, storage, workflows and routes", async () => {
  const data = z.object({ storage: z.string(), workflow: z.string(), rails: z.array(z.string()), endpoints: z.record(z.string(), z.unknown()) }).parse(await (await discover()).json());
  expect(data.storage).toBe("memory");
  expect(data.workflow).toBe("vercel-workflow");
  expect(data.rails).toEqual(["mock-provider", "mock-x402", "mock-l402"]);
  expect(Object.keys(data.endpoints)).toEqual(expect.arrayContaining([
    "POST /api/translate", "POST /api/quote", "POST /api/translate-batch", "POST /api/jobs",
    "GET /api/jobs/:id", "GET /api/jobs/:id/:locale", "POST /api/credits/fund", "POST /api/webhooks/:rail",
  ]));
});

test("quote counts word-locales and rejects invalid locale and duplicate ids", async () => {
  const response = await quote(post({ locales: ["fr", "es"], segments: batch.segments }));
  expect(await response.json()).toMatchObject({ words: 2, localeCount: 2, billableWordLocales: 4, amountMicros: "400", priceUsd: "0.000400" });
  const multilingual = await quote(post({ locale: "fr", segments: [{ id: "a", kind: "body", source: "Hello <0>世界</0>!" }] }));
  expect(await multilingual.json()).toMatchObject({ words: 3, amountMicros: "400" });
  expect((await quote(post({ ...batch, locale: "!" }))).status).toBe(400);
  expect((await quote(post({ ...batch, segments: [...batch.segments, ...batch.segments] }))).status).toBe(400);
});

const bearer = { authorization: "Bearer ta_mock_customer" };
const provider = { params: Promise.resolve({ rail: "mock-provider" }) };

test("batch rejects malformed JSON, invalid authentication and conflicting payment credentials", async () => {
  expect((await translate(new Request("https://example.test", { method: "POST", body: "{" }))).status).toBe(400);
  expect((await translate(post(batch, { authorization: "Bearer wrong" }))).status).toBe(401);
  expect((await translate(post(batch, { authorization: "L402 a:b", "payment-signature": "bad" }))).status).toBe(400);
});

test("both challenges are advertised, x402 is request-bound and replays the original receipt", async () => {
  const unpaid = await translate(post(batch));
  expect(unpaid.status).toBe(402);
  expect(unpaid.headers.get("www-authenticate")).toMatch(/^L402 macaroon=".+", invoice=".+"/);
  const challenge = JSON.parse(Buffer.from(unpaid.headers.get("payment-required") ?? "", "base64").toString());
  expect(challenge).toMatchObject({ x402Version: 2, scheme: "exact", network: "eip155:8453", amount: "200" });
  expect(await unpaid.json()).toMatchObject({ rails: ["mock-provider", "mock-x402", "mock-l402"], intentId: challenge.intentId });
  const headers = { "payment-signature": signMockX402(challenge.intentId) };
  expect((await translate(post({ ...batch, locale: "es" }, headers))).status).toBe(402);
  const paid = await translate(post(batch, headers));
  expect(paid.status).toBe(200);
  const result = await paid.json();
  const parsed = resultSchema.parse(result);
  expect(parsed.results[0]?.translated).not.toBe("Good day");
  expect(parsed.billing.amountMicros).toBe("200");
  expect(await (await translate(post(batch, headers))).json()).toEqual(result);
  expect(await getArtifactStore().listPaths("receipts/mock-x402/")).toEqual([`receipts/mock-x402/${challenge.intentId}.json`]);
});

test("L402 preserves tokens, URLs and protected terms, and QA failures cost nothing", async () => {
  const source = "<0>Acme</0> {{name}} {var} https://example.test";
  const body = { ...batch, doNotTranslate: ["Acme"], segments: [
    { id: "a", kind: "body", source }, { id: "b", kind: "cta", source: "Buy", maxChars: 3 },
  ] };
  const { intentId } = intentSchema.parse(await (await translate(post(body))).json());
  const response = await translate(post(body, { authorization: signMockL402(intentId) }));
  expect(response.status).toBe(200);
  const result = resultSchema.parse(await response.json());
  expect(result.results[0]?.translated).toContain(source);
  expect(result.results[1]).toEqual({ id: "b", translated: "Buy", status: "needs_review" });
  expect(result.billing.amountMicros).toBe("1000");
});

test("provider verifies raw bytes, deduplicates settlements and only permits one concurrent spend", async () => {
  const checkout = await fund(post({ rail: "mock-provider", amountMicros: "200" }, bearer));
  expect(checkout.status).toBe(201);
  const { checkoutUrl, intentId } = intentSchema.extend({ checkoutUrl: z.string() }).parse(await checkout.json());
  expect(checkoutUrl).toContain(intentId);
  const event = { intentId, type: "settled" };
  expect((await webhook(post(event, { "x-mock-signature": "invalid" }), provider)).status).toBe(401);
  const send = () => webhook(post(event, { "x-mock-signature": signMockProviderWebhook(JSON.stringify(event)) }), provider);
  expect(await (await send()).json()).toEqual({ processed: true });
  expect(await (await send()).json()).toEqual({ processed: false });
  const spends = await Promise.all([translate(post(batch, bearer)), translate(post(batch, bearer))]);
  expect(spends.map(response => response.status).sort()).toEqual([200, 402]);
});

for (const rail of ["mock-x402", "mock-l402"]) {
  test(`${rail} funding credits an account exactly once`, async () => {
    const input = { rail, amountMicros: "200" };
    const unpaid = await fund(post(input, bearer));
    expect(unpaid.status).toBe(402);
    const { intentId } = intentSchema.parse(await unpaid.json());
    const proof: Record<string, string> = rail === "mock-x402"
      ? { "payment-signature": signMockX402(intentId) } : { authorization: signMockL402(intentId) };
    expect((await fund(post(input, proof))).status).toBe(200);
    expect(await (await fund(post(input, proof))).json()).toMatchObject({ processed: false });
    expect((await translate(post(batch, bearer))).status).toBe(200);
    expect((await translate(post(batch, bearer))).status).toBe(402);
  });
}

test("reversal is terminal, including after delayed settlement retries", async () => {
  const checkout = await fund(post({ rail: "mock-provider", amountMicros: "200" }, bearer));
  const { intentId } = intentSchema.parse(await checkout.json());
  const send = async (type: string) => {
    const event = { intentId, type };
    return (await webhook(post(event, { "x-mock-signature": signMockProviderWebhook(JSON.stringify(event)) }), provider)).json();
  };
  expect(await send("settled")).toEqual({ processed: true });
  expect(await send("reversed")).toEqual({ processed: true });
  expect(await send("settled")).toEqual({ processed: false });
  expect((await translate(post(batch, bearer))).status).toBe(402);
});

const comp = { authorization: "Bearer owner-key", "Idempotency-Key": "owner-retry" };
const freeBilling = { rail: "comp", amountMicros: "0", priceUsd: "0.000000" };
function configureComp() {
  delete process.env.TRANSLATOR_ENABLE_MOCK_RAILS;
  process.env.TRANSLATOR_FREE_API_KEYS = "first-owner, , owner-key , ta_mock_customer";
}

test("comp batches capture zero without paid rails and replay only the same request", async () => {
  configureComp();
  const first = await translate(post(batch, comp));
  expect(first.status).toBe(200);
  const output = await first.json();
  expect(output).toMatchObject({ billing: freeBilling, qa: { passed: 1 } });
  expect(await (await translate(post(batch, comp))).json()).toEqual(output);
  const conflict = await translate(post({ ...batch, locale: "de" }, comp));
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ error: "idempotency_key_conflict" });
  const store = getArtifactStore();
  const receipts = await store.listPaths("receipts/comp/");
  expect(receipts).toHaveLength(1);
  expect(await store.getJson(receipts[0]!)).toMatchObject({ state: "captured", amountMicros: "0" });
});

test("comp access does not extend to anonymous, invalid, mock or unfunded paid callers", async () => {
  configureComp();
  const check = async (headers: Record<string, string>, status: number, error: string) => {
    for (const response of [await translate(post(batch, headers)), await jobs(post({ locales: ["fr"], segments: batch.segments }, headers))]) {
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error });
    }
  };
  await check({}, 402, "payment_required");
  await check({ authorization: "Bearer owner-key-wrong" }, 401, "unauthorized");
  await check(bearer, 401, "unauthorized");
  process.env.TRANSLATOR_API_KEYS = "paid-key";
  await check({ authorization: "Bearer paid-key" }, 402, "payment_required");
  expect((await translate(post(batch, comp))).status).toBe(200);
});

test("comp jobs replay the queued job and finish with zero billing", async () => {
  configureComp();
  const workflow = await import(Bun.resolveSync("workflow/api", `${import.meta.dir}/../api`));
  const queue: Array<() => ReturnType<typeof runTranslationWorkflow>> = [];
  const body = { locales: ["fr", "de"], segments: batch.segments };
  const submit = () => jobs(post(body, comp));
  const start = spyOn(workflow, "start").mockImplementation(
    async (run: typeof runTranslationWorkflow, [input]: [TranslationJobInput]) => {
      queue.push(() => run(input));
      if (queue.length === 1) {
        const pending = await submit();
        expect(pending.status).toBe(409);
        expect(await pending.json()).toEqual({ error: "payment_in_progress" });
      }
      return { runId: "test-run" };
    }
  );
  try {
    const first = await submit();
    expect(first.status).toBe(202);
    const output = await first.json();
    expect(output).toMatchObject({ billing: freeBilling, status: "queued" });
    const replay = await submit();
    expect(replay.status).toBe(202);
    expect(await replay.json()).toEqual(output);
    expect((await jobs(post({ ...body, locales: ["ja"] }, comp))).status).toBe(409);
    expect(queue).toHaveLength(1);
    const manifest = await queue[0]!();
    expect(manifest).toMatchObject({ billing: freeBilling, status: "completed" });
    expect(manifest.catalogs.map(item => item.amountMicros)).toEqual(["0", "0"]);
    expect(await (await submit()).json()).toEqual(output);
    const read = await getJob(post({}, comp), { params: Promise.resolve({ id: manifest.jobId }) });
    expect(await read.json()).toMatchObject({ billing: freeBilling });
  } finally {
    start.mockRestore();
  }
});

test("comp keys cannot fund a balance", async () => {
  configureComp();
  const response = await fund(post({ rail: "mock-provider", amountMicros: "100" }, comp));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "comp_key_funding_not_needed" });
});

test("disabling mocks removes challenges and only accepts configured keys", async () => {
  delete process.env.TRANSLATOR_ENABLE_MOCK_RAILS;
  process.env.TRANSLATOR_API_KEYS = "first, second";
  expect((await translate(post(batch, bearer))).status).toBe(401);
  const response = await translate(post(batch, { authorization: "Bearer second" }));
  expect(response.status).toBe(402);
  expect(response.headers.has("payment-required")).toBe(false);
  expect(response.headers.has("www-authenticate")).toBe(false);
  expect(await response.json()).toMatchObject({ rails: [] });
});

test("mock transcreation adapts greetings without changing protected phrases", async () => {
  const request = { locale: "fr", doNotTranslate: ["Hello World"], segments: [
    { id: "a", kind: "heading", source: "Hello France" },
    { id: "b", kind: "body", source: "Hello World" },
  ] };
  const { intentId } = intentSchema.parse(await (await translate(post(request))).json());
  const response = await translate(post(request, { authorization: signMockL402(intentId) }));
  const { results } = resultSchema.parse(await response.json());
  expect(results[0]?.translated).toContain("Bonjour France");
  expect(results[1]?.translated).toContain("Hello World");
});

test("mock rails require opt-in, including when a mock key was explicitly configured", async () => {
  delete process.env.TRANSLATOR_ENABLE_MOCK_RAILS;
  process.env.TRANSLATOR_API_KEYS = "ta_mock_customer";
  expect((await translate(post(batch, bearer))).status).toBe(401);
  expect(railNames()).toEqual([]);
  expect((await translate(post(batch))).status).toBe(503);
  expect((await fund(post({ rail: "mock-provider", amountMicros: "100" }))).status).toBe(503);
});

test("production refuses mock payments, translations and memory storage even with opt-ins", async () => {
  process.env.VERCEL_ENV = "production";
  expect(railNames()).toEqual([]);
  expect((await translate(post(batch, bearer))).status).toBe(401);
  expect((await translate(post(batch))).status).toBe(503);
  expect(() => getArtifactStore()).toThrow("BLOB_READ_WRITE_TOKEN");
});

test("hosted gateway alone enables translation, but blank keys do not", () => {
  delete process.env.TRANSLATOR_MOCK_LLM;
  process.env.AI_GATEWAY_API_KEY = "gateway-test";
  expect(isTranslationProviderReady()).toBe(true);
  process.env.AI_GATEWAY_API_KEY = " ";
  process.env.ANTHROPIC_API_KEY = " ";
  expect(isTranslationProviderReady()).toBe(false);
});

test("missing translation provider fails before billing jobs or batches", async () => {
  delete process.env.TRANSLATOR_MOCK_LLM;
  for (const response of [await translate(post(batch, bearer)), await jobs(post({ locales: ["fr"], segments: batch.segments }, bearer))]) {
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "translation_provider_unconfigured" });
  }
  expect(await getArtifactStore().listPaths("")).toEqual([]);
});

test("idempotent Bearer batches replay the captured response and bind the original request", async () => {
  const input = { rail: "mock-x402", amountMicros: "400" };
  const { intentId } = intentSchema.parse(await (await fund(post(input, bearer))).json());
  await fund(post(input, { "payment-signature": signMockX402(intentId) }));
  const headers = { ...bearer, "Idempotency-Key": "repeat" };
  const first = await translate(post(batch, headers));
  expect(first.status).toBe(200);
  expect(await (await translate(post(batch, headers))).json()).toEqual(await first.json());
  expect((await translate(post({ ...batch, locale: "de" }, headers))).status).toBe(409);
  expect((await translate(post(batch, bearer))).status).toBe(200);
  expect((await translate(post(batch, bearer))).status).toBe(402);
});

test("hosted quotes apply a character floor and enforce request-wide limits", async () => {
  const segments = [{ id: "a", kind: "text", source: "x".repeat(51) }];
  expect(await (await quote(post({ locales: ["de", "en"], segments }))).json()).toMatchObject({ words: 1, billableWordLocales: 22, amountMicros: "2200" });
  for (const extra of [
    { segments: Array.from({ length: 11 }, (_, i) => ({ id: String(i), kind: "body", source: "x".repeat(5000) })) },
    { voice: "x".repeat(4001) }, { doNotTranslate: Array(51).fill("a") }, { doNotTranslate: ["x".repeat(101)] },
    { glossary: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [String(i), "term"])) },
  ]) expect((await quote(post({ ...batch, ...extra }))).status).toBe(400);
});

test("hosted QA accepts reordered placeholder groups but not missing or duplicated tokens", () => {
  const item = { id: "a", source: "<1>hello</1> <0>world</0>", kind: "body" } satisfies Parameters<typeof validateSegment>[0];
  expect(validateSegment(item, "<0>world</0> <1>hello</1>")).toBe(true);
  expect(validateSegment(item, "<0>world</0> <0>hello</0>")).toBe(false);
  expect(validateSegment(item, "<0>world</0> hello")).toBe(false);
});

test("manifest and locale catalog require owner or job token, never disclose credentials", async () => {
  const id = crypto.randomUUID();
  const store = getArtifactStore();
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const manifest = { jobId: id, locales: ["fr"], status: "completed" };
  await store.putJson(`jobs/${id}/manifest.json`, {
    ...manifest, ownerAccountId: digest(JSON.stringify("ta_mock_customer")), accessTokenHash: digest("secret"),
  });
  const catalog = { locale: "fr", results: [{ id: "a", translated: "Bonjour" }] };
  await store.putJson(`jobs/${id}/fr.json`, catalog);
  const read = (headers: Record<string, string>) => new Request("https://example.test", { headers });
  const job = (headers: Record<string, string>) => getJob(read(headers), { params: Promise.resolve({ id }) });
  expect((await job({})).status).toBe(401);
  expect((await job({ authorization: "Bearer ta_mock_other" })).status).toBe(403);
  expect(await (await job(bearer)).json()).toEqual(manifest);
  expect(await (await job({ "X-Job-Token": "secret" })).json()).toEqual(manifest);
  const { GET } = await import("../api/app/api/jobs/[id]/[locale]/route");
  const download = (headers: Record<string, string>, locale = "fr") => GET(read(headers), { params: Promise.resolve({ id, locale }) });
  expect((await download({})).status).toBe(401);
  expect((await download({ "X-Job-Token": "wrong" })).status).toBe(403);
  expect((await download({ authorization: "Bearer ta_mock_other" })).status).toBe(403);
  expect(await (await download({ "X-Job-Token": "secret" })).json()).toEqual(catalog);
  expect(await (await download(bearer)).json()).toEqual(catalog);
  expect((await download(bearer, "../fr")).status).toBe(404);
  await store.putJson(`jobs/${id}/de.json`, catalog);
  expect((await download(bearer, "de")).status).toBe(404);
});

test("hosted validation translates ICU branch copy but protects arguments, formats, markup and URLs", () => {
  const source = "{n, plural, one {# name} other {# names}} %@ %lld https://x.test/%20a";
  const item = { id: "a", kind: "body", source } satisfies Parameters<typeof validateSegment>[0];
  const text = "{n, plural, one {# имя} other {# имён}} %2$lld %1$@ https://x.test/%20a";
  expect(validateSegment(item, text)).toBe(true);
  for (const invalid of [
    text.replace("{n,", "{m,"),
    text.replace("%2$lld", "%2$d"),
    text + "<script>",
    text + "{run()}",
    text.replace("x.test", "y.test"),
  ])
    expect(validateSegment(item, invalid)).toBe(false);
});

test("hosted schemas keep native brief and retry context for batches and jobs", () => {
  const payload = {
    voice: "x".repeat(1200),
    formality: "informal",
    forbiddenPunctuation: [";"],
    review: false,
    localeProfile: { addressPolicy: "plural", examples: [{ source: "Save", translated: "שמרו" }] },
    segments: [
      {
        id: "a",
        kind: "label",
        styleHint: "cta",
        source: "Save",
        context: "actions.save",
        previous: "שמור",
        errors: ["plural"],
      },
    ],
  };
  expect(BatchRequestSchema.parse({ ...payload, locale: "he" })).toMatchObject(payload);
  expect(JobRequestSchema.parse({ ...payload, locales: ["he"] })).toMatchObject(payload);
});

test("native review accepts improvements but not broken placeholders or new style violations; ignores stray IDs", async () => {
  const req = BatchRequestSchema.parse({
    locale: "ru",
    forbiddenPunctuation: [";"],
    segments: ["a", "b", "c"].map((id) => ({ id, source: "Hello %@", kind: "label" })),
  });
  const drafts = async () => ({
    results: ["a", "b", "c", "unexpected"].map((id) => ({ id, translated: "Привет %@" })),
  });
  const result = await translateSegmentBatch(req, {
    draft: drafts,
    review: async () => ({
      reviews: [
        { id: "a", category: "register", rating: "stiff", issue: "tone", translated: "Здравствуйте, %@" },
        { id: "b", category: "register", rating: "stiff", issue: "tone", translated: "Привет" },
        { id: "c", category: "register", rating: "stiff", issue: "tone", translated: "Привет; %@" },
      ],
    }),
  });
  expect(result).toMatchObject({ reviewed: false, promptVersion: "3", qa: { passed: 3, needsReview: 0 } });
  expect(result.results.map((row) => row.translated)).toEqual(["Здравствуйте, %@", "Привет %@", "Привет %@"]);
  for (const review of [
    async () => {
      throw new Error("timeout");
    },
    async () => ({ reviews: [] }),
  ]) {
    const fallback = await translateSegmentBatch(req, { draft: drafts, review });
    expect(fallback.reviewed).toBe(false);
    expect(fallback.results.map((row) => row.translated)).toEqual(Array(3).fill("Привет %@"));
  }
});

test("hosted chunks retry only flawed drafts once within the original charge", async () => {
  const req = BatchRequestSchema.parse({
    locale: "he",
    review: false,
    forbiddenPunctuation: [";"],
    segments: Array.from({ length: 26 }, (_, i) => ({ id: String(i), kind: "label", source: "Save %@" })),
  });
  const batches: string[][] = [];
  const result = await translateSegmentBatch(req, {
    async draft({ prompt }) {
      const { segments } = z
        .object({
          segments: z.array(
            z.object({
              id: z.string(),
              previous: z.string().optional(),
              errors: z.array(z.string()).optional(),
            })
          ),
        })
        .parse(JSON.parse(prompt));
      batches.push(segments.map((item) => item.id));
      if (segments.length === 2)
        expect(segments).toMatchObject([
          { id: "0", previous: "שמרו; %@", errors: [expect.stringContaining(";")] },
          { id: "1", previous: "שמרו", errors: [expect.stringContaining("specifier")] },
        ]);
      return {
        results: segments.map(({ id, previous }) => ({
          id,
          translated: id === "0" ? "שמרו; %@" : id === "1" && !previous ? "שמרו" : "שמרו %@",
        })),
      };
    },
    async review() {
      throw new Error("review disabled");
    },
  });
  expect(batches.map((batch) => batch.length)).toEqual([25, 1, 2]);
  expect(result.results[0]).toMatchObject({
    translated: "שמרו; %@",
    status: "ok",
    warnings: [expect.stringContaining(";")],
    retried: true,
  });
  expect(result.qa).toEqual({ passed: 26, needsReview: 0 });
  expect(result.amountMicros).toBe(quoteSegments(req.segments).amountMicros.toString());
});

test("strict editor output requires a nullable translation and never hides permanent failures", async () => {
  const row = { id: "a", category: "none", rating: "natural", issue: "" };
  expect(ReviewOutputSchema.safeParse({ reviews: [row] }).success).toBe(false);
  expect(ReviewOutputSchema.safeParse({ reviews: [{ ...row, translated: null }] }).success).toBe(true);
  expect(z.toJSONSchema(ReviewOutputSchema)).toMatchObject({
    additionalProperties: false,
    properties: {
      reviews: {
        items: {
          additionalProperties: false,
          required: ["id", "issue", "category", "rating", "translated"],
        },
      },
    },
  });
  const req = BatchRequestSchema.parse(batch);
  const draft = async () => ({ results: [{ id: "title", translated: "Bonjour" }] });
  for (const error of [
    Object.assign(new Error("unauthorized"), { statusCode: 401 }),
    new Error("missing model"),
    new Error("invalid schema"),
  ]) {
    await expect(
      transcreate(
        req,
        {
          draft,
          review: async () => {
            throw error;
          },
        },
        true,
        () => ({ ok: true, styleErrors: [] })
      )
    ).rejects.toThrow(error.message);
  }
  expect(await translateSegmentBatch(req, { draft, review: async () => ({ reviews: [row] }) })).toMatchObject(
    { reviewed: false, reviewError: expect.any(String) }
  );
  const fallback = await translateSegmentBatch(req, {
    draft,
    review: async () => {
      throw Object.assign(new Error("slow down"), { status: 429 });
    },
  });
  expect(fallback).toMatchObject({
    reviewed: false,
    reviewError: expect.stringContaining("slow down"),
    results: [{ translated: "Bonjour", reviewed: false }],
  });
});

test("partial drafts get independent editor verdicts; repaired missing rows also get reviewed", async () => {
  const req = BatchRequestSchema.parse({
    ...batch,
    segments: [...batch.segments, { id: "b", source: "Bye", kind: "label" }],
  });
  let calls = 0;
  const result = await translateSegmentBatch(req, {
    draft: async () => ({
      results: [calls++ ? { id: "b", translated: "Salut" } : { id: "title", translated: "Bonjour" }],
    }),
    review: async ({ prompt }) => {
      const id = calls === 1 ? "title" : "b";
      expect(JSON.parse(prompt).segments.map((item: { id: string }) => item.id)).toEqual([id]);
      return { reviews: [{ id, category: "none", rating: "natural", issue: "", translated: null }] };
    },
  });
  expect(result.results).toMatchObject([
    { reviewed: true, retried: false },
    { reviewed: true, retried: true },
  ]);
  expect(result.reviewed).toBe(true);
});

test("locale craft preserves universal rules and project address precedence", () => {
  for (const tag of ["he", "ru", "eu"]) {
    expect(localeCraftRules(tag)).toContain("morphology");
    expect(localeCraftRules(tag)).toContain("localeProfile.addressPolicy overrides");
  }
});

test("strict hosted jobs and batches bound every prompt input", () => {
  const long = "a".repeat(201);
  const tooMany = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [String(i), "x"]));
  for (const extra of [
    { typo: 1 },
    { glossary: { [long]: "x" } },
    { glossary: { x: long } },
    { localeProfile: { glossary: tooMany } },
    { localeProfile: { glossary: { x: long } } },
    { errors: { a: Array(11).fill("bad") } },
    { errors: { a: ["x".repeat(301)] } },
    { errors: Object.fromEntries(Object.keys(tooMany).map((key) => [key, []])) },
  ]) {
    expect(BatchRequestSchema.safeParse({ ...batch, ...extra }).success).toBe(false);
    expect(JobRequestSchema.safeParse({ locales: ["fr"], segments: batch.segments, ...extra }).success).toBe(
      false
    );
  }
  for (const extra of [
    { context: "x".repeat(1001) },
    { previous: "x".repeat(6001) },
    { errors: Array(11).fill("bad") },
    { errors: ["x".repeat(301)] },
    { placeholders: Array(31).fill("x") },
    { placeholders: ["x".repeat(101)] },
  ])
    expect(
      BatchRequestSchema.safeParse({ ...batch, segments: [{ ...batch.segments[0], ...extra }] }).success
    ).toBe(false);
});

test("hosted style retries retain a reviewed native draft on damage, timeout or additional warnings", async () => {
  const req = BatchRequestSchema.parse({ ...batch, forbiddenPunctuation: [";", "—"] });
  for (const retry of ["", "Pire; —", "Good day", null]) {
    let first = true;
    const result = await translateSegmentBatch(req, {
      async draft() {
        if (!first && retry === null) throw new Error("timeout");
        const translated = first ? "Bonjour;" : retry;
        first = false;
        return { results: [{ id: "title", translated }] };
      },
      async review() {
        return {
          reviews: [{ id: "title", category: "none", rating: "natural", issue: "", translated: null }],
        };
      },
    });
    expect(result.results[0]).toMatchObject({
      translated: "Bonjour;",
      status: "ok",
      reviewed: true,
      retried: true,
      warnings: [expect.stringContaining(";")],
    });
  }
});

test("hosted deadline bounds both passes, with two chunks in flight and late reviews skipped", async () => {
  const req = BatchRequestSchema.parse({
    ...batch,
    segments: Array.from({ length: 76 }, (_, i) => ({ id: String(i), kind: "label", source: "Hi" })),
  });
  const start = Date.now();
  const now = spyOn(Date, "now").mockReturnValue(start);
  let active = 0,
    peak = 0,
    reviews = 0;
  try {
    const result = await translateSegmentBatch(req, {
      async draft({ prompt, abortSignal }) {
        expect(abortSignal).toBeInstanceOf(AbortSignal);
        const { segments } = BatchRequestSchema.shape.segments
          .transform((segments) => ({ segments }))
          .parse(JSON.parse(prompt).segments);
        peak = Math.max(peak, ++active);
        await Bun.sleep(2);
        active--;
        if (Number(segments[0]?.id) >= 50) now.mockReturnValue(start + 126_000);
        return { results: segments.map(({ id }) => ({ id, translated: "Salut" })) };
      },
      async review({ prompt, abortSignal }) {
        expect(abortSignal).toBeInstanceOf(AbortSignal);
        reviews++;
        return {
          reviews: BatchRequestSchema.shape.segments
            .parse(JSON.parse(prompt).segments)
            .map(({ id }) => ({ id, category: "none", rating: "natural", issue: "", translated: null })),
        };
      },
    });
    expect(peak).toBe(2);
    expect(reviews).toBe(2);
    expect(result.results.map((row) => row.id)).toEqual(req.segments.map((row) => row.id));
    expect(result.results.filter((row) => row.reviewed)).toHaveLength(50);
    expect(result.reviewError).toContain("deadline");
  } finally {
    now.mockRestore();
  }
});

test("editor rejection diagnoses are retried and reviewed, retaining native copy on failed correction", async () => {
  for (const correction of ["Salut %@", "Salut"]) {
    const req = BatchRequestSchema.parse({
      ...batch,
      segments: [{ id: "x", kind: "cta", source: "Hello %@" }],
    });
    let reviews = 0;
    const result = await translateSegmentBatch(req, {
      async draft({ prompt }) {
        if (reviews)
          expect(JSON.parse(prompt).segments[0]).toMatchObject({
            previous: "Bonjour %@",
            errors: ["wrong tone"],
          });
        return { results: [{ id: "x", translated: reviews ? correction : "Bonjour %@" }] };
      },
      async review({ instructions }) {
        expect(instructions).toContain("leading consumer brand");
        return {
          reviews: [
            {
              id: "x",
              category: "none",
              rating: reviews++ ? "excellent" : "stiff",
              issue: "wrong tone",
              translated: null,
            },
          ],
        };
      },
    });
    expect(reviews).toBe(2);
    expect(result.results[0]).toMatchObject({
      translated: correction.includes("%@") ? correction : "Bonjour %@",
      reviewed: correction.includes("%@"),
      retried: true,
    });
  }
});

test("truncated reviews retry once then halve, isolating a malformed half", async () => {
  const req = BatchRequestSchema.parse({
    ...batch,
    segments: Array.from({ length: 6 }, (_, i) => ({ id: String(i), kind: "label", source: "Hello" })),
  });
  const sizes: number[] = [];
  const result = await translateSegmentBatch(req, {
    async draft() {
      return { results: req.segments.map(({ id }) => ({ id, translated: "Bonjour" })) };
    },
    async review({ prompt }) {
      const rows = BatchRequestSchema.shape.segments.parse(JSON.parse(prompt).segments);
      sizes.push(rows.length);
      if (rows.length > 4) throw new SyntaxError("Unexpected end of JSON input");
      if (rows[0]?.id === "3") return {};
      return {
        reviews: rows.map(({ id }) => ({
          id,
          issue: "",
          category: "none",
          rating: "natural",
          translated: null,
        })),
      };
    },
  });
  expect(sizes).toEqual([6, 6, 3, 3, 3]);
  expect(result.results.map((row) => row.reviewed)).toEqual([true, true, true, false, false, false]);
  expect(result.reviewError).toBeTruthy();
});

test("hosted jobs enforce the exact locale's phrase policy and otherwise use the shared profile", async () => {
  configureComp();
  const workflow = await import(Bun.resolveSync("workflow/api", `${import.meta.dir}/../api`));
  const queue: Array<() => ReturnType<typeof runTranslationWorkflow>> = [];
  const start = spyOn(workflow, "start").mockImplementation(
    async (run: typeof runTranslationWorkflow, [input]: [TranslationJobInput]) => {
      queue.push(() => run(input));
      return { runId: "profile-run" };
    }
  );
  try {
    const response = await jobs(
      post(
        {
          locales: ["fr", "de"],
          segments: batch.segments,
          localeProfile: { forbiddenPhrases: ["day"] },
          localeProfiles: { fr: { forbiddenPhrases: ["good"] } },
        },
        comp
      )
    );
    expect(response.status).toBe(202);
    const manifest = await queue[0]!();
    for (const [locale, phrase] of Object.entries({ fr: "good", de: "day" }))
      expect(await getArtifactStore().getJson(`jobs/${manifest.jobId}/${locale}.json`)).toMatchObject({
        results: [{ retried: true, warnings: [`Forbidden phrase: ${phrase}`] }],
      });
  } finally {
    start.mockRestore();
  }
});

test("hosted references are read-only and bounded; term leaks cannot be billed", async () => {
  const ref = { id: "sibling", source: "Morning", translated: "Matin" };
  const req = BatchRequestSchema.parse({ ...batch, references: [ref], forbiddenTerms: ["Acme"] });
  for (const references of [Array(13).fill(ref), [{ ...ref, extra: 1 }]])
    expect(BatchRequestSchema.safeParse({ ...batch, references }).success).toBe(false);
  const result = await translateSegmentBatch(req, {
    async draft({ prompt }) {
      expect(JSON.parse(prompt).brief.references).toEqual([ref]);
      return { results: [{ id: "title", translated: "ACME" }, ref] };
    },
    async review({ prompt }) {
      expect(JSON.parse(prompt).brief.references).toEqual([ref]);
      return { reviews: [{ id: "title", category: "none", rating: "natural", issue: "", translated: null }] };
    },
  });
  expect(result.amountMicros).toBe("0");
  expect(result.results).toMatchObject([
    { id: "title", status: "needs_review", retried: true, warnings: ["Forbidden term: Acme"] },
  ]);
});

test("a transient editor error recovers on retry and a brief error overrides a natural rating", async () => {
  const req = BatchRequestSchema.parse(batch);
  let calls = 0;
  const result = await translateSegmentBatch(req, {
    async draft() {
      return { results: [{ id: "title", translated: "Jour" }] };
    },
    async review() {
      if (!calls++) throw new Error("timeout");
      return {
        reviews: [
          {
            id: "title",
            issue: "wrong lemma",
            category: "brief_error",
            rating: "natural",
            translated: "Bonjour",
          },
        ],
      };
    },
  });
  expect(calls).toBe(2);
  expect(result).toMatchObject({
    reviewed: true,
    results: [{ translated: "Bonjour", revised: true, briefError: true }],
  });
});

test("malformed and timed out drafts split to single segments; slow reviews recover by halving", async () => {
  const segments = Array.from({ length: 4 }, (_, i) => ({ id: String(i), source: "Hello", kind: "label" }));
  const req = BatchRequestSchema.parse({ ...batch, segments });
  const drafts: number[] = [],
    reviews: number[] = [];
  const timeout = spyOn(AbortSignal, "timeout");
  try {
    const result = await transcreate(
      req,
      {
        async draft({ prompt, abortSignal }) {
          expect(abortSignal).toBeInstanceOf(AbortSignal);
          const items = BatchRequestSchema.shape.segments.parse(JSON.parse(prompt).segments);
          drafts.push(items.length);
          if (items.length === 4) return { bad: true };
          if (items.length > 1) throw new DOMException("server timeout", "TimeoutError");
          return { results: items.map(({ id }) => ({ id, translated: `Salut ${id}` })) };
        },
        async review({ prompt, abortSignal }) {
          expect(abortSignal).toBeInstanceOf(AbortSignal);
          const items = BatchRequestSchema.shape.segments.parse(JSON.parse(prompt).segments);
          reviews.push(items.length);
          if (items.length > 2) throw new Error("timed out");
          return {
            reviews: items.map(({ id }) => ({
              id,
              issue: "",
              category: "none",
              rating: "natural",
              translated: null,
            })),
          };
        },
      },
      true,
      () => ({ ok: true, styleErrors: [] })
    );
    expect(result.reviewed).toBe(true);
    expect(result.results.map((row) => row.translated)).toEqual(["Salut 0", "Salut 1", "Salut 2", "Salut 3"]);
    expect(drafts).toEqual([4, 4, 2, 2, 1, 1, 2, 2, 1, 1]);
    expect(reviews).toEqual([4, 4, 2, 2]);
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual(Array(14).fill(180000));
  } finally {
    timeout.mockRestore();
  }
});

test("draft retries a transient status once without multiplying permanent failures", async () => {
  for (const status of [429, 503, 401]) {
    let calls = 0;
    const task = transcreate(
      BatchRequestSchema.parse(batch),
      {
        async draft() {
          if (!calls++) throw Object.assign(new Error("upstream"), { status });
          return { results: [{ id: "title", translated: "Bonjour" }] };
        },
        async review() {
          throw new Error("disabled");
        },
      },
      false,
      () => ({ ok: true, styleErrors: [] })
    );
    if (status === 401) await expect(task).rejects.toThrow("upstream");
    else expect((await task).results[0]?.translated).toBe("Bonjour");
    expect(calls).toBe(status === 401 ? 1 : 2);
  }
});

test("jobs cap locale profiles at 100 entries", () => {
  const profiles = Array.from({ length: 101 }, (_, i) => [`en-${i + 100}`, {}]);
  const valid = (n: number) =>
    JobRequestSchema.safeParse({
      locales: ["fr"],
      segments: batch.segments,
      localeProfiles: Object.fromEntries(profiles.slice(0, n)),
    }).success;
  expect(valid(100)).toBe(true);
  expect(valid(101)).toBe(false);
});

test("a failed job locale does not discard or overbill completed catalogs", async () => {
  const workflow = await import(Bun.resolveSync("workflow/api", `${import.meta.dir}/../api`));
  const queue: Array<() => ReturnType<typeof runTranslationWorkflow>> = [];
  const start = spyOn(workflow, "start").mockImplementation(
    async (run: typeof runTranslationWorkflow, [input]: [TranslationJobInput]) => {
      queue.push(() => run(input));
      return { runId: "partial" };
    }
  );
  const original = MemoryBlobStore.prototype.putJson;
  const put = spyOn(MemoryBlobStore.prototype, "putJson").mockImplementation(async function (
    this: MemoryBlobStore,
    path,
    data
  ) {
    if (path.endsWith("/de.json")) throw new Error("write failed");
    return original.call(this, path, data);
  });
  try {
    const body = { locales: ["de", "fr"], segments: batch.segments };
    const unpaid = await jobs(post(body));
    const intent = intentSchema.parse(await unpaid.json());
    const response = await jobs(post(body, { "payment-signature": signMockX402(intent.intentId) }));
    expect(response.status).toBe(202);
    const { jobId, jobToken } = z
      .object({ jobId: z.string(), jobToken: z.string() })
      .parse(await response.json());
    await queue[0]!();
    const request = post({}, { "X-Job-Token": jobToken });
    expect(await (await getJob(request, { params: Promise.resolve({ id: jobId }) })).json()).toMatchObject({
      failedLocales: ["de"],
      catalogs: [{ locale: "fr" }],
      billing: { amountMicros: "200" },
    });
    const { readJob } = await import("../api/lib/job-access");
    expect((await readJob(request, jobId, "fr")).status).toBe(200);
    expect((await readJob(request, jobId, "de")).status).toBe(404);
    expect(await getArtifactStore().getJson(`receipts/mock-x402/${intent.intentId}.json`)).toMatchObject({
      state: "captured",
      amountMicros: "200",
    });
  } finally {
    put.mockRestore();
    start.mockRestore();
  }
});

test("an irreparable split leaf leaves sibling translations intact and billable", async () => {
  const req = BatchRequestSchema.parse({
    ...batch,
    review: false,
    segments: [...batch.segments, { id: "other", source: "Hi", kind: "label" }],
  });
  const result = await translateSegmentBatch(req, {
    async draft({ prompt }) {
      const { segments } = JSON.parse(prompt);
      if (segments[0].id === "title") throw new SyntaxError("truncated JSON");
      return { results: [{ id: "other", translated: "Salut" }] };
    },
    async review() {
      throw new Error("disabled");
    },
  });
  expect(result.results).toMatchObject([{ status: "needs_review" }, { status: "ok", translated: "Salut" }]);
  expect(result.amountMicros).toBe("100");
});
