import { generateText, Output, type LanguageModel } from "ai";
import { z } from "zod";
import pLimit from "p-limit";
import type { ScannedFile } from "./scanner.ts";

export type TranslationResult = {
  locale: string;
  file: ScannedFile;
  translated: string;
};

export const SYSTEM_PROMPT = `You are a transcreation specialist. You don't translate — you recreate.

Your output must feel like it was originally written by a native speaker for a native audience.

Rules:
- HUMOR: Adapt jokes to land in the target culture. Replace idioms, references, and cultural touchstones with local equivalents. If a joke can't adapt, write a new one that serves the same emotional purpose using the target culture's humor conventions.
- CURRENCY: Use the locale's currency with correct symbol placement, decimal/thousands separators, and formatting conventions.
- DATES & NUMBERS: Use locale-native formats.
- TONE: Match the source tone through the lens of the target culture's communication norms — formal cultures get appropriate register, casual cultures get natural casualness.
- UI/TECHNICAL: Labels, errors, and technical strings get direct accurate translation — no creativity needed.
- NEVER translate literally when meaning would be lost. Recreate the intent.
- Preserve all structural markup (HTML tags, markdown syntax, JSON keys, template variables like {{name}} or {count}).`;

export const FORMAT_INSTRUCTIONS: Record<ScannedFile["type"], string> = {
  json: "This is a JSON i18n file. Translate all VALUES only — preserve keys exactly. Output valid JSON.",
  markdown: "This is a Markdown file. Preserve all markdown syntax. Translate the text content.",
  html: "This is an HTML file. Preserve all HTML tags and attributes. Translate text content only.",
};

export type TranslatableContent = Pick<ScannedFile, "content" | "type">;

export const buildUserPrompt = (locale: string, file: TranslatableContent): string =>
  `Target locale: ${locale}

${FORMAT_INSTRUCTIONS[file.type]}

Source content:
\`\`\`
${file.content}
\`\`\``;

export const TranslationSchema = z.object({
  translated: z.string().describe("The fully transcreated content in the target locale"),
});

// ── Shared job runner — used by both local and remote paths ──────────

export type TranslateJobOptions = {
  files: ScannedFile[];
  locales: string[];
  concurrency?: number;
  onProgress?: (completed: number, total: number, locale: string, file: string) => void;
  translateFn: (locale: string, file: ScannedFile) => Promise<TranslationResult>;
};

export type TranslationFailure = { locale: string; file: string; error: string };
export type TranslationRun = { results: TranslationResult[]; failures: TranslationFailure[] };

export const runTranslationJobs = async ({
  files,
  locales,
  concurrency = 10,
  onProgress,
  translateFn,
}: TranslateJobOptions): Promise<TranslationRun> => {
  const limit = pLimit(concurrency);
  const tasks = locales.flatMap((locale) =>
    files.map((file) => ({ locale, file }))
  );
  const total = tasks.length;
  let completed = 0;

  const outcomes = await Promise.all(
    tasks.map(({ locale, file }) =>
      limit(async () => {
        try {
          const result = await translateFn(locale, file);
          onProgress?.(++completed, total, locale, file.relativePath);
          return result;
        } catch (err) {
          completed++;
          const error = err instanceof Error ? err.message : String(err);
          return { locale, file: file.relativePath, error };
        }
      })
    )
  );

  const run: TranslationRun = { results: [], failures: [] };
  for (const outcome of outcomes) {
    if ("error" in outcome) run.failures.push(outcome);
    else run.results.push(outcome);
  }
  return run;
};

// ── Local translation (BYOK) ────────────────────────────────────────

const translateFile = async (
  model: LanguageModel,
  locale: string,
  file: ScannedFile
): Promise<TranslationResult> => {
  const { output } = await generateText({
    model,
    output: Output.object({ schema: TranslationSchema }),
    instructions: SYSTEM_PROMPT,
    prompt: buildUserPrompt(locale, file),
  });

  return { locale, file, translated: output.translated };
};

export type TranslateOptions = {
  model: LanguageModel;
  files: ScannedFile[];
  locales: string[];
  concurrency?: number;
  onProgress?: (completed: number, total: number, locale: string, file: string) => void;
};

export const translate = (opts: TranslateOptions): Promise<TranslationRun> =>
  runTranslationJobs({
    ...opts,
    translateFn: (locale, file) => translateFile(opts.model, locale, file),
  });
