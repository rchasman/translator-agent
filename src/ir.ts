import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const segmentKindSchema = z.enum(["heading", "body", "cta", "label", "meta", "attr"]);
export type SegmentKind = z.infer<typeof segmentKindSchema>;
export type Placeholder = { id: number; raw: string; kind: "open" | "close" | "void" };
export type Segment = {
  id: string;
  file: string;
  kind: SegmentKind;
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
export const ProjectConfigSchema = z.object({
  sourceLocale: z.string().default("en"),
  defaultLocales: z.array(z.string()).default(["ja", "de", "fr", "es", "ar"]),
  voice: z.string().default(""),
  voiceVersion: z.string().default("1"),
  formality: z.string().default(""),
  doNotTranslate: z.array(z.string().min(1)).default([]),
  glossary: z.record(z.string(), z.record(z.string(), z.string())).default({}),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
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
  const normalized = source.toLowerCase();
  const terms = Object.keys(matchingGlossary)
    .sort()
    .flatMap((term) => {
      const entry = matchingGlossary[term];
      const value = typeof entry === "string" ? entry : entry?.[targetLocale];
      return value !== undefined && normalized.includes(term.toLowerCase()) ? [[term, value]] : [];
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
