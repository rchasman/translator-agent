import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  computeRecipeHash,
  localeProfileFor,
  computeSegmentKey,
  countWords,
  segmentKindSchema,
  type ExtractedDocument,
  type ProjectConfig,
  type Segment,
} from "./ir.ts";
import { validateLocale } from "./locales.ts";
import { verifySegmentTranslation } from "./verify.ts";
export { validateLocale } from "./locales.ts";
export { forbiddenPunctuationFor, computeRecipeHash } from "./ir.ts";

const entrySchema = z
  .object({
    key: z.string(),
    source: z.string(),
    translated: z.string(),
    // Legacy machine records may have been produced by implicit mock fallback.
    origin: z
      .enum(["human", "ai", "mock", "machine"])
      .transform((origin) => (origin === "machine" ? "mock" : origin)),
    kind: segmentKindSchema.optional(),
    status: z.enum(["ok", "stale", "needs_review"]),
    recipeHash: z.string().optional(),
    model: z.string().optional(),
    reviewed: z.boolean().optional(),
    warnings: z.array(z.string()).optional(),
  })
  .passthrough();
export type CatalogEntry = z.infer<typeof entrySchema>;
const catalogSchema = z.object({ locale: z.string(), entries: z.record(z.string(), entrySchema) });
export type Catalog = z.infer<typeof catalogSchema>;
export const catalogPath = (dir: string, locale: string) =>
  join(dir, "catalog", `${validateLocale(locale)}.json`);
export async function loadCatalog(dir: string, locale: string): Promise<Catalog> {
  try {
    const catalog = catalogSchema.parse(JSON.parse(await readFile(catalogPath(dir, locale), "utf8")));
    if (catalog.locale !== locale) throw new Error(`Catalog locale mismatch: ${locale}`);
    return catalog;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { locale, entries: {} };
    throw error;
  }
}
export async function writeAtomic(path: string, data: unknown) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}
export const saveCatalog = (dir: string, catalog: Catalog) =>
  writeAtomic(catalogPath(dir, catalog.locale), catalog);
export function glossaryFor(config: ProjectConfig, locale: string): Record<string, string> {
  const entries: [string, string][] = [];
  for (const [term, values] of Object.entries(config.glossary)) {
    const value =
      values[locale] ??
      Object.entries(values).find(([tag]) => tag.toLowerCase() === locale.toLowerCase())?.[1];
    if (value !== undefined) entries.push([term, value]);
  }
  return { ...Object.fromEntries(entries), ...localeProfileFor(config, locale)?.glossary };
}
export type PlannedSegment = Segment & { key: string; words: number };
export async function planTranslation(
  docs: ExtractedDocument[],
  locales: string[],
  catalogDir: string,
  config: ProjectConfig,
  opts: { refresh?: boolean; mockLlm?: boolean; review?: boolean } = {}
) {
  const requireReview = opts.review !== false && config.review;
  return Promise.all(
    locales.map(async (locale) => {
      const catalog = await loadCatalog(catalogDir, locale);
      const hits: PlannedSegment[] = [],
        misses: PlannedSegment[] = [],
        staleHuman: PlannedSegment[] = [];
      let totalWords = 0,
        missWords = 0;
      const items: PlannedSegment[] = [];
      const matchingGlossary = glossaryFor(config, locale);
      const recipeHash = computeRecipeHash(config, locale);
      for (const doc of docs)
        for (const segment of doc.segments) {
          const { kind, source } = segment;
          const key = computeSegmentKey({
            source,
            kind,
            sourceLocale: config.sourceLocale,
            targetLocale: locale,
            matchingGlossary,
            voiceVersion: config.voiceVersion,
          });
          const words = countWords(source);
          const item = { ...segment, key, words };
          totalWords += words;
          items.push(item);
        }
      alignEntries(items, catalog);
      for (const item of items) {
        const entry = catalog.entries[item.id];
        if (entry?.origin === "human") {
          if (entry.source !== item.source || (entry.kind && entry.kind !== item.kind)) {
            entry.status = "stale";
            staleHuman.push(item);
          } else {
            entry.kind ??= item.kind;
            if (entry.status === "stale") entry.status = "ok";
            hits.push(item);
          }
        } else if (
          !opts.refresh &&
          entry?.key === item.key &&
          entry.status === "ok" &&
          (entry.origin !== "ai" ||
            entry.recipeHash === undefined ||
            (entry.recipeHash === recipeHash && (!requireReview || entry.reviewed !== false))) &&
          (entry.origin !== "mock" || opts.mockLlm === true) &&
          verifySegmentTranslation(item, entry.translated, { ...config, targetLocale: locale }).ok
        ) {
          hits.push(item);
        } else {
          misses.push(item);
          missWords += item.words;
        }
      }
      return { locale, catalog, hits, misses, totalWords, missWords, staleHuman };
    })
  );
}

// Claim unchanged IDs first. Then move shifted content from the original snapshot,
// before treating an unmatched human record at the same position as stale.
function alignEntries(items: PlannedSegment[], catalog: Catalog) {
  const unused = new Map(Object.entries(catalog.entries));
  const aligned = new Map<string, CatalogEntry>();
  const humanKey = (source: string, kind: string) => JSON.stringify([source, kind]);
  function claim(item: PlannedSegment, id: string) {
    const entry = unused.get(id);
    if (!entry) return;
    aligned.set(item.id, entry);
    unused.delete(id);
  }
  for (const item of items) {
    const entry = unused.get(item.id);
    if (
      entry &&
      (entry.origin === "human"
        ? entry.source === item.source && (!entry.kind || item.kind === entry.kind)
        : entry.key === item.key)
    )
      claim(item, item.id);
  }
  const index = new Map<string, string[]>();
  for (const [id, entry] of unused) {
    const key = entry.origin === "human" && entry.kind ? humanKey(entry.source, entry.kind) : entry.key;
    const ids = index.get(key) ?? [];
    ids.push(id);
    index.set(key, ids);
  }
  for (const item of items) {
    if (aligned.has(item.id)) continue;
    const id = index.get(humanKey(item.source, item.kind))?.pop() ?? index.get(item.key)?.pop();
    if (id !== undefined) claim(item, id);
  }
  // Preserve orphaned human work even if another entry moved into its old slot.
  for (const [id, entry] of unused) {
    if (aligned.has(id) && entry.origin === "human") {
      let orphan = `${id}#stale`;
      while (unused.has(orphan) || aligned.has(orphan)) orphan += "#";
      aligned.set(orphan, { ...entry, status: "stale" });
    } else if (!aligned.has(id)) aligned.set(id, entry);
  }
  catalog.entries = Object.fromEntries(aligned);
}
