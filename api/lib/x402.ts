import type { RouteConfig } from "@x402/core/http";
import { x402ResourceServer, HTTPFacilitatorClient } from "@x402/core/server";
import { UptoEvmScheme } from "@x402/evm/upto/server";

function parseNetwork(raw: string): `${string}:${string}` {
  if (!/^[^:]+:[^:]+$/.test(raw)) {
    throw new Error("X402_NETWORK must use namespace:reference format");
  }
  const [namespace, reference] = raw.split(":");
  return `${namespace}:${reference}`;
}

const address = process.env.X402_PAY_TO?.trim() ?? "";
const PAY_TO = /^0x[a-fA-F0-9]{40}$/.test(address) ? address : "";
const NETWORK = parseNetwork(process.env.X402_NETWORK?.trim() || "eip155:8453");
const FACILITATOR_URL = process.env.X402_FACILITATOR_URL?.trim() || "https://x402.org/facilitator";
const MAX_PRICE = process.env.X402_MAX_PRICE?.trim() || "$0.10";
export const maxPriceUSD = Number(MAX_PRICE.replace(/^\$/, ""));
if (!/^\$?\d+(?:\.\d{1,6})?$/.test(MAX_PRICE) || !Number.isFinite(maxPriceUSD) || maxPriceUSD < 0.001) {
  throw new Error("X402_MAX_PRICE must be at least $0.001 with at most six decimal places");
}

const facilitatorClient = new HTTPFacilitatorClient({ url: FACILITATOR_URL });

export const resourceServer = new x402ResourceServer(facilitatorClient)
  .register(NETWORK, new UptoEvmScheme());

export const routeConfig = {
  accepts: [
    {
      scheme: "upto",
      price: MAX_PRICE,
      network: NETWORK,
      payTo: PAY_TO,
    },
  ],
  description: "Culture-aware transcreation. No keys, no signup — pay per translation with USDC.",
  mimeType: "application/json",
} satisfies RouteConfig;

export { PAY_TO, NETWORK, MAX_PRICE };
