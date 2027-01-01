import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type {
  BillingLedger,
  ChallengeRail,
  FundingAdapter,
  FundingIntent,
  Micros,
  RailEvent,
  Settlement,
} from "./rails.ts";

const sameIntent = (a: FundingIntent, b: FundingIntent) =>
  a.intentId === b.intentId && a.account === b.account && a.amountMicros === b.amountMicros;
export class InMemoryLedger implements BillingLedger {
  private balances = new Map<string, Micros>();
  private events = new Map<string, RailEvent>();
  private holds = new Map<string, { account: string; amount: Micros; captured?: Micros }>();
  balance(account: string) {
    return this.balances.get(account) ?? 0n;
  }
  credit(event: RailEvent) {
    const id = `${event.rail}:${event.intentId}`;
    const previous = this.events.get(id);
    if (event.amountMicros < 0n || (previous && !sameIntent(previous, event)))
      throw new Error("Invalid funding event");
    if (previous?.type === event.type || previous?.type === "reversed") return;
    const amount = event.type === "settled" ? event.amountMicros : previous ? -event.amountMicros : 0n;
    this.balances.set(event.account, this.balance(event.account) + amount);
    this.events.set(id, { ...event });
  }
  reserve(account: string, id: string, amount: Micros) {
    const hold = this.holds.get(id);
    if (hold) {
      if (hold.account !== account || hold.amount !== amount) throw new Error("Reservation conflict");
      return;
    }
    if (amount < 0n || amount > this.balance(account)) throw new Error("Insufficient credits");
    this.balances.set(account, this.balance(account) - amount);
    this.holds.set(id, { account, amount });
  }
  capture(id: string, amount: Micros) {
    const hold = this.holds.get(id);
    if (!hold || amount < 0n || amount > hold.amount) throw new Error("Invalid capture");
    if (hold.captured === amount) return;
    if (hold.captured !== undefined) throw new Error("Already captured");
    this.balances.set(hold.account, this.balance(hold.account) + hold.amount - amount);
    hold.captured = amount;
  }
  release(id: string) {
    if (this.holds.get(id)?.captured === undefined) this.capture(id, 0n);
  }
}
const mac = (data: string | Uint8Array, key: string) => createHmac("sha256", key).update(data).digest("hex");
function equal(a: string, b: string) {
  const left = Buffer.from(a),
    right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
export function createMockProviderRail({ secret = "mock-provider" } = {}) {
  const intents = new Map<string, FundingIntent>();
  const receipts = new Map<string, RailEvent>();
  return {
    id: "mock-provider",
    createCheckout(intent) {
      const previous = intents.get(intent.intentId);
      if (previous && !sameIntent(previous, intent)) throw new Error("Intent conflict");
      intents.set(intent.intentId, { ...intent });
      return { checkoutUrl: `https://checkout.example.test/${encodeURIComponent(intent.intentId)}` };
    },
    signWebhook(raw: Uint8Array) {
      return new Headers({ "X-Mock-Signature": mac(raw, secret) });
    },
    parseWebhook(raw, headers) {
      if (!equal(headers.get("X-Mock-Signature") ?? "", mac(raw, secret)))
        throw new Error("Invalid webhook signature");
      const { type, intentId } = z
        .object({ type: z.enum(["settled", "reversed"]), intentId: z.string() })
        .parse(JSON.parse(Buffer.from(raw).toString()));
      const intent = intents.get(intentId);
      if (!intent) throw new Error("Unknown intent");
      const previous = receipts.get(intentId);
      if (previous?.type === "reversed") return previous;
      const event: RailEvent = { ...intent, rail: this.id, type };
      receipts.set(intentId, event);
      return event;
    },
    lookup(intentId) {
      return receipts.get(intentId);
    },
  } satisfies FundingAdapter & { signWebhook(raw: Uint8Array): Headers };
}
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64");
export function signMockX402Payment(intent: Pick<FundingIntent, "intentId">, payer?: string) {
  const { intentId } = intent;
  const signature = mac(payer ? JSON.stringify([intentId, payer]) : intentId, "mock-x402");
  return new Headers({ "PAYMENT-SIGNATURE": encode({ intentId, signature, payer }) });
}
export function signMockL402Payment(challenge: Headers) {
  const id = /macaroon="([^"]+)"/.exec(challenge.get("WWW-Authenticate") ?? "")?.[1];
  if (!id) throw new Error("Missing mock macaroon");
  return new Headers({ Authorization: `L402 ${id}:${mac(id, "mock-l402")}` });
}
function challengeRail(
  id: string,
  offer: (intent: FundingIntent) => Headers,
  valid: (intent: FundingIntent, headers: Headers) => boolean
): ChallengeRail {
  const pending = new Map<string, FundingIntent>();
  const settlements = new Map<string, Settlement>();
  return {
    id,
    challenge(intent) {
      const previous = pending.get(intent.intentId);
      if (previous && !sameIntent(previous, intent)) throw new Error("Intent conflict");
      pending.set(intent.intentId, { ...intent });
      return offer(intent);
    },
    verify(intent, headers) {
      const previous = pending.get(intent.intentId);
      return !!previous && sameIntent(previous, intent) && valid(intent, headers);
    },
    settle(intent, headers) {
      if (!this.verify(intent, headers)) return { ok: false, error: "Invalid payment proof" };
      const settlement: Settlement = settlements.get(intent.intentId) ?? {
        ...intent,
        rail: id,
        type: "settled",
      };
      settlements.set(intent.intentId, settlement);
      return { ok: true, settlement };
    },
  };
}
export function createMockX402Rail() {
  return challengeRail(
    "mock-x402",
    ({ intentId, amountMicros }) =>
      new Headers({
        "PAYMENT-REQUIRED": encode({
          x402Version: 2,
          intentId,
          accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(amountMicros) }],
        }),
      }),
    (intent, headers) => {
      const proof = headers.get("PAYMENT-SIGNATURE") ?? "";
      try {
        const { payer } = z
          .object({ payer: z.string().optional() })
          .parse(JSON.parse(Buffer.from(proof, "base64").toString()));
        return equal(proof, signMockX402Payment(intent, payer).get("PAYMENT-SIGNATURE")!);
      } catch {
        return false;
      }
    }
  );
}
export function createMockL402Rail() {
  return challengeRail(
    "mock-l402",
    ({ intentId, amountMicros }) =>
      new Headers({
        "WWW-Authenticate": `L402 macaroon="${intentId}", invoice="lnmock${amountMicros}-${intentId}"`,
      }),
    ({ intentId }, headers) =>
      equal(headers.get("Authorization") ?? "", `L402 ${intentId}:${mac(intentId, "mock-l402")}`)
  );
}
export function createMockTranscreator() {
  const greetings = new Map(
    Object.entries({ ja: "こんにちは", de: "Hallo", fr: "Bonjour", es: "Hola", ar: "مرحبًا" })
  );
  return (locale: string, segments: { id: string; source: string }[], protectedTerms: string[] = []) =>
    segments.map(({ id, source }) => {
      const greeting = greetings.get(locale.split("-")[0]!);
      const candidate = greeting ? source.replace(/^Hello\b/, greeting) : source;
      const text = protectedTerms.some((term) => source.includes(term) && !candidate.includes(term))
        ? source
        : candidate;
      return { id, translated: `[${locale}] ${text}` };
    });
}
