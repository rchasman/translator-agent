import { randomBytes } from "node:crypto";
import { start } from "workflow/api";
import { JobRequestSchema, isTranslationProviderReady, quoteSegments } from "../../../lib/batch-translate";
import { apiKeys, billingSummary, finishPayment, hashRequest, negotiatePayment, sha256 } from "../../../lib/rails";
import { getArtifactStore } from "../../../lib/storage";
import { runTranslationWorkflow } from "../../../workflows/translate-job";

export async function POST(request: Request) {
  const parsed = JobRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "invalid_request" }, { status: 400 });
  if (!isTranslationProviderReady()) {
    const auth = apiKeys.authenticate(request);
    if (auth instanceof Response) return auth;
    return Response.json({ error: "translation_provider_unconfigured" }, { status: 503 });
  }
  const { data } = parsed;
  const payment = await negotiatePayment(request, {
    purpose: "job", requestHash: hashRequest(data),
    amountMicros: quoteSegments(data.segments, data.locales.length).amountMicros,
  });
  if (payment instanceof Response) return payment;
  const jobId = crypto.randomUUID();
  const jobToken = randomBytes(32).toString("base64url");
  const access = {
    locales: data.locales, accessTokenHash: sha256(jobToken),
    ownerAccountId: payment.account === payment.id ? null : payment.account,
  };
  const jobInput = { ...data, jobId, payment, access };
  const store = getArtifactStore();
  const manifest = `jobs/${jobId}/manifest.json`;
  let runId: string;
  try {
    await store.putJson(manifest, { jobId, status: "queued", ...access });
    const run = await start(runTranslationWorkflow, [jobInput]);
    runId = run.runId;
  } catch {
    await finishPayment(payment, null);
    const failure = { jobId, status: "failed", error: "workflow_unavailable" };
    await store.putJson(manifest, { ...failure, ...access });
    return Response.json(failure, { status: 503 });
  }
  const queued = {
    jobId, runId, jobToken, status: "queued",
    ...(payment.rail === "comp" ? { billing: billingSummary(payment) } : {}),
  };
  await store.putJson(`outputs/${payment.operationId ?? payment.id}.json`, queued);
  return Response.json(queued, { status: 202, headers: { "Cache-Control": "private, no-store" } });
}
