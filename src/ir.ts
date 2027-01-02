import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isKnownLocale, validateLocale } from "./locales.ts";
import { matchesTerm, LocaleProfileSchema, punctuationSchema, PROMPT_VERSION } from "./transcreate.ts";
export { LocaleProfileSchema, LocaleExampleSchema, PROMPT_VERSION } from "./transcreate.ts";

export const segmentKindSchema = z.enum(["heading", "body", "cta", "label", "meta", "attr"]);
export type SegmentKind = z.infer<typeof segmentKindSchema>;
export type Placeholder = { id: number; raw: string; kind: "open" | "close" | "void" };
export type Segment = {
  id: string;
  file: string;
  kind: SegmentKind;
  styleHint?: SegmentKind;
  source: string;
  placeholders: Placeholder[];
  maxChars?: number;
  context?: string;
};
export type ExtractedDocument = {
  file: string;
  type: "html" | "json" | "markdown";
  source: string;
  segments: Segment[];
  meta: unknown;
};
type Glossary = Record<string, Record<string, string>>;
export function normalizeGlossary(input: Glossary, ctx: z.RefinementCtx, configured: string[]) {
  const custom = new Set(configured.map((tag) => tag.toLowerCase()));
  const known = (tag: string) => custom.has(tag.toLowerCase()) || isKnownLocale(tag);
  const entries = Object.entries(input);
  if (entries.every(([, values]) => Object.keys(values).every(known))) return input;
  if (!entries.every(([key]) => known(key))) {
    ctx.addIssue({
      code: "custom",
      message:
        "Glossary must be either { term: { locale: translation } } or { locale: { term: translation } }",
    });
    return z.NEVER;
  }
  const terms = new Map<string, Record<string, string>>();
  for (const [locale, values] of entries) {
    for (const [term, translation] of Object.entries(values)) {
      const translations = terms.get(term) ?? {};
      translations[locale] = translation;
      terms.set(term, translations);
    }
  }
  return Object.fromEntries(terms);
}
const localeKey = z
  .string()
  .min(1)
  .refine((key) => {
    try {
      return Boolean(validateLocale(key));
    } catch {
      return false;
    }
  }, "Invalid locale");
export const ProjectConfigSchema = z
  .object({
    $schema: z.string().optional(),
    sourceLocale: z.string().default("en"),
    defaultLocales: z.array(z.string()).default(["ja", "de", "fr", "es", "ar"]),
    voice: z.string().default(""),
    voiceVersion: z.string().default("1"),
    formality: z.string().default(""),
    doNotTranslate: z.array(z.string().min(1)).default([]),
    glossary: z.record(z.string().min(1), z.record(z.string().min(1), z.string().min(1))).default({}),
    forbiddenPunctuation: punctuationSchema.default([]),
    locales: z.record(localeKey, LocaleProfileSchema).default({}),
    forbiddenTerms: z.array(z.string().min(1).max(100)).max(50).default([]),
    briefsDir: z.string().min(1).max(300).optional(),
    modelRoutes: z
      .record(
        z.string().min(1),
        z
          .object({
            model: z.string().min(1).max(120).optional(),
            reviewModel: z.string().min(1).max(120).optional(),
          })
          .strict()
      )
      .default({}),
    review: z.boolean().default(true),
    reviewModel: z.string().min(1).max(120).optional(),
  })
  .strict()
  .transform((config, ctx) => ({
    ...config,
    glossary: normalizeGlossary(config.glossary, ctx, [
      ...config.defaultLocales,
      ...Object.keys(config.locales),
    ]),
  }));
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
export function localeProfileFor(config: Partial<ProjectConfig>, locale: string) {
  const profiles = config.locales ?? {};
  return (
    profiles[locale] ??
    Object.entries(profiles).find(([tag]) => tag.toLowerCase() === locale.toLowerCase())?.[1]
  );
}
export function forbiddenPunctuationFor(config: Partial<ProjectConfig>, locale: string) {
  return localeProfileFor(config, locale)?.forbiddenPunctuation ?? config.forbiddenPunctuation ?? [];
}
export function computeRecipeHash(config: ProjectConfig, locale: string) {
  // Glossary terms affect only matching segment keys. A glossary-only profile
  // has no additional editorial guidance, including its default empty arrays.
  const { glossary: _glossary, ...profile } = localeProfileFor(config, locale) ?? {};
  const hasGuidance = Object.values(profile).some((value) => (Array.isArray(value) ? value.length : value));
  const recipe = [
    PROMPT_VERSION,
    config.voice,
    config.formality,
    config.doNotTranslate,
    config.forbiddenTerms,
    forbiddenPunctuationFor(config, locale),
    hasGuidance ? profile : null,
  ];
  return createHash("sha256").update(JSON.stringify(recipe)).digest("hex");
}
export async function loadProjectConfig(dir: string) {
  try {
    return ProjectConfigSchema.parse(JSON.parse(await readFile(join(dir, "translator.config.json"), "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return ProjectConfigSchema.parse({});
    throw error;
  }
}
export function computeSegmentKey(input: {
  source: string;
  sourceLocale: string;
  targetLocale: string;
  kind: SegmentKind;
  matchingGlossary: Record<string, string | Record<string, string>>;
  voiceVersion: string;
}) {
  const { source, sourceLocale, targetLocale, kind, matchingGlossary, voiceVersion } = input;
  const terms = Object.keys(matchingGlossary)
    .sort()
    .flatMap((term) => {
      const entry = matchingGlossary[term];
      const value = typeof entry === "string" ? entry : entry?.[targetLocale];
      return value !== undefined && matchesTerm(source, term) ? [[term, value]] : [];
    });
  return createHash("sha256")
    .update(JSON.stringify([source, sourceLocale, targetLocale, kind, terms, voiceVersion]))
    .digest("hex");
}
export function countWords(text: string) {
  const clean = text
    .replace(/<\/?\d+\/?>/g, "")
    .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu, " $1 ");
  return clean.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:['’][\p{L}\p{M}\p{N}]+)*/gu)?.length ?? 0;
}

export type Range = { start: number; end: number };
export type Edit = Range & { text: string };
export function spliceRanges(source: string, edits: Edit[], base = 0) {
  let end = source.length;
  const parts: string[] = [];
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    if (edit.end - base > end || edit.start < base) throw new Error("Overlapping document edits");
    parts.push(source.slice(edit.end - base, end), edit.text);
    end = edit.start - base;
  }
  return source.slice(0, end) + parts.reverse().join("");
}
export function token(p: Placeholder) {
  return p.kind === "void" ? `<${p.id}/>` : p.kind === "close" ? `</${p.id}>` : `<${p.id}>`;
}
export function restore(text: string, placeholders: Placeholder[], escape = (s: string) => s) {
  const tags = new Map(placeholders.map((p) => [token(p), p.raw]));
  return text
    .split(/(<\/?\d+\/?>)/g)
    .map((part) => tags.get(part) ?? escape(part))
    .join("");
}
