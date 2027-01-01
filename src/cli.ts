#!/usr/bin/env bun
import { Command, InvalidArgumentError } from "commander";
import { resolve } from "node:path";
import { scan } from "./scanner.ts";
import { translate } from "./translator.ts";
import { translateRemote } from "./remote.ts";
import { writeResults } from "./writer.ts";
import { resolveModel, type ProviderConfig } from "./provider.ts";
import { resolveLocales, ALL_LOCALES } from "./locales.ts";

const providerKeys = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
};
const hasKeys = () => Object.values(providerKeys).some((key) => process.env[key]?.trim());
const detectProvider = (): ProviderConfig["provider"] => {
  if (process.env.ANTHROPIC_API_KEY?.trim()) return "anthropic";
  if (process.env.OPENAI_API_KEY?.trim()) return "openai";
  return "google";
};

type CliOptions = {
  source: string;
  output: string;
  locales: string;
  provider?: ProviderConfig["provider"];
  model?: string;
  concurrency: number;
  apiUrl?: string;
};

const parseProvider = (value: string): ProviderConfig["provider"] => {
  if (value === "anthropic" || value === "openai" || value === "google") return value;
  throw new InvalidArgumentError("Expected anthropic, openai or google.");
};

const parseConcurrency = (value: string): number => {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new InvalidArgumentError("Expected a positive integer.");
  }
  return count;
};

const parseLocales = (value: string): string => {
  if (resolveLocales(value).some((locale) => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/i.test(locale))) {
    throw new InvalidArgumentError("Expected comma-separated locale tags or 'all'.");
  }
  return value;
};

const HELP_AFTER = `
Examples:
  $ translator-agent -s ./src/messages/en.json -l fr,de,ja
  $ translator-agent -s ./dist -l all
  $ translator-agent -s ./content -l ar,he -p openai

  In your build pipeline:
    "postbuild": "bunx translator-agent -s ./dist -l all -o ./public/locales"

How it works:
  Point at a JSON file → translates the values, outputs translated JSON.
  Point at a directory → clones the entire tree per locale. Translates
  .json, .md, .html files. Copies everything else (CSS, JS, images) as-is.

  Have API keys? Your provider bills you directly.
  No keys? The hosted service requires an x402-compatible wallet
  for USDC payments. The CLI reports payment requests.

Environment:
  ANTHROPIC_API_KEY              Anthropic (default)
  OPENAI_API_KEY                 OpenAI
  GOOGLE_GENERATIVE_AI_API_KEY   Google Gemini

This is not translation — it's transcreation. Your jokes land in
Japanese, your currency formats in euros, your tone adapts to each
culture. The LLM does all the work.
`;

const program = new Command()
  .name("translator-agent")
  .description("Making global-first websites possible.\n\n  Point at your build, get parallel culture-aware translations into any locale.")
  .version("0.1.0")
  .addHelpText("after", HELP_AFTER)
  .requiredOption("-s, --source <path>", "source directory or file to translate")
  .requiredOption("-l, --locales <locales>", 'target locales, comma-separated or "all" for 69 locales (70 languages with English)', parseLocales)
  .option("-o, --output <path>", "output directory", "./translations")
  .option("-p, --provider <name>", "anthropic | openai | google", parseProvider)
  .option("-m, --model <id>", "model override (e.g. claude-sonnet-5-6, gpt-6.1-terra, gemini-helium)")
  .option("-c, --concurrency <n>", "max parallel LLM calls", parseConcurrency, 10)
  .option("--api-url <url>", "force hosted translation at this URL")
  .action(async (opts: CliOptions) => {
    const sourceDir = resolve(opts.source);
    const outputDir = resolve(opts.output);
    const locales = resolveLocales(opts.locales);
    const useRemote = Boolean(opts.apiUrl) || (!opts.provider && !hasKeys());
    const provider = opts.provider ?? detectProvider();
    const key = providerKeys[provider];
    if (!useRemote && !process.env[key]?.trim()) {
      program.error(`Provider ${provider} requires ${key}.`);
    }

    if (opts.locales === "all") {
      console.log(`\n🌍 All languages mode — ${ALL_LOCALES.length} locales`);
    }

    if (useRemote) {
      console.log(`\nUsing hosted service (pay with USDC via x402)`);
    }

    console.log(`\nScanning ${sourceDir}...`);
    const { translatable, static: staticFiles } = await scan(sourceDir);

    if (translatable.length === 0) {
      console.log("No translatable files found.");
      process.exit(0);
    }

    const modeLabel = staticFiles.length > 0 ? "Full site" : "Single file";
    console.log(`${modeLabel} — ${translatable.length} translatable, ${staticFiles.length} static`);
    console.log(`Translating to ${locales.length} locale(s): ${locales.join(", ")}`);

    if (staticFiles.length > 0) {
      console.log(`Static files (CSS, JS, images, etc.) will be copied into each locale dir`);
    }

    const totalTranslations = translatable.length * locales.length;
    console.log(`${totalTranslations} translations, concurrency: ${opts.concurrency}\n`);

    const startTime = performance.now();

    const onProgress = (completed: number, total: number, locale: string, file: string) => {
      const pct = Math.round((completed / total) * 100);
      console.log(`  [${pct}%] ${locale}/${file}`);
    };

    const { results, failures } = useRemote
      ? await translateRemote({
          apiUrl: opts.apiUrl,
          files: translatable,
          locales,
          concurrency: opts.concurrency,
          onProgress,
        })
      : await translate({
          model: resolveModel({
            provider,
            model: opts.model,
          }),
          files: translatable,
          locales,
          concurrency: opts.concurrency,
          onProgress,
        });

    const failedLocales = new Set(failures.map(({ locale }) => locale));
    if (failures.length) {
      process.exitCode = 1;
      console.error(`\n${failures.length} translation(s) failed:`);
      const reported = new Set<string>();
      for (const { locale, file, error } of failures) {
        if (!reported.has(error)) console.error(`  ${locale}/${file}: ${error}`);
        reported.add(error);
      }
    }
    const completeLocales = locales.filter((locale) => !failedLocales.has(locale));
    if (!results.length || !completeLocales.length) return;
    const completeResults = results.filter(({ locale }) => !failedLocales.has(locale));
    const { translated, copied, middleware } = await writeResults(completeResults, staticFiles, outputDir, completeLocales);
    const elapsed = ((performance.now() - startTime) / 1000).toFixed(1);

    console.log(`\nDone in ${elapsed}s`);
    console.log(`  ${translated} files translated`);
    if (copied > 0) {
      console.log(`  ${copied} static files copied`);
    }
    if (middleware) {
      console.log(`  Generated middleware.ts — deploy to Vercel for automatic locale detection`);
    }
    console.log(`  Output: ${outputDir}`);
  });

await program.parseAsync();
