#!/usr/bin/env bun
import { Command, InvalidArgumentError } from "commander";
import { resolve } from "node:path";
import { generateBriefs } from "./briefs.ts";
import { scan } from "./scanner.ts";
import { translate } from "./translator.ts";
import { translateRemote } from "./remote.ts";
import { writeResults } from "./writer.ts";
import { detectProvider, providerSchema, resolveModel, type ProviderConfig } from "./provider.ts";
import { resolveLocales, ALL_LOCALES } from "./locales.ts";

import {
  hasKeys,
  jsonText,
  projectOptions,
  providerKeys,
  railSchema,
  startMcpServer,
  translateSummary,
} from "./mcp.ts";
import { buildProject, quoteProject, verifyProject, type TranslationMode } from "./pipeline.ts";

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
  const parsed = providerSchema.safeParse(value);
  if (!parsed.success) throw new InvalidArgumentError(`Expected ${providerSchema.options.join(" | ")}.`);
  return parsed.data;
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
  $ translator-agent quote -s ./dist -l fr,de,ja --json
  $ translator-agent translate -s ./dist -l fr,de,ja --max-spend 1
  $ translator-agent verify -s ./dist
  $ translator-agent build -s ./dist -o ./translations --middleware
  $ translator-agent mcp

Legacy one-step translation:
  $ translator-agent -s ./src/messages/en.json -l fr,de,ja
  $ translator-agent -s ./dist -l all

Environment:
  AI_GATEWAY_API_KEY             Vercel AI Gateway (checked first)
  ANTHROPIC_API_KEY              Anthropic
  OPENAI_API_KEY                 OpenAI
  GOOGLE_GENERATIVE_AI_API_KEY   Google Gemini
`;

const program = new Command()
  .name("translator-agent")
  .enablePositionalOptions()
  .description(
    "Making global-first websites possible.\n\n  Point at your build, get parallel culture-aware translations into any locale."
  )
  .version("0.1.0")
  .addHelpText("after", HELP_AFTER)
  .option("-s, --source <path>", "source directory or file to translate")
  .option(
    "-l, --locales <locales>",
    'target locales, comma-separated or "all" for 69 locales (70 languages with English)',
    parseLocales
  )
  .option("-o, --output <path>", "output directory", "./translations")
  .option("-p, --provider <name>", providerSchema.options.join(" | "), parseProvider)
  .option("-m, --model <id>", "model override (e.g. openai/gpt-6.2-sol for Gateway)")
  .option("-c, --concurrency <n>", "max parallel LLM calls", parseConcurrency, 10)
  .option("--api-url <url>", "force hosted translation at this URL")
  .action(async (opts: CliOptions) => {
    if (!opts.source) program.error("Required option '-s, --source <path>' not specified.");
    if (!opts.locales) program.error("Required option '-l, --locales <locales>' not specified.");
    const sourceDir = resolve(opts.source);
    const outputDir = resolve(opts.output);
    const locales = resolveLocales(opts.locales);
    const useRemote = Boolean(opts.apiUrl) || (!opts.provider && !hasKeys());
    const provider = opts.provider ?? detectProvider() ?? "google";
    const key = providerKeys[provider];
    if (!useRemote && !process.env[key]?.trim()) {
      program.error(`Provider ${provider} requires ${key}.`);
    }

    if (opts.locales === "all") {
      console.log(`\n🌍 All languages mode: ${ALL_LOCALES.length} locales`);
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
    console.log(`${modeLabel}: ${translatable.length} translatable, ${staticFiles.length} static`);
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
    const { translated, copied, middleware } = await writeResults(
      completeResults,
      staticFiles,
      outputDir,
      completeLocales
    );
    const elapsed = ((performance.now() - startTime) / 1000).toFixed(1);

    console.log(`\nDone in ${elapsed}s`);
    console.log(`  ${translated} files translated`);
    if (copied > 0) {
      console.log(`  ${copied} static files copied`);
    }
    if (middleware) {
      console.log(`  Generated middleware.ts: deploy to Vercel for automatic locale detection`);
    }
    console.log(`  Output: ${outputDir}`);
  });

type ProjectFlags = {
  source: string;
  catalog?: string;
  locales?: string;
  json?: boolean;
  refresh?: boolean;
};

function projectCommand(name: string, description: string, requireLocales = false) {
  const command = program
    .command(name)
    .description(description)
    .requiredOption("-s, --source <path>", "source directory or file")
    .option("--catalog <dir>", "catalog root (default: .translator beside source files)")
    .option("--json", "print machine-readable JSON");
  const locales = "-l, --locales <locales>";
  const help = 'comma-separated locale tags or "all"';
  return requireLocales
    ? command
        .requiredOption(locales, help, parseLocales)
        .option("--refresh", "ignore cached machine translations")
    : command.option(locales, help, parseLocales);
}

function project(flags: ProjectFlags) {
  return projectOptions({ ...flags, catalogDir: flags.catalog });
}

projectCommand("brief", "Generate and independently audit locale briefs", true)
  .option("--sample <path...>", "additional sample sources")
  .option("--sample-source <path...>", "additional sample sources")
  .option("-p, --provider <name>", providerSchema.options.join(" | "), parseProvider)
  .option("-m, --model <id>", "draft model")
  .option("--review-model <id>", "independent audit model")
  .option("-c, --concurrency <n>", "parallel locale audits", parseConcurrency, 4)
  .action(
    async (
      flags: ProjectFlags &
        Partial<ProviderConfig> & {
          reviewModel?: string;
          concurrency: number;
          sample?: string[];
          sampleSource?: string[];
        }
    ) => {
      const result = await generateBriefs({
        ...project(flags),
        provider: flags.provider,
        model: flags.model,
        reviewModel: flags.reviewModel,
        concurrency: flags.concurrency,
        sample: [...(flags.sample ?? []), ...(flags.sampleSource ?? [])],
      });
      const failures = Object.entries(result.failed);
      if (failures.length) process.exitCode = 1;
      console.log(
        flags.json
          ? jsonText(result)
          : [
              `${result.generated.length} generated, ${result.skipped.length} skipped in ${result.briefsDir}`,
              ...(result.unaudited.length
                ? [`Unresolved address policy: ${result.unaudited.join(", ")}`]
                : []),
              ...failures.map(([locale, message]) => `${locale}: ${message}`),
            ].join("; ")
      );
    }
  );

projectCommand("quote", "Price uncached segments without translating", true).action(
  async (flags: ProjectFlags) => {
    const result = await quoteProject(project(flags));
    console.log(
      flags.json
        ? jsonText(result)
        : `${result.hits} hits, ${result.misses} misses, ${result.missWords}/${result.totalWords} word-locales to translate: $${result.costUsd}`
    );
  }
);

type TranslateFlags = ProjectFlags &
  Omit<CliOptions, "output" | "locales"> & {
    rail?: TranslationMode;
    dryRun?: boolean;
    maxSpend?: string;
    mockLlm?: boolean;
    allowReview?: boolean;
    review?: boolean;
    reviewModel?: string;
  };

projectCommand("translate", "Translate cache misses and save catalogs", true)
  .option("--rail <mode>", railSchema.options.join(" | "), (value) => {
    const parsed = railSchema.safeParse(value);
    if (!parsed.success) throw new InvalidArgumentError(`Expected ${railSchema.options.join(" | ")}.`);
    return parsed.data;
  })
  .option("--api-url <url>", "send batches to this API")
  .option("-p, --provider <name>", providerSchema.options.join(" | "), parseProvider)
  .option("-m, --model <id>", "model override")
  .option("-c, --concurrency <n>", "max parallel LLM calls", parseConcurrency, 4)
  .option("--dry-run", "plan without writes, calls or spending")
  .option("--max-spend <usd>", "reject quotes above this USD amount")
  .option("--mock-llm", "use the local mock model")
  .option("--no-review", "skip native copy-editor review")
  .option("--review-model <id>", "BYOK native copy-editor model")
  .option("--allow-review", "exit successfully even when translations need review")
  .action(async (flags: TranslateFlags) => {
    const { rail, provider, model, concurrency, apiUrl, dryRun, mockLlm, maxSpend } = flags;
    const result = await translateSummary({
      ...project(flags),
      rail,
      provider,
      model,
      concurrency,
      apiUrl,
      dryRun,
      mockLlm: Boolean(mockLlm),
      maxSpendUsd: maxSpend,
      review: flags.review === false ? false : undefined,
      reviewModel: flags.reviewModel,
    });
    if (Object.keys(result.localeErrors).length || (result.needsReview > 0 && !flags.allowReview))
      process.exitCode = 1;
    console.log(
      flags.json
        ? jsonText(result)
        : [
            `${result.quote.hits} hits, ${result.quote.misses} misses, quote $${result.quote.costUsd}`,
            `${result.calls} calls, ${result.translated} translated, ${result.needsReview} need review`,
            `${result.revised} revised, ${result.broken} broken, ${result.unresolved} unresolved, ${result.briefErrors} brief errors`,
            ...Object.entries(result.localeErrors).map(([locale, message]) => `${locale}: ${message}`),
            `${result.unreviewed} unreviewed, spent $${result.spentUsd}`,
            ...(result.reviewError ? [`review error: ${result.reviewError}`] : []),
            ...result.warnings,
          ].join("; ")
    );
  });

projectCommand("build", "Render catalogs offline into a dedicated output directory")
  .option("-o, --output <path>", "output directory", "./translations")
  .option("--middleware", "generate locale detection middleware")
  .option("--allow-incomplete", "allow a build without any catalogs")
  .action(
    async (flags: ProjectFlags & { output: string; middleware?: boolean; allowIncomplete?: boolean }) => {
      const result = await buildProject({
        ...project(flags),
        outputDir: flags.output,
        generateMiddleware: flags.middleware,
        allowIncomplete: Boolean(flags.allowIncomplete),
      });
      console.log(
        flags.json
          ? jsonText(result)
          : `${result.translated} files translated, ${result.copied} copied to ${result.outputDir}`
      );
    }
  );

projectCommand("verify", "Check catalogs against the source and fail on QA errors").action(
  async (flags: ProjectFlags) => {
    const result = await verifyProject(project(flags));
    if (!result.ok) process.exitCode = 1;
    console.log(
      flags.json
        ? jsonText(result)
        : [
            `${result.passed} passed, ${result.failed} failed, ${result.stale} stale, ${result.needsReview} need review`,
            ...result.errors,
            ...result.warnings,
          ].join("\n")
    );
  }
);

program
  .command("mcp")
  .description("Start the MCP server on stdio")
  .action(async () => {
    await startMcpServer();
  });

try {
  await program.parseAsync();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
