import { z } from "zod";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { getArtifactStore, MemoryBlobStore, resetMemoryStore } from "../api/lib/storage";
import { GET as discover } from "../api/app/api/discover/route";
import { POST as quote } from "../api/app/api/quote/route";
import { POST as translate } from "../api/app/api/translate-batch/route";
import { POST as fund } from "../api/app/api/credits/fund/route";
import { POST as webhook } from "../api/app/api/webhooks/[rail]/route";
import { POST as jobs } from "../api/app/api/jobs/route";
import { createHash } from "node:crypto";
import { validateSegment } from "../api/lib/batch-translate";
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
    { voice: "x".repeat(501) }, { doNotTranslate: Array(51).fill("a") }, { doNotTranslate: ["x".repeat(101)] },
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
