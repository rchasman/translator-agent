import { hygiene, type GateOptions } from "./gates";
import { configuredProvider, resolveApiModel, resolveApiReviewModel } from "./model";
import {
  LocaleProfileSchema,
  isTransientError,
  malformedOutput,
  type ReviewedDraft,
  modelProvider,
  PROMPT_VERSION,
  punctuationSchema,
  transcreate,
  type TranscreationProvider,
} from "./transcreate";
import { z } from "zod";
import { PRICE_PER_1K_WORDS_MICROS, usd } from "./rails";

const locale = z
  .string()
  .max(100)
  .regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/);
const corrections = z.array(z.string().max(300)).max(10);
const glossary = z
  .record(z.string().min(1).max(200), z.string().min(1).max(200))
  .refine((entries) => Object.keys(entries).length <= 100);
const segment = z.object({
  id: z.string().min(1).max(256),
  kind: z.enum(["heading", "body", "cta", "label", "meta", "attr", "text"]),
  source: z
    .string()
    .max(5000)
    .refine((text) => text.trim().length > 0),
  styleHint: z.enum(["heading", "body", "cta", "label", "meta", "attr"]).optional(),
  context: z.string().max(1000).optional(),
  previous: z.string().max(6000).optional(),
  errors: corrections.optional(),
  placeholders: z.array(z.string().min(1).max(100)).max(30).optional(),
  maxChars: z.number().int().positive().optional(),
});
const totalChars = (segments: { source: string }[]) =>
  segments.reduce((sum, item) => sum + item.source.length, 0);
const profile = LocaleProfileSchema.extend({ glossary: glossary.default({}) });
const common = z.object({
  sourceLocale: locale.default("en"),
  segments: z
    .array(segment)
    .min(1)
    .max(100)
    .refine((items) => totalChars(items) <= 50_000)
    .refine((items) => new Set(items.map((item) => item.id)).size === items.length),
  voice: z.string().max(4000).optional(),
  formality: z.string().max(500).optional(),
  forbiddenPunctuation: punctuationSchema.optional(),
  localeProfile: profile.optional(),
  forbiddenTerms: z.array(z.string().min(1).max(100)).max(50).optional(),
  references: z
    .array(
      z
        .object({
          id: segment.shape.id,
          source: segment.shape.source,
          translated: z.string().min(1).max(6000),
        })
        .strict()
    )
    .max(12)
    .optional(),
  review: z.boolean().default(true),
  errors: z
    .record(z.string().min(1).max(256), corrections)
    .refine((entries) => Object.keys(entries).length <= 100)
    .optional(),
  doNotTranslate: z.array(z.string().min(1).max(100)).max(50).optional(),
  glossary: glossary.optional(),
});
export const BatchRequestSchema = common.extend({ locale }).strict();
export const JobRequestSchema = common
  .extend({
    localeProfiles: z
      .record(locale, profile)
      .refine((entries) => Object.keys(entries).length <= 100)
      .optional(),
    locales: z
      .array(locale)
      .min(1)
      .max(100)
      .refine((tags) => new Set(tags.map((tag) => tag.toLowerCase())).size === tags.length),
  })
  .strict();
export type BatchRequest = z.infer<typeof BatchRequestSchema>;
export type JobRequest = z.infer<typeof JobRequestSchema>;

export function quoteSegments(segments: { source: string }[], localeCount = 1) {
  // Match the CLI's multilingual count without importing outside the Next application root.
  const words = segments.reduce((n, item) => {
    const clean = item.source
      .replace(/<\/?\d+\/?>/g, "")
      .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu, " $1 ");
    return n + (clean.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’][\p{L}\p{M}\p{N}]+)*/gu)?.length ?? 0);
  }, 0);
  const billableWordLocales = Math.max(words, Math.ceil(totalChars(segments) / 5)) * localeCount;
  const amountMicros = (BigInt(billableWordLocales) * PRICE_PER_1K_WORDS_MICROS) / 1000n;
  return { words, localeCount, billableWordLocales, amountMicros, priceUsd: usd(amountMicros) };
}

type IcuBlock = { header: string; select: boolean; branches: Map<string, IcuMessage> };
type IcuMessage = { plain: string; blocks: IcuBlock[] };
const choice = /\{\s*([\w.-]+)\s*,\s*(plural|selectordinal|select)\s*,\s*(?:offset\s*:\s*(\d+)\s*)?/y;
const branch = /\s*(=?[\w.-]+)\s*\{/y;

// Keep ordinary expressions opaque. A choice owns its branches, so adding a
// plural category does not duplicate placeholders in the enclosing message.
function parseIcu(text: string): IcuMessage | undefined {
  let pos = 0;
  const hasChoice = /\{\s*[\w.-]+\s*,\s*(?:plural|selectordinal|select)\b/.test(text);
  if (!hasChoice) return { plain: text, blocks: [] };
  function message(depth: number): IcuMessage | undefined {
    if (depth > 32) return;
    let plain = "";
    const blocks: IcuBlock[] = [];
    while (pos < text.length && text[pos] !== "}") {
      if (text[pos] !== "{") {
        plain += text[pos++];
        continue;
      }
      choice.lastIndex = pos;
      const head = choice.exec(text);
      if (!head) {
        const start = pos++;
        let balance = 1;
        while (pos < text.length && balance) {
          const char = text[pos++];
          if (char === "{") balance++;
          if (char === "}") balance--;
        }
        if (balance) return;
        plain += text.slice(start, pos);
        continue;
      }
      pos = choice.lastIndex;
      const select = head[2] === "select";
      const branches = new Map<string, IcuMessage>();
      while (pos < text.length) {
        branch.lastIndex = pos;
        const key = branch.exec(text)?.[1];
        if (!key) break;
        if (branches.has(key) || (!select && !/^(?:zero|one|two|few|many|other|=-?\d+)$/.test(key))) return;
        pos = branch.lastIndex;
        const body = message(depth + 1);
        if (!body || text[pos++] !== "}") return;
        branches.set(key, body);
      }
      while (pos < text.length && /\s/.test(text[pos]!)) pos++;
      if (!branches.size || (!select && !branches.has("other")) || text[pos++] !== "}") return;
      blocks.push({ header: `${head[1]},${head[2]},${head[3] ?? ""}`, select, branches });
    }
    return { plain, blocks };
  }
  const result = message(0);
  return pos === text.length ? result : undefined;
}

function argumentsIn(text: string): string[] {
  const parsed = parseIcu(text);
  function collect({ plain, blocks }: IcuMessage): string[] {
    const args =
      plain.match(/\{\{\s*[\w.-]+\s*\}\}|\{\s*[\w.-]+\s*\}|\{\s*[\w.-]+\s*,\s*(?:number|date|time)\b/g) ?? [];
    return [
      ...args,
      ...blocks.flatMap((block) => [
        `{${block.header.split(",").slice(0, 2).join(", ")}`,
        ...Array.from(block.branches.values()).flatMap(collect),
      ]),
    ];
  }
  return parsed ? collect(parsed) : [];
}
const tags = (text: string) => text.match(/<\/?\d+\/?>/g) ?? [];
const urls = (text: string) =>
  (text.match(/https?:\/\/[^\s<>"']+/gi) ?? []).map((url) =>
    url.replace(/[.,;:!?\)\]。！？、，；：）]+$/u, "")
  );
const markup = (text: string) => text.match(/<\/?[a-zA-Z][^>]*>/g) ?? [];
function expressions(text: string) {
  const parts: string[] = [];
  let depth = 0,
    start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{" && depth++ === 0) start = i;
    if (text[i] === "}" && depth && --depth === 0) parts.push(text.slice(start, i + 1));
  }
  if (depth) parts.push(text.slice(start));
  return parts;
}
const same = (a: string[], b: string[]) => JSON.stringify(a.sort()) === JSON.stringify(b.sort());
export function formatSpecifierSignature(text: string) {
  const clean = text.replace(/https?:\/\/[^\s<>"']+/gi, "").replaceAll("%%", "");
  let next = 1;
  const specifiers =
    /%(?:(\d+)\$)?[+#0]*(-?\d+|\*(?:\d+\$)?)?(?:\.(\d+|\*(?:\d+\$)?))?([hlLqjzt]*[diuoxXfFeEgGaAcsp@])/g;
  const signature: string[] = [];
  for (const [, position, width, precision, type] of clean.matchAll(specifiers)) {
    if (width?.startsWith("*")) signature.push(`${width.slice(1, -1) || next++}:*width`);
    if (precision?.startsWith("*")) signature.push(`${precision.slice(1, -1) || next++}:*precision`);
    signature.push(`${position ?? next++}:${type}`);
  }
  return signature.sort();
}
function plainErrors(source: string, translated: string, tokens: string[]) {
  const errors: string[] = [];
  if (!same(markup(source), markup(translated))) errors.push("Unexpected raw HTML or JSX tag");
  if (!same(expressions(source), expressions(translated))) errors.push("Unexpected JSX expression");
  if (!same([...tags(source), ...argumentsIn(source)], [...tags(translated), ...argumentsIn(translated)]))
    errors.push("Placeholder mismatch");
  const stack: string[] = [];
  for (const tag of tags(translated)) {
    if (tag.endsWith("/>")) continue;
    if (!tag.startsWith("</")) stack.push(tag);
    else if (stack.pop() !== tag.replace("/", "")) errors.push("Invalid placeholder nesting");
  }
  if (stack.length) errors.push("Unclosed placeholder");
  if (!same(urls(source), urls(translated))) errors.push("URL mismatch");
  if (!same(formatSpecifierSignature(source), formatSpecifierSignature(translated)))
    errors.push("Format specifier mismatch");
  for (const token of tokens) {
    if (translated.split(token).length !== source.split(token).length)
      errors.push(`Placeholder mismatch: ${token}`);
  }
  return errors;
}
function compareMessages(source: IcuMessage, target: IcuMessage, tokens: string[]): string[] {
  const errors = plainErrors(source.plain, target.plain, tokens);
  const remaining = [...source.blocks];
  for (const block of target.blocks) {
    const index = remaining.findIndex((other) => other.header === block.header);
    if (index < 0) return [...errors, "ICU argument mismatch"];
    const expected = remaining.splice(index, 1)[0]!;
    if (block.select && !same([...expected.branches.keys()], [...block.branches.keys()]))
      return [...errors, "ICU select keys changed"];
    for (const [key, body] of block.branches) {
      const original = expected.branches.get(key) ?? expected.branches.get("other");
      if (!original || compareMessages(original, body, tokens).length)
        return [...errors, `ICU placeholder mismatch in ${key}`];
    }
  }
  if (remaining.length) errors.push("Missing ICU argument");
  return errors;
}
function messageChecks(
  source: string,
  translated: string,
  markdown: boolean,
  options: GateOptions,
  tokens: string[] = []
) {
  const original = parseIcu(source),
    target = parseIcu(translated);
  const structural =
    original && target ? compareMessages(original, target, tokens) : ["Malformed ICU expression"];
  if (markdown && !same(expressions(source), expressions(translated)))
    structural.push("Unexpected JSX expression");
  const { errors, styleErrors } = hygiene(source, translated, options, original, target);
  structural.push(...errors);
  for (const term of options.doNotTranslate ?? []) {
    if (!source.includes(term)) continue;
    if (!translated.includes(term)) structural.push(`Missing protected term: ${term}`);
    else if (source.split(term).length !== translated.split(term).length)
      styleErrors.push(`Protected term count mismatch: ${term}`);
  }
  return { structural, styleErrors };
}
export function verifySegmentTranslation(
  segment: BatchRequest["segments"][number],
  translated: string,
  config: GateOptions
) {
  const { source } = segment;
  const { structural: errors, styleErrors } = messageChecks(
    source,
    translated,
    /\.mdx?$/i.test(segment.id.split("#")[0] ?? ""),
    config,
    segment.placeholders
  );
  if (source.trim() && !translated.trim()) errors.push("Empty translation");
  if (segment.placeholders?.some((token) => !source.includes(token))) errors.push("Unknown placeholder");
  // Explicit hosted limits are part of the paid acceptance contract.
  if (segment.maxChars && [...translated].length > segment.maxChars)
    errors.push(`Exceeds maxChars (${segment.maxChars})`);
  return { ok: errors.length === 0, errors, styleErrors };
}
export function validateSegment(item: BatchRequest["segments"][number], text: string, terms: string[] = []) {
  return verifySegmentTranslation(item, text, { doNotTranslate: terms }).ok;
}

const greetings = new Map(
  Object.entries({ fr: "Bonjour", de: "Hallo", es: "Hola", ja: "こんにちは", ar: "مرحبًا" })
);
function mockTranslate({ locale, segments, doNotTranslate = [] }: BatchRequest) {
  const greeting = greetings.get(locale.split("-")[0]?.toLowerCase() ?? "");
  return segments.map(({ id, source }) => {
    const protectedGreeting = doNotTranslate.some((term) => source.includes(term) && term.includes("Hello"));
    const text = greeting && !protectedGreeting ? source.replace(/^Hello\b/, greeting) : source;
    return { id, translated: `[${locale}] ${text}` };
  });
}

const mockLlmEnabled = () =>
  process.env.TRANSLATOR_MOCK_LLM === "1" && process.env.VERCEL_ENV !== "production";
export const isTranslationProviderReady = () => Boolean(configuredProvider()) || mockLlmEnabled();

async function translateChunk(
  req: BatchRequest,
  provider: TranscreationProvider | undefined,
  deadline: number
) {
  const { segments, doNotTranslate, localeProfile } = req;
  const forbiddenPunctuation = localeProfile?.forbiddenPunctuation ?? req.forbiddenPunctuation;
  const check = (item: BatchRequest["segments"][number], text: string) =>
    verifySegmentTranslation(item, text, {
      doNotTranslate,
      forbiddenPunctuation,
      targetLocale: req.locale,
      forbiddenTerms: req.forbiddenTerms,
      forbiddenPhrases: localeProfile?.forbiddenPhrases,
    });
  const byId = new Map(segments.map((item) => [item.id, item]));
  async function attempt(items: typeof segments, review: boolean) {
    const batch = { ...req, segments: items };
    const { results: candidates, reviewError } = provider
      ? await transcreate(batch, provider, review, (id, text) => check(byId.get(id)!, text), deadline)
      : { results: mockTranslate(batch).map((row) => ({ ...row, reviewed: false })), reviewError: undefined };
    const rows: ReviewedDraft[] = candidates;
    const drafts = items.map((item) => {
      const matches = rows.filter((row) => row.id === item.id);
      const text = matches[0]?.translated ?? "";
      const { errors, styleErrors } = check(item, text);
      if (matches.length !== 1) errors.push("Missing or duplicate translation");
      const row = matches[0];
      if (row?.reviewIssue) styleErrors.push(row.reviewIssue);
      return { item, text, errors, styleErrors, reviewed: row?.reviewed ?? false, row };
    });
    return { drafts, reviewError };
  }

  const initial = await attempt(segments, req.review);
  const corrections = initial.drafts.flatMap(({ item, text, errors, styleErrors }) =>
    item.previous === undefined && (errors.length || styleErrors.length)
      ? [{ ...item, previous: text, errors: [...errors, ...styleErrors] }]
      : []
  );
  // The reservation covers one retry. A failed correction must not erase valid native text.
  const retried = new Set(corrections.map((item) => item.id));
  let retries: typeof initial.drafts = [];
  let retryError: string | undefined;
  if (corrections.length) {
    try {
      const retry = await attempt(corrections, req.review);
      retries = retry.drafts;
      retryError = retry.reviewError;
    } catch (error) {
      if (!isTransientError(error) && !malformedOutput(error)) throw error;
    }
  }
  const replacements = new Map(retries.map((row) => [row.item.id, row]));
  const results = initial.drafts.map((draft) => {
    const { id, source } = draft.item;
    const replacement = replacements.get(id);
    const better =
      replacement &&
      !replacement.errors.length &&
      (draft.errors.length ||
        (replacement.text !== source && replacement.styleErrors.length < draft.styleErrors.length));
    const { text, errors, styleErrors, reviewed, row } = better ? replacement : draft;
    return {
      id,
      translated: errors.length ? source : text,
      status: errors.length ? "needs_review" : "ok",
      warnings: errors.length ? errors : styleErrors,
      retried: retried.has(id),
      reviewed: !errors.length && reviewed,
      reviewIssue: row?.reviewIssue,
      revised: row?.revised,
      broken: draft.row?.broken || replacement?.row?.broken,
      briefError: draft.row?.briefError || replacement?.row?.briefError,
    };
  });
  return { results, reviewError: [initial.reviewError, retryError].filter(Boolean).join("; ") || undefined };
}

export async function translateSegmentBatch(req: BatchRequest, provider?: TranscreationProvider) {
  const deadline = Date.now() + 150_000;
  if (!provider && !isTranslationProviderReady()) throw new Error("translation_provider_unconfigured");
  const model = provider || mockLlmEnabled() ? undefined : resolveApiModel();
  const engine = provider ?? (model ? modelProvider(model, resolveApiReviewModel) : undefined);
  const { segments, locale } = req;
  const chunks: Awaited<ReturnType<typeof translateChunk>>[] = [];
  let next = 0;
  async function worker() {
    while (next < segments.length) {
      const start = next;
      next += 25;
      const items = segments
        .slice(start, next)
        .map((item) => ({ ...item, errors: item.errors ?? req.errors?.[item.id] }));
      chunks[start / 25] = await translateChunk({ ...req, segments: items }, engine, deadline);
    }
  }
  await Promise.all([worker(), worker()]);
  const results = chunks.flatMap((chunk) => chunk.results);
  const accepted = segments.filter((_, i) => results[i]?.status === "ok");
  const qa = { passed: accepted.length, needsReview: segments.length - accepted.length };
  const reviewError =
    [...new Set(chunks.map((chunk) => chunk.reviewError).filter(Boolean))].join("; ") || undefined;
  return {
    locale,
    results,
    qa,
    amountMicros: quoteSegments(accepted).amountMicros.toString(),
    model: model?.modelId ?? (provider ? undefined : "mock"),
    promptVersion: PROMPT_VERSION,
    reviewed: results.every((row) => row.reviewed),
    reviewError,
  };
}
