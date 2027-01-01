import { getArtifactStore } from "../../../lib/storage";
import { railNames } from "../../../lib/rails";
import { MAX_PRICE, NETWORK, PAY_TO } from "../../../lib/x402";

export const dynamic = "force-dynamic";
export const GET = async () => {
  return Response.json({
    name: "translator-agent",
    description: "Culture-aware transcreation with prepaid credits or payment challenges.",
    version: "0.1.0",
    storage: getArtifactStore().backend,
    workflow: "vercel-workflow",
    rails: railNames(),
    endpoints: {
      "GET /api/discover": "Service capabilities",
      "POST /api/quote": "Quote a segment batch or multi-locale job",
      "POST /api/translate-batch": "Translate one locale",
      "POST /api/jobs": "Queue a multi-locale workflow",
      "GET /api/jobs/:id": "Read a job manifest with the owner API key or X-Job-Token",
      "GET /api/jobs/:id/:locale": "Download an authorized job catalog",
      "POST /api/credits/fund": "Fund an API key",
      "POST /api/webhooks/:rail": "Receive signed funding events",
      "POST /api/translate": {
        body: {
          content: "string — the text/JSON/HTML/markdown to translate",
          locale: "string — target locale (e.g. ja, fr, de, ar)",
          type: "json | markdown | html (default: json)",
        },
        payment: {
          protocol: "x402",
          scheme: "upto",
          currency: "USDC",
          maxPrice: MAX_PRICE,
          network: NETWORK,
          payTo: PAY_TO,
        },
      },
    },
  });
};
