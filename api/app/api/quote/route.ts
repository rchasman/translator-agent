import { z } from "zod";
import { BatchRequestSchema, JobRequestSchema, quoteSegments } from "../../../lib/batch-translate";
import { railNames } from "../../../lib/rails";

export async function POST(request: Request) {
  const parsed = z.union([JobRequestSchema, BatchRequestSchema]).safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid_request" }, { status: 400 });
  const data = parsed.data;
  const quote = quoteSegments(data.segments, "locales" in data ? data.locales.length : 1);
  return Response.json({ ...quote, amountMicros: quote.amountMicros.toString(), rails: railNames() });
}
