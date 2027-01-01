export type Micros = bigint;
export const PRICE_PER_1K_WORDS_MICROS = 100_000n;
export function formatUsd(amount: Micros): string {
  if (amount < 0n) return `-${formatUsd(-amount)}`;
  return `${amount / 1_000_000n}.${String(amount % 1_000_000n).padStart(6, "0")}`;
}
export interface FundingIntent {
  intentId: string;
  account: string;
  amountMicros: Micros;
}
export interface Settlement extends FundingIntent {
  rail: string;
  type: "settled";
}
export type RailEvent = Settlement | (FundingIntent & { rail: string; type: "reversed" });
export type SettleResult = { ok: true; settlement: Settlement } | { ok: false; error: string };
export type PaymentCredential = Headers;
export interface FundingAdapter {
  id: string;
  createCheckout(intent: FundingIntent): { checkoutUrl: string };
  parseWebhook(raw: Uint8Array, headers: Headers): RailEvent;
  lookup(intentId: string): RailEvent | undefined;
}
export interface ChallengeRail {
  id: string;
  challenge(intent: FundingIntent): Headers;
  verify(intent: FundingIntent, credential: PaymentCredential): boolean;
  settle(intent: FundingIntent, credential: PaymentCredential): SettleResult;
}
export type PaymentRail = FundingAdapter | ChallengeRail;
export interface Authenticator {
  authenticate(headers: Headers): Promise<string | null>;
}
export interface BillingLedger {
  credit(event: RailEvent): void;
  balance(account: string): Micros;
  reserve(account: string, id: string, amount: Micros): void;
  capture(id: string, amount: Micros): void;
  release(id: string): void;
}
