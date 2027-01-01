import { NextRequest, NextResponse } from "next/server";
import { setSettlementOverrides, withX402 } from "@x402/next";
import { translateContent, RequestSchema } from "../../../lib/translate";
import { maxPriceUSD, PAY_TO, resourceServer, routeConfig } from "../../../lib/x402";

const handler = async (request: NextRequest): Promise<NextResponse> => {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  const parsed = RequestSchema.safeParse(body);

  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const { content, locale, type } = parsed.data;
  const result = await translateContent(content, locale, type, maxPriceUSD);

  const response = NextResponse.json(result);
  setSettlementOverrides(response, { amount: result.usage.cost });
  return response;
};

export const POST = PAY_TO
  ? withX402(handler, routeConfig, resourceServer)
  : async () => NextResponse.json({ error: "Payments are not configured" }, { status: 503 });
