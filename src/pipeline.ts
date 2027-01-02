import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  isTransientError,
  malformedOutput,
  type TranscreationRequest,
  modelProvider,
  PROMPT_VERSION,
  relevantGlossary,
  transcreate,
} from "./transcreate.ts";
import pLimit from "p-limit";
import { z } from "zod";
import { applyDocument } from "./adapters/index.ts";
import {
  createMockL402Rail,
  createMockProviderRail,
  createMockTranscreator,
  createMockX402Rail,
  InMemoryLedger,
  signMockL402Payment,
  signMockX402Payment,
} from "./billing/mock.ts";
import { formatUsd, PRICE_PER_1K_WORDS_MICROS } from "./billing/rails.ts";
import {
  catalogPath,
  computeRecipeHash,
  forbiddenPunctuationFor,
  glossaryFor,
  planTranslation,
  validateLocale,
  writeAtomic,
  saveCatalog,
  type PlannedSegment,
} from "./catalog.ts";
import { localeProfileFor, token, type ExtractedDocument, type ProjectConfig } from "./ir.ts";
import { generateLocaleCSS, generateLocaleStylesheet } from "./locale-styles.ts";
import { generateMiddleware } from "./middleware-gen.ts";
import { detectProvider, providerKeys, resolveModel, type ProviderConfig } from "./provider.ts";
import {
  briefPath,
  loadBrief,
  loadSources,
  resolveLocaleModels,
  resolveReviewModel,
  withBrief,
} from "./briefs.ts";
export { resolveLocaleModels } from "./briefs.ts";
import { verifyHtmlStructure, verifySegmentTranslation } from "./verify.ts";

export type TranslationMode = "byok" | "mock-provider" | "mock-x402" | "mock-l402" | "remote";
export type ProjectOptions = {
  sourceDir: string;
  locales?: string[];
  catalogDir?: string;
  checkBriefPath?: (path: string) => void;
  refresh?: boolean;
  allowHydrated?: boolean;
  mockLlm?: boolean;
};
export type TranslateProjectOptions = ProjectOptions &
  Partial<ProviderConfig> & {
    mode: TranslationMode;
    apiUrl?: string;
    review?: boolean;
    reviewModel?: string;
    concurrency?: number;
    dryRun?: boolean;
    maxSpendUsd?: number | string;
    onProgress?: (completed: number, total: number, locale: string, file: string) => void;
  };
const price = (words: number) => (BigInt(words) * PRICE_PER_1K_WORDS_MICROS) / 1000n;
const missing = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";
const contains = (parent: string, child: string) =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
async function prepare(opts: ProjectOptions, outputDir?: string, discoverLocales = false) {
  const { docs, assets, catalogDir, config: base, briefsDir } = await loadSources(opts, outputDir);
  let config = base;
  let requested = opts.locales;
  if (!requested && discoverLocales) {
    try {
      requested = (await readdir(join(catalogDir, "catalog")))
        .filter((name) => name.endsWith(".json"))
        .map((name) => basename(name, ".json"))
        .sort();
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  if (!opts.locales && !requested?.length) requested = config.defaultLocales;
  const locales = Array.from(new Set((requested ?? []).map(validateLocale)));
  if (!locales.length) throw new Error("Specify at least one locale");
  for (const locale of locales) {
    opts.checkBriefPath?.(briefPath(briefsDir, locale));
    const brief = await loadBrief(briefsDir, locale);
    if (brief) config = withBrief(config, locale, brief.profile, brief.origin);
  }
  const plan = await planTranslation(docs, locales, catalogDir, config, opts);
  const perLocale = plan.map((item) => ({
    locale: item.locale,
    hits: item.hits.length,
    misses: item.misses.length,
    totalWords: item.totalWords,
    missWords: item.missWords,
    staleHuman: item.staleHuman.length,
    costMicros: price(item.missWords),
    costUsd: formatUsd(price(item.missWords)),
  }));
  const totalWords = plan.reduce((n, item) => n + item.totalWords, 0);
  const missWords = plan.reduce((n, item) => n + item.missWords, 0);
  const quote = {
    locales: perLocale,
    totalWords,
    missWords,
    costMicros: price(missWords),
    costUsd: formatUsd(price(missWords)),
    hits: perLocale.reduce((n, item) => n + item.hits, 0),
    misses: perLocale.reduce((n, item) => n + item.misses, 0),
  };
  return { config, catalogDir, briefsDir, locales, docs, assets, plan, quote };
}
export async function quoteProject(opts: ProjectOptions) {
  return (await prepare(opts)).quote;
}

const micros = z
  .union([z.string().regex(/^\d+$/), z.number().int().nonnegative()])
  .transform((value) => BigInt(value));
const remoteSchema = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      translated: z.string(),
      status: z.string().optional(),
      retried: z.boolean().optional(),
      reviewed: z.boolean().optional(),
      revised: z.boolean().optional(),
      broken: z.boolean().optional(),
      briefError: z.boolean().optional(),
      reviewIssue: z.string().optional(),
      warnings: z.array(z.string()).optional(),
    })
  ),
  promptVersion: z.string().optional(),
  reviewError: z.string().optional(),
  reviewed: z.boolean().optional(),
  model: z.string().optional(),
  billing: z.object({ amountMicros: micros }).optional(),
});
function hostedBudget(max: string | number | undefined, quote: bigint) {
  let remainingBudgetMicros: bigint | undefined;
  let spent = 0n;
  if (max !== undefined) {
    const decimal = /^(\d+)(?:\.(\d+))?$/.exec(String(max));
    if (!decimal) throw new Error("Invalid --max-spend: specify a non-negative USD amount");
    remainingBudgetMicros =
      BigInt(decimal[1]!) * 1_000_000n + BigInt((decimal[2] ?? "").padEnd(6, "0").slice(0, 6));
    if (quote > remainingBudgetMicros)
      throw new Error(`Quote ${formatUsd(quote)} exceeds --max-spend ${max}`);
  }
  return {
    get spent() {
      return spent;
    },
    // Reserve synchronously before sending a proof so concurrent batches cannot spend the same funds.
    reserve(amount: bigint) {
      if (remainingBudgetMicros !== undefined) {
        if (amount > remainingBudgetMicros)
          throw new Error(`Hosted amount ${formatUsd(amount)} exceeds remaining --max-spend`);
        remainingBudgetMicros -= amount;
      }
    },
    settle(reserved: bigint, actual: bigint) {
      spent += actual;
      if (remainingBudgetMicros !== undefined) {
        remainingBudgetMicros += reserved - actual;
        if (remainingBudgetMicros < 0n) throw new Error("Reported hosted billing exceeds --max-spend");
      }
    },
  };
}
type Budget = ReturnType<typeof hostedBudget>;
async function remoteBatch(opts: TranslateProjectOptions, body: string, budget: Budget, estimate: bigint) {
  const url = `${(opts.apiUrl ?? "https://translate.translator-agent.com").replace(/\/+$/, "")}/api/translate-batch`;
  const send = (headers: Headers) => {
    headers.set("Content-Type", "application/json");
    return fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(180_000) });
  };
  const headers = new Headers();
  if (process.env.TRANSLATOR_API_KEY && !opts.apiUrl)
    headers.set("Authorization", `Bearer ${process.env.TRANSLATOR_API_KEY}`);
  const challengeRail = opts.mode === "mock-x402" || opts.mode === "mock-l402";
  let reserved = challengeRail ? 0n : estimate;
  budget.reserve(reserved);
  let response = await send(headers);
  if (response.status === 402 && opts.mode === "mock-x402") {
    const offer = response.headers.get("payment-required") ?? "";
    const intent = z
      .object({
        intentId: z.string(),
        amount: micros.optional(),
        amountMicros: micros.optional(),
        accepts: z.array(z.object({ amount: micros })).optional(),
      })
      .parse(JSON.parse(Buffer.from(offer, "base64").toString()));
    const amount = intent.accepts?.[0]?.amount ?? intent.amount ?? intent.amountMicros;
    if (
      amount === undefined ||
      [intent.amount, intent.amountMicros].some((n) => n !== undefined && n !== amount)
    )
      throw new Error("Invalid x402 offer amount");
    reserved = amount;
    budget.reserve(reserved);
    response = await send(signMockX402Payment(intent));
  } else if (response.status === 402 && opts.mode === "mock-l402") {
    const amount = /invoice="lnmock(\d+)-/.exec(response.headers.get("www-authenticate") ?? "")?.[1];
    if (!amount) throw new Error("Invalid L402 invoice amount");
    reserved = BigInt(amount);
    budget.reserve(reserved);
    response = await send(signMockL402Payment(response.headers));
  }
  if (!response.ok)
    throw Object.assign(new Error(`Translation API error (${response.status}): ${await response.text()}`), {
      status: response.status,
    });
  const { results, billing, reviewed, model, promptVersion, reviewError } = remoteSchema.parse(
    await response.json()
  );
  if (promptVersion !== undefined && promptVersion !== PROMPT_VERSION)
    throw new Error(`Hosted promptVersion ${promptVersion} does not match expected ${PROMPT_VERSION}`);
  return {
    results,
    reviewed,
    model: model ?? "remote",
    promptVersion,
    reviewError,
    settle: (accepted: bigint) => budget.settle(reserved, billing?.amountMicros ?? accepted),
  };
}
function providerFor(opts: TranslateProjectOptions) {
  const provider = opts.provider ?? detectProvider() ?? "google";
  const key = providerKeys[provider];
  if (!process.env[key]?.trim())
    throw new Error(
      `Missing provider API key (${key}). Set a key, specify an API URL, or explicitly enable --mock-llm.`
    );
  return provider;
}
type Correction = { previous: string; errors: string[] };
async function batch(
  opts: TranslateProjectOptions,
  config: ProjectConfig,
  locale: string,
  items: PlannedSegment[],
  corrections: Map<string, Correction>,
  budget: Budget,
  references: TranscreationRequest["references"]
): Promise<z.infer<typeof remoteSchema> & { settle?: (accepted: bigint) => void }> {
  const { sourceLocale, voice, formality, doNotTranslate } = config;
  const review = opts.review ?? config.review;
  const segments = items.map(({ id, source, kind, styleHint, placeholders, maxChars, context }) => ({
    id,
    source,
    kind,
    styleHint,
    placeholders: placeholders.map(token),
    maxChars,
    context,
    ...corrections.get(id),
  }));
  const request = {
    locale,
    sourceLocale,
    voice,
    formality,
    doNotTranslate,
    review,
    segments,
    references,
    forbiddenTerms: config.forbiddenTerms,
    glossary: relevantGlossary(glossaryFor(config, locale), segments),
    localeProfile: localeProfileFor(config, locale),
    forbiddenPunctuation: forbiddenPunctuationFor(config, locale),
  };
  if (opts.apiUrl || (opts.mode === "remote" && !opts.mockLlm)) {
    if (voice.length > 4000) throw new Error("Hosted voice must be at most 4000 characters");
    const words = items.reduce((n, item) => n + item.words, 0);
    const chars = items.reduce((n, item) => n + item.source.length, 0);
    return remoteBatch(opts, JSON.stringify(request), budget, price(Math.max(words, Math.ceil(chars / 5))));
  }
  if (opts.mockLlm === true)
    return {
      results: createMockTranscreator()(locale, segments, doNotTranslate),
      model: "mock",
      reviewed: false,
    };
  const provider = providerFor(opts);
  const { model: modelId, reviewModel } = resolveLocaleModels(config, opts, locale);
  const model = resolveModel({ provider, model: modelId });
  const draftModelId = typeof model === "string" ? model : model.modelId;
  const reviewer = review && reviewModel ? resolveReviewModel(provider, draftModelId, reviewModel) : model;
  const engine = modelProvider(model, () => reviewer);
  const byId = new Map(items.map((item) => [item.id, item]));
  const result = await transcreate(request, engine, review, (id, text) =>
    verifySegmentTranslation(byId.get(id)!, text, { ...config, targetLocale: locale })
  );
  return { ...result, model: draftModelId };
}
function reserve(mode: TranslationMode, amountMicros: bigint) {
  const ledger = new InMemoryLedger();
  const intent = { intentId: randomUUID(), amountMicros, account: "local" };
  if (mode === "mock-provider") {
    const rail = createMockProviderRail();
    rail.createCheckout(intent);
    const raw = Buffer.from(JSON.stringify({ intentId: intent.intentId, type: "settled" }));
    ledger.credit(rail.parseWebhook(raw, rail.signWebhook(raw)));
  } else {
    const rail = mode === "mock-x402" ? createMockX402Rail() : createMockL402Rail();
    const challenge = rail.challenge(intent);
    const settlement = rail.settle(
      intent,
      mode === "mock-x402" ? signMockX402Payment(intent) : signMockL402Payment(challenge)
    );
    if (!settlement.ok) throw new Error(settlement.error);
    ledger.credit(settlement.settlement);
  }
  ledger.reserve(intent.account, intent.intentId, amountMicros);
  return {
    capture: (amount: bigint) => ledger.capture(intent.intentId, amount),
    release: () => ledger.release(intent.intentId),
  };
}

function namespace({ file, id }: PlannedSegment) {
  if (!file.endsWith(".json")) return file;
  const key = id.slice(file.length + 1).split(/\.|~1/, 1)[0];
  return JSON.stringify([file, key]);
}
function packBatches(misses: PlannedSegment[]) {
  const groups = new Map<string, PlannedSegment[]>();
  for (const item of misses) {
    const key = namespace(item);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  const batches: PlannedSegment[][] = [];
  for (const group of groups.values()) {
    const last = batches.at(-1);
    if (last && last.length + group.length <= 25) last.push(...group);
    else for (let i = 0; i < group.length; i += 25) batches.push(group.slice(i, i + 25));
  }
  return batches;
}
function globalFailure(error: unknown, hosted: boolean): boolean {
  if (error && typeof error === "object") {
    if ("lastError" in error && error.lastError !== error && globalFailure(error.lastError, hosted))
      return true;
    const status = "statusCode" in error ? error.statusCode : "status" in error ? error.status : undefined;
    if (typeof status === "number") return [401, 402, 403].includes(status) || (hosted && status === 429);
  }
  return (
    error instanceof Error &&
    ((hosted && /\b429\b/.test(error.message)) ||
      /\b(?:401|402|403)\b|unauthorized|forbidden|api key|billing|budget|payment|max-spend|[xl]402|promptVersion|Hosted voice/i.test(
        error.message
      ))
  );
}
export async function translateProject(opts: TranslateProjectOptions) {
  const { config, plan, quote, catalogDir, docs } = await prepare(opts);
  const budget = hostedBudget(opts.maxSpendUsd, quote.costMicros);
  const reviewErrors = new Set<string>();
  const warnings = new Set<string>();
  const localeErrors = new Map<string, string>();
  let unreviewed = 0,
    revised = 0,
    broken = 0,
    unresolved = 0,
    briefErrors = 0;
  let calls = 0,
    completed = 0,
    acceptedWords = 0,
    needsReview = 0;
  const summary = (spentMicros: bigint) => ({
    quote,
    plan,
    calls,
    spentMicros,
    spentUsd: formatUsd(spentMicros),
    needsReview,
    translated: completed - needsReview,
    unreviewed,
    revised,
    broken,
    unresolved,
    briefErrors,
    localeErrors: Object.fromEntries(localeErrors),
    reviewError: [...reviewErrors].join("; ") || undefined,
    warnings: [...warnings],
  });
  if (opts.dryRun) return summary(0n);
  if (
    !opts.apiUrl &&
    opts.mockLlm !== true &&
    !(opts.mode === "remote" && process.env.TRANSLATOR_API_KEY?.trim())
  )
    providerFor(opts);
  const limit = pLimit(opts.concurrency ?? 4);
  const payment =
    !opts.apiUrl && opts.mode.startsWith("mock-") && quote.costMicros
      ? reserve(opts.mode, quote.costMicros)
      : undefined;
  try {
    const work: Promise<void>[] = [];
    let abortError: Error | undefined;
    for (const { locale, catalog, misses, hits } of plan) {
      const recipeHash = computeRecipeHash(config, locale);
      const serialize = pLimit(1);
      const checkpoint = () =>
        serialize(async () => {
          const entries = Object.fromEntries(
            Object.entries(catalog.entries).sort(([a], [b]) => a.localeCompare(b))
          );
          await saveCatalog(catalogDir, { locale, entries });
        });
      if (!misses.length) work.push(checkpoint());
      const siblings = new Map<string, PlannedSegment[]>();
      for (const hit of hits) {
        const entry = catalog.entries[hit.id];
        if (
          entry?.status !== "ok" ||
          !hit.source.trim() ||
          hit.source.length > 5000 ||
          entry.translated.length > 6000 ||
          hit.id.length > 256
        )
          continue;
        if (
          entry.origin === "human" &&
          !verifySegmentTranslation(hit, entry.translated, { ...config, targetLocale: locale }).ok
        )
          continue;
        const key = namespace(hit);
        const list = siblings.get(key) ?? [];
        if (list.length < 8) list.push(hit);
        siblings.set(key, list);
      }
      for (const group of packBatches(misses)) {
        const references = [...new Set(group.map(namespace))]
          .flatMap((key) => siblings.get(key) ?? [])
          .slice(0, 8)
          .map(({ id, source }) => ({ id, source, translated: catalog.entries[id]!.translated }));
        work.push(
          limit(async () => {
            if (abortError) return;
            try {
              let pending = group;
              const seenBroken = new Set<string>(),
                seenBriefErrors = new Set<string>();
              const corrections = new Map<string, Correction>();
              const bestDrafts = new Map<
                string,
                {
                  translated: string;
                  check: ReturnType<typeof verifySegmentTranslation>;
                  reviewed: boolean;
                  reviewIssue?: string;
                  revised?: boolean;
                  model: string;
                  recipeHash?: string;
                }
              >();
              for (let attempt = 0; attempt < 2 && pending.length && !abortError; attempt++) {
                const requested = pending.filter((item) => item.source.trim());
                if (requested.length) calls++;
                let response: Awaited<ReturnType<typeof batch>> | undefined;
                try {
                  if (requested.length)
                    response = await batch(opts, config, locale, requested, corrections, budget, references);
                } catch (error) {
                  if (globalFailure(error, Boolean(opts.apiUrl) || opts.mode === "remote")) throw error;
                  localeErrors.set(locale, error instanceof Error ? error.message : String(error));
                  if (!attempt || !bestDrafts.size || !(isTransientError(error) || malformedOutput(error)))
                    return;
                  warnings.add("Transient retry failure; retained structurally valid drafts");
                }
                if (response?.reviewError) reviewErrors.add(response.reviewError);
                const legacy = Boolean(response?.settle && response.promptVersion === undefined);
                if (legacy) warnings.add("Hosted response omitted promptVersion; recipeHash not recorded");
                const retry: PlannedSegment[] = [];
                const done: PlannedSegment[] = [];
                let accepted = 0;
                for (const item of pending) {
                  const { source, key, id, kind } = item;
                  const matches = response?.results.filter((row) => row.id === id) ?? [];
                  const result = matches[0];
                  const translated = result?.translated ?? source;
                  const check = verifySegmentTranslation(item, translated, {
                    ...config,
                    targetLocale: locale,
                  });
                  if (source.trim() && (matches.length !== 1 || result?.status === "needs_review")) {
                    check.errors.push(
                      "Missing, duplicate or rejected translation",
                      ...(result?.warnings ?? [])
                    );
                  }
                  if (result?.reviewIssue) check.styleErrors.push(result.reviewIssue);
                  if (result?.broken && !seenBroken.has(id)) {
                    seenBroken.add(id);
                    broken++;
                  }
                  if (result?.briefError && !seenBriefErrors.has(id)) {
                    seenBriefErrors.add(id);
                    briefErrors++;
                  }
                  const draft = {
                    reviewIssue: result?.reviewIssue,
                    revised: result?.revised,
                    translated,
                    check,
                    reviewed: result?.reviewIssue ? false : (result?.reviewed ?? response?.reviewed ?? false),
                    model: response?.model ?? "identity",
                    recipeHash: legacy ? undefined : recipeHash,
                  };
                  if (
                    attempt === 0 &&
                    !result?.retried &&
                    (check.errors.length || check.styleErrors.length)
                  ) {
                    if (!check.errors.length) bestDrafts.set(id, draft);
                    corrections.set(id, {
                      previous: translated,
                      errors: [...check.errors, ...check.styleErrors],
                    });
                    retry.push(item);
                    continue;
                  }
                  const best = bestDrafts.get(id);
                  const selected =
                    best &&
                    (translated === source ||
                      check.errors.length ||
                      check.styleErrors.length >= best.check.styleErrors.length)
                      ? best
                      : draft;
                  const qa = selected.check;
                  const failed = qa.errors.length > 0;
                  if (failed) needsReview++;
                  else {
                    accepted += item.words;
                    if (selected.reviewIssue) unresolved++;
                    if (selected.revised) revised++;
                    if (source.trim() && !selected.reviewed) unreviewed++;
                  }
                  const previous = catalog.entries[id];
                  const keep =
                    failed &&
                    previous?.status === "ok" &&
                    previous.origin !== "mock" &&
                    previous.source === source &&
                    verifySegmentTranslation(item, previous.translated, { ...config, targetLocale: locale })
                      .ok;
                  if (!keep)
                    catalog.entries[id] = {
                      key,
                      source,
                      kind,
                      translated: failed ? source : selected.translated,
                      origin: opts.mockLlm ? "mock" : "ai",
                      status: failed ? "needs_review" : "ok",
                      warnings: failed ? qa.errors : [...qa.warnings, ...qa.styleErrors],
                      recipeHash: selected.recipeHash,
                      model: selected.model,
                      reviewed: !failed && selected.reviewed,
                    };
                  done.push(item);
                }
                acceptedWords += accepted;
                // Persist accepted results even if a later retry or billing check fails.
                try {
                  response?.settle?.(price(accepted));
                } finally {
                  if (done.length) await checkpoint();
                }
                for (const item of done) {
                  completed++;
                  opts.onProgress?.(completed, quote.misses, locale, item.file);
                }
                pending = retry;
              }
            } catch (error) {
              abortError ??= error instanceof Error ? error : new Error(String(error));
              throw abortError;
            }
          })
        );
      }
    }
    const outcomes = await Promise.allSettled(work);
    if (abortError) throw abortError;
    for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
    await writeAtomic(join(catalogDir, "manifest.json"), {
      sourceLocale: config.sourceLocale,
      voiceVersion: config.voiceVersion,
      files: docs.map((doc) => ({ file: doc.file, segments: doc.segments.map((s) => s.id) })),
    });
    const spent =
      opts.apiUrl || opts.mode === "remote" ? budget.spent : opts.mode === "byok" ? 0n : price(acceptedWords);
    payment?.capture(spent);
    return summary(spent);
  } catch (error) {
    payment?.release();
    throw error;
  }
}

type Prepared = Awaited<ReturnType<typeof prepare>>;
function render(project: Prepared, item: Prepared["plan"][number], doc: ExtractedDocument) {
  const translations: Record<string, string> = {};
  for (const segment of doc.segments) {
    const entry = item.catalog.entries[segment.id];
    if (
      entry?.status === "ok" &&
      entry.source === segment.source &&
      verifySegmentTranslation(segment, entry.translated, { ...project.config, targetLocale: item.locale }).ok
    )
      translations[segment.id] = entry.translated;
  }
  return {
    text: applyDocument(doc, translations, { targetLocale: item.locale }),
    translated: Object.keys(translations).length,
  };
}
async function checkOutput(output: string) {
  try {
    const entries = await readdir(output, { withFileTypes: true });
    if (entries.length && !entries.some((e) => e.isFile() && e.name === ".translator-build"))
      throw new Error(`Refusing to overwrite non-empty directory ${output} without .translator-build`);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}
export async function buildProject(
  opts: ProjectOptions & { outputDir: string; generateMiddleware?: boolean; allowIncomplete?: boolean }
) {
  const output = resolve(opts.outputDir);
  await checkOutput(output);
  const project = await prepare(opts, output, true);
  const { locales, docs, assets, plan, catalogDir } = project;
  if (
    contains(output, resolve(opts.sourceDir)) ||
    contains(output, catalogDir) ||
    contains(output, project.briefsDir) ||
    contains(project.briefsDir, output) ||
    contains(catalogDir, output)
  )
    throw new Error("Output conflicts with source or catalogs");
  if (
    !opts.allowIncomplete &&
    !(await Promise.all(locales.map((locale) => Bun.file(catalogPath(catalogDir, locale)).exists()))).some(
      Boolean
    )
  ) {
    throw new Error("No catalogs found. Run translator-agent translate first or pass --allow-incomplete.");
  }
  let translatedSegments = 0,
    fallbackSegments = 0;
  await mkdir(dirname(output), { recursive: true });
  const tmp = await mkdtemp(`${output}.tmp-`);
  const backup = `${output}.old-${randomUUID()}`;
  try {
    for (const item of plan) {
      const dir = join(tmp, item.locale);
      await mkdir(dir, { recursive: true });
      for (const doc of docs) {
        const { text, translated } = render(project, item, doc);
        translatedSegments += translated;
        fallbackSegments += doc.segments.length - translated;
        if (doc.type === "html" && !verifyHtmlStructure(doc.source, text).ok)
          throw new Error(`HTML structure changed: ${doc.file}`);
        const dest = join(dir, doc.file);
        await mkdir(dirname(dest), { recursive: true });
        await writeFile(dest, text);
      }
      for (const asset of assets) {
        const dest = join(dir, asset.relativePath);
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(asset.absolutePath, dest);
      }
      await writeFile(join(dir, "_locale.css"), generateLocaleCSS(item.locale));
    }
    await writeFile(join(tmp, "_locales.css"), generateLocaleStylesheet(locales));
    if (opts.generateMiddleware) await writeFile(join(tmp, "middleware.ts"), generateMiddleware(locales));
    await writeFile(
      join(tmp, ".translator-build"),
      JSON.stringify({ generator: "translator-agent", builtAt: new Date().toISOString() }) + "\n"
    );
    await checkOutput(output);
    let saved = false;
    try {
      await rename(output, backup);
      saved = true;
    } catch (error) {
      if (!missing(error)) throw error;
    }
    try {
      // Recheck the directory actually moved, not only the path observed before rename.
      if (saved) await checkOutput(backup);
      await rename(tmp, output);
    } catch (error) {
      if (saved) await rename(backup, output);
      throw error;
    }
    if (saved) await rm(backup, { recursive: true, force: true });
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return {
    outputDir: output,
    locales,
    translated: docs.length * locales.length,
    translatedSegments,
    fallbackSegments,
    copied: assets.length * locales.length,
    middleware: !!opts.generateMiddleware,
  };
}
export async function verifyProject(opts: ProjectOptions) {
  const project = await prepare(opts, undefined, true);
  let passed = 0,
    failed = 0,
    stale = 0,
    needsReview = 0;
  const errors: string[] = [],
    warnings: string[] = [];
  for (const item of project.plan) {
    const { locale, catalog } = item;
    const recipeHash = computeRecipeHash(project.config, locale);
    for (const segment of [...item.hits, ...item.misses, ...item.staleHuman]) {
      const entry = catalog.entries[segment.id];
      const label = `${locale}:${segment.id}`;
      if (!entry) {
        errors.push(`${label}: missing translation`);
        failed++;
        continue;
      }
      if (
        entry.status === "stale" ||
        entry.source !== segment.source ||
        (entry.origin !== "human" && segment.key !== entry.key) ||
        (entry.origin === "ai" && entry.recipeHash !== undefined && entry.recipeHash !== recipeHash)
      ) {
        stale++;
        continue;
      }
      if (entry.status === "needs_review") {
        needsReview++;
        continue;
      }
      const check = verifySegmentTranslation(segment, entry.translated, {
        ...project.config,
        targetLocale: locale,
      });
      if (check.ok) passed++;
      else failed++;
      errors.push(...check.errors.map((error) => `${label}: ${error}`));
      warnings.push(...[...check.warnings, ...check.styleErrors].map((warning) => `${label}: ${warning}`));
    }
    for (const doc of project.docs)
      if (doc.type === "html" && !verifyHtmlStructure(doc.source, render(project, item, doc).text).ok) {
        failed++;
        errors.push(`${locale}:${doc.file}: HTML structure changed`);
      }
  }
  return { ok: !failed && !stale && !needsReview, passed, failed, stale, needsReview, errors, warnings };
}
