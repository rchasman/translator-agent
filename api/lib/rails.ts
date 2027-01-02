import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { getArtifactStore, resetMemoryStore, updateBlob } from "./storage";

export type Micros = bigint;
export const PRICE_PER_1K_WORDS_MICROS = 100_000n;
export const usd = (amount: Micros) => `${amount / 1_000_000n}.${String(amount % 1_000_000n).padStart(6, "0")}`;
export const hashRequest = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const isMockRailsEnabled = () => process.env.TRANSLATOR_ENABLE_MOCK_RAILS === "1" && process.env.VERCEL_ENV !== "production";
const configuredKeys = (value: string | undefined) => (value ?? "").split(",")
  .map(key => key.trim()).filter(key => key && !key.startsWith("ta_mock_"));
const paidKeys = () => configuredKeys(process.env.TRANSLATOR_API_KEYS);
const compKeys = () => configuredKeys(process.env.TRANSLATOR_FREE_API_KEYS);
const digest = (key: string) => createHash("sha256").update(key).digest();
function matchesKey(candidate: Buffer, keys: string[]) {
  let matched = false;
  // Always compare every entry, including entries after a match.
  for (const key of keys) matched = timingSafeEqual(candidate, digest(key)) || matched;
  return matched;
}
const error = (status: number, error: string) => Response.json({ error }, { status });

export interface Authenticator {
  authenticate(request: Request): { account: string; comp: boolean } | null | Response;
}
export const apiKeys: Authenticator = {
  authenticate(request) {
    const auth = request.headers.get("authorization");
    if (auth === null || /^L402\s/i.test(auth)) return null;
    const key = /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
    if (!key) return error(401, "unauthorized");
    const candidate = digest(key);
    const comp = matchesKey(candidate, compKeys());
    const paid = matchesKey(candidate, paidKeys());
    if (comp || paid || (isMockRailsEnabled() && /^ta_mock_.+/.test(key))) {
      return { account: hashRequest(key), comp };
    }
    return error(401, "unauthorized");
  },
};

type Intent = { intentId: string; account: string | null; requestHash: string; amountMicros: string; purpose: string; rail?: string };
const eventSchema = z.object({ intentId: z.uuid(), type: z.enum(["settled", "reversed"]) });
type FundingEvent = z.infer<typeof eventSchema>;
export interface FundingAdapter {
  kind: "async";
  name: string;
  createCheckout(intent: Intent): Promise<{ checkoutUrl: string }>;
  parseWebhook(rawBytes: Uint8Array, headers: Headers): Promise<FundingEvent | null>;
  lookup(externalId: string): Promise<unknown>;
}
export interface ChallengeRail {
  kind: "challenge";
  name: string;
  challenge(intent: Intent, headers: Headers): void;
  extract(headers: Headers): string | null;
  verify(credential: string): string | null;
}
const mac = (data: Uint8Array | string, secret: string) => createHmac("sha256", secret).update(data).digest("hex");
function matches(actual: string, expected: string) {
  const bytes = Buffer.from(actual);
  const signature = Buffer.from(expected);
  return bytes.length === signature.length && timingSafeEqual(bytes, signature);
}
export function signMockProviderWebhook(raw: Uint8Array | string) {
  return mac(raw, process.env.TRANSLATOR_MOCK_WEBHOOK_SECRET || "mock-provider");
}
const mockProvider: FundingAdapter = {
  kind: "async", name: "mock-provider",
  async createCheckout({ intentId }) { return { checkoutUrl: `https://checkout.example.test/${intentId}` }; },
  async parseWebhook(raw, headers) {
    if (!isMockRailsEnabled() || !matches(headers.get("x-mock-signature") ?? "", signMockProviderWebhook(raw))) return null;
    try {
      return eventSchema.parse(JSON.parse(new TextDecoder().decode(raw)));
    } catch { return null; }
  },
  lookup: id => getArtifactStore().getJson(`receipts/mock-provider/${id}.json`),
};

const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64");
export function signMockX402(intentId: string, payer?: string) {
  const signature = mac(payer ? JSON.stringify([intentId, payer]) : intentId, "mock-x402");
  return encode({ intentId, signature, payer });
}
export function signMockL402(intentId: string) {
  return `L402 ${intentId}:${mac(intentId, "mock-l402")}`;
}
const x402: ChallengeRail = {
  kind: "challenge", name: "mock-x402",
  challenge({ intentId, amountMicros }, headers) {
    const offer = { scheme: "exact", network: "eip155:8453", amount: amountMicros };
    headers.append("PAYMENT-REQUIRED", encode({ x402Version: 2, intentId, ...offer, accepts: [offer] }));
  },
  extract: headers => headers.get("payment-signature"),
  verify(credential) {
    if (!isMockRailsEnabled()) return null;
    try {
      const { intentId, payer } = z.object({ intentId: z.uuid(), payer: z.string().optional() }).parse(JSON.parse(Buffer.from(credential, "base64").toString()));
      return matches(credential, signMockX402(intentId, payer)) ? intentId : null;
    } catch { return null; }
  },
};
const l402: ChallengeRail = {
  kind: "challenge", name: "mock-l402",
  challenge({ intentId, amountMicros }, headers) {
    headers.append("WWW-Authenticate", `L402 macaroon="${intentId}", invoice="lnmock${amountMicros}-${intentId}"`);
  },
  extract(headers) {
    const auth = headers.get("authorization");
    return auth && /^L402\s/i.test(auth) ? auth : null;
  },
  verify(credential) {
    if (!isMockRailsEnabled()) return null;
    const id = /^L402 ([\da-f-]+):/i.exec(credential)?.[1];
    return id && matches(credential, signMockL402(id)) ? id : null;
  },
};

type Rail = FundingAdapter | ChallengeRail;
const custom = new Map<string, Rail>();
export function registerRail(rail: Rail) {
  if (!/^[a-z][a-z0-9-]*$/.test(rail.name) || rail.name.startsWith("mock-") || rail.name === "comp") throw new Error("Invalid rail name");
  custom.set(rail.name, rail);
}
function rails(): Rail[] {
  return [...(isMockRailsEnabled() ? [mockProvider, x402, l402] : []), ...custom.values()];
}
export const railNames = () => rails().map(rail => rail.name);
export const findRail = (name: string) => rails().find(rail => rail.name === name);

export type Reservation = { id: string; account: string; rail: string; amountMicros: string; operationId?: string };
type Entry = Reservation & { requestHash?: string; state: "reserved" | "captured" | "settled" | "reversed" | "released" };
type Ledger = { balance: string; entries: Record<string, Entry> };

declare global {
  var translatorLocks: Map<string, Promise<void>> | undefined;
}
const locks = globalThis.translatorLocks ??= new Map<string, Promise<void>>();
export function resetBillingState() {
  for (const prefix of ["intents/", "accounts/", "receipts/", "outputs/"]) resetMemoryStore(prefix);
  locks.clear();
  custom.clear();
}

async function mutate<R>(account: string, change: (ledger: Ledger) => R) {
  const store = getArtifactStore();
  const path = `accounts/${account}.json`;
  function apply(previous: Ledger | null) {
    const value = previous ?? { balance: "0", entries: {} };
    return { value, result: change(value) };
  }
  if (store.backend === "vercel-blob") return updateBlob<Ledger, R>(path, apply);
  const previous = locks.get(path);
  let unlock = () => {};
  const pending = new Promise<void>(resolve => { unlock = resolve; });
  locks.set(path, pending);
  await previous;
  try {
    const { value, result } = apply(await store.getJson<Ledger>(path));
    await store.putJson(path, value);
    return result;
  } finally {
    unlock();
    if (locks.get(path) === pending) locks.delete(path);
  }
}

async function fundIntent(intent: Intent, rail: string, state: FundingEvent["type"]) {
  const { intentId: id, account, amountMicros } = intent;
  if (!account) return false;
  const { entry, processed } = await mutate(account, ledger => {
    const prior = ledger.entries[id];
    if (prior && (prior.state === state || prior.state === "reversed" || prior.rail !== rail)) {
      return { entry: prior, processed: false };
    }
    const amount = BigInt(amountMicros);
    const delta = state === "settled" ? amount : prior ? -amount : 0n;
    ledger.balance = String(BigInt(ledger.balance) + delta);
    const entry = { id, account, rail, amountMicros, state };
    ledger.entries[id] = entry;
    return { entry, processed: true };
  });
  await getArtifactStore().putJson(`receipts/${entry.rail}/${id}.json`, entry);
  return processed;
}

export async function processWebhook(adapter: FundingAdapter, event: FundingEvent) {
  const intent = await getArtifactStore().getJson<Intent>(`intents/${event.intentId}.json`);
  if (!intent || intent.rail !== adapter.name || intent.purpose !== "fund") return false;
  return fundIntent(intent, adapter.name, event.type);
}

export function billingSummary(payment: Reservation, actual = payment.amountMicros) {
  const { id, rail } = payment;
  const amountMicros = rail === "comp" ? "0" : actual;
  return { receiptId: id, rail, amountMicros, priceUsd: usd(BigInt(amountMicros)) };
}

export async function finishPayment(payment: Reservation, actual: Micros | null) {
  const { account, id, rail } = payment;
  const entry = await mutate(account, ledger => {
    const prior = ledger.entries[id];
    if (!prior || (payment.operationId && payment.operationId !== prior.operationId)) throw new Error("Unknown reservation");
    if (prior.state !== "reserved") return prior;
    const amount = prior.rail === "comp" ? 0n : actual ?? 0n;
    if (amount < 0n || amount > BigInt(prior.amountMicros)) throw new Error("Invalid capture");
    if (rail === "credits") ledger.balance = String(BigInt(ledger.balance) + BigInt(prior.amountMicros) - amount);
    prior.state = actual === null ? "released" : "captured";
    prior.amountMicros = String(amount);
    return prior;
  });
  await getArtifactStore().putJson(`receipts/${rail}/${id}.json`, entry);
  return billingSummary(entry);
}

type PaymentRequest = { requestHash: string; amountMicros: Micros; purpose: "batch" | "job" | "fund"; rail?: string };
export async function negotiatePayment(request: Request, options: PaymentRequest): Promise<Reservation | Response> {
  const auth = apiKeys.authenticate(request);
  if (auth instanceof Response) return auth;
  const account = auth?.account ?? null;
  const comp = auth?.comp ?? false;
  const { requestHash, amountMicros, purpose, rail } = options;
  if (comp && purpose === "fund") return error(400, "comp_key_funding_not_needed");
  if (rail && !findRail(rail)) return error(503, "payment_rail_unconfigured");
  if (!rails().length && !paidKeys().length && !compKeys().length) return error(503, "payments_unconfigured");
  const store = getArtifactStore();
  const challenges = rails().filter(item => item.kind === "challenge");
  const credentials = challenges.flatMap(item => {
    const credential = item.extract(request.headers);
    return credential === null ? [] : [{ item, credential }];
  });
  if (credentials.length > 1 || (comp && credentials.length)) return error(400, "multiple_credentials");
  const provided = credentials[0];
  if (provided) {
    const { item, credential } = provided;
    const id = item.verify(credential);
    const intent = id && await store.getJson<Intent>(`intents/${id}.json`);
    if (!intent || intent.requestHash !== requestHash || intent.purpose !== purpose ||
        intent.amountMicros !== String(amountMicros) || (intent.rail && intent.rail !== item.name) ||
        (account && account !== intent.account)) return error(402, "invalid_payment");
    if (purpose === "fund") {
      const processed = await fundIntent(intent, item.name, "settled");
      return Response.json({ processed, receiptId: id, amountMicros: intent.amountMicros });
    }
    const payment = { id, account: intent.account ?? id, rail: item.name, amountMicros: intent.amountMicros };
    const existing = await mutate(payment.account, ledger => {
      const prior = ledger.entries[id];
      if (prior && prior.state !== "released") return prior;
      ledger.entries[id] = { ...payment, state: "reserved" };
      return null;
    });
    if (existing) {
      if (existing.rail !== item.name) return error(402, "invalid_payment");
      const output = (purpose === "job" || existing.state === "captured") && await store.getJson(`outputs/${id}.json`);
      return output ? Response.json(output, { status: purpose === "job" ? 202 : 200 }) : error(409, "payment_in_progress");
    }
    return payment;
  }

  const intentId = randomUUID();
  if (purpose === "fund" && !account) return error(401, "unauthorized");
  if (purpose !== "fund" && account) {
    const key = request.headers.get("Idempotency-Key");
    if (key !== null && (!key.trim() || key.length > 256)) return error(400, "invalid_idempotency_key");
    const scope = purpose === "job" ? `job:${account}` : account;
    const id = key ? sha256(`${scope}:${key}`) : intentId;
    // The same CAS operation may be retried after an ambiguous write. Distinguish
    // that case from another HTTP request racing to use this idempotency key.
    const operationId = randomUUID();
    const payment = { id, account, operationId, rail: comp ? "comp" : "credits", amountMicros: comp ? "0" : String(amountMicros) };
    const outcome = await mutate(account, ledger => {
      const prior = ledger.entries[id];
      if (prior && prior.requestHash !== requestHash) return "conflict";
      if (prior?.state === "captured") return prior;
      if (prior?.state === "reserved") return prior.operationId === operationId ? "reserved" : prior;
      if (!comp) {
        if (BigInt(ledger.balance) < amountMicros) return "insufficient";
        ledger.balance = String(BigInt(ledger.balance) - amountMicros);
      }
      ledger.entries[id] = { ...payment, requestHash, state: "reserved" };
      return "reserved";
    });
    if (outcome === "reserved") return payment;
    if (outcome === "conflict") return error(409, "idempotency_key_conflict");
    if (typeof outcome === "object") {
      // A retry after release must not replay the previous job token while a new job starts.
      const outputId = purpose === "job" ? outcome.operationId : id;
      const output = (purpose === "job" || outcome.state === "captured") && await store.getJson(`outputs/${outputId}.json`);
      if (output) return Response.json(output, {
        status: purpose === "job" ? 202 : 200, headers: { "Cache-Control": "private, no-store" },
      });
      return outcome.state === "reserved" ? error(409, "payment_in_progress") : error(503, "output_unavailable");
    }
  }
  const intent = { intentId, account, requestHash, purpose, rail, amountMicros: String(amountMicros) };
  await store.putJson(`intents/${intentId}.json`, intent);
  const adapter = rail && findRail(rail);
  if (adapter && adapter.kind === "async") {
    return Response.json({ intentId, ...await adapter.createCheckout(intent) }, { status: 201 });
  }
  const headers = new Headers();
  for (const item of challenges) if (!rail || item.name === rail) item.challenge(intent, headers);
  return Response.json({
    error: "payment_required", intentId, amountMicros: String(amountMicros), priceUsd: usd(amountMicros),
    rails: rail ? [rail] : railNames(), fundUrl: "/api/credits/fund",
  }, { status: 402, headers });
}
