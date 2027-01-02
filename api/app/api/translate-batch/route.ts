import { BatchRequestSchema, isTranslationProviderReady, quoteSegments, translateSegmentBatch } from "../../../lib/batch-translate";
import { apiKeys, billingSummary, finishPayment, hashRequest, negotiatePayment } from "../../../lib/rails";
import { getArtifactStore } from "../../../lib/storage";

export const maxDuration = 300;

export async function POST(request: Request) {
  const parsed = BatchRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid_request" }, { status: 400 });
  if (!isTranslationProviderReady()) {
    const auth = apiKeys.authenticate(request);
    if (auth instanceof Response) return auth;
    return Response.json({ error: "translation_provider_unconfigured" }, { status: 503 });
  }
  const { data } = parsed;
  const payment = await negotiatePayment(request, {
    requestHash: hashRequest(data), amountMicros: quoteSegments(data.segments).amountMicros, purpose: "batch",
  });
  if (payment instanceof Response) return payment;
  try {
    const { amountMicros, ...result } = await translateSegmentBatch(data);
    // Persist the result before capture so a paid replay always has an output.
    const output = { ...result, billing: billingSummary(payment, amountMicros) };
    await getArtifactStore().putJson(`outputs/${payment.id}.json`, output);
    await finishPayment(payment, BigInt(amountMicros));
    return Response.json(output);
  } catch (error) {
    await finishPayment(payment, null);
    throw error;
  }
}
