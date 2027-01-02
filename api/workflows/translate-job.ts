import { translateSegmentBatch, type JobRequest } from "../lib/batch-translate";
import type { JobAccess } from "../lib/job-access";
import { finishPayment, type Reservation } from "../lib/rails";
import { getArtifactStore } from "../lib/storage";

export type TranslationJobInput = JobRequest & { jobId: string; access: JobAccess; payment: Reservation };
type Options = Omit<JobRequest, "locales" | "segments">;

async function translateLocaleStep(
  jobId: string,
  locale: string,
  segments: JobRequest["segments"],
  options: Options,
  comp: boolean
) {
  "use step";
  const catalog = await translateSegmentBatch({
    ...options,
    locale,
    segments,
    localeProfile: options.localeProfiles?.[locale] ?? options.localeProfile,
  });
  if (comp) catalog.amountMicros = "0";
  const path = `jobs/${jobId}/${locale}.json`;
  await getArtifactStore().putJson(path, catalog);
  return { path, locale, qa: catalog.qa, amountMicros: catalog.amountMicros };
}

type Summary = {
  access: JobAccess;
  payment: Reservation;
  catalogs: Awaited<ReturnType<typeof translateLocaleStep>>[];
  failedLocales: string[];
};
async function finalizeJobStep(jobId: string, { access, payment, catalogs, failedLocales }: Summary) {
  "use step";
  const amount = catalogs.reduce((sum, catalog) => sum + BigInt(catalog.amountMicros), 0n);
  const billing = await finishPayment(payment, catalogs.length ? amount : null);
  const manifest = {
    jobId,
    status: catalogs.length ? "completed" : "failed",
    catalogs,
    failedLocales,
    billing,
  };
  await getArtifactStore().putJson(`jobs/${jobId}/manifest.json`, { ...manifest, ...access });
  return manifest;
}

export async function runTranslationWorkflow(input: TranslationJobInput) {
  "use workflow";
  const { jobId, payment, access, locales, segments, ...options } = input;
  const results = await Promise.allSettled(
    locales.map((locale) => translateLocaleStep(jobId, locale, segments, options, payment.rail === "comp"))
  );
  const catalogs = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
  const failedLocales = locales.filter((_, index) => results[index]?.status === "rejected");
  return finalizeJobStep(jobId, { access, payment, catalogs, failedLocales });
}
