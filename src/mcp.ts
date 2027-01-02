import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { extractDocument } from "./adapters/index.ts";
import { countWords, type Segment } from "./ir.ts";
import { resolveLocales } from "./locales.ts";
import {
  buildProject,
  quoteProject,
  translateProject,
  verifyProject,
  type ProjectOptions,
  type TranslateProjectOptions,
} from "./pipeline.ts";
import { detectProvider, providerSchema } from "./provider.ts";
import { scan } from "./scanner.ts";

export const railSchema = z.enum(["byok", "mock-provider", "mock-x402", "mock-l402", "remote"]);
export { providerKeys } from "./provider.ts";
export const hasKeys = () => detectProvider() !== undefined;

export function jsonText(data: unknown) {
  return JSON.stringify(data, (_, value) => (typeof value === "bigint" ? String(value) : value));
}

export function projectOptions(input: {
  source: string;
  locales?: string;
  catalogDir?: string;
  refresh?: boolean;
}) {
  return {
    sourceDir: input.source,
    locales: input.locales === undefined ? undefined : resolveLocales(input.locales),
    catalogDir: input.catalogDir,
    refresh: input.refresh,
  };
}

export async function translateSummary({
  rail,
  ...options
}: Omit<TranslateProjectOptions, "mode"> & {
  rail?: TranslateProjectOptions["mode"];
}) {
  const mode = rail ?? (hasKeys() ? "byok" : "mock-x402");
  const { plan, ...summary } = await translateProject({ ...options, mode });
  return { rail: mode, ...summary };
}

async function extractSegments(source: string, allowHydrated?: boolean) {
  const preview: Pick<Segment, "id" | "file" | "kind" | "source">[] = [];
  let fileCount = 0,
    segmentCount = 0,
    wordCount = 0;
  async function collect(path: string) {
    const file = (await scan(path)).translatable[0];
    if (!file) return;
    fileCount++;
    const relativePath = relative(source, path) || file.relativePath;
    const doc = extractDocument({ ...file, relativePath }, { allowHydrated });
    for (const segment of doc.segments) {
      segmentCount++;
      wordCount += countWords(segment.source);
      if (preview.length < 10) {
        const { id, file, kind, source } = segment;
        preview.push({ id, file, kind, source });
      }
    }
  }
  // Skip generated and hidden trees before reading their contents, like the catalog pipeline.
  async function walk(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    if (dir !== source && entries.some((entry) => entry.name === ".translator-build" && entry.isFile()))
      return;
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith(".") || ["node_modules", "translator.config.json"].includes(entry.name))
        continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /\.(?:mdx?|html?|json)$/.test(entry.name)) await collect(path);
    }
  }
  if ((await stat(source)).isFile()) await collect(source);
  else await walk(source);
  return { fileCount, segmentCount, wordCount, preview };
}

async function verifyCatalog(options: ProjectOptions & { catalogDir: string }) {
  const result = await verifyProject(options);
  if (!result.stale) return { ...result, staleHuman: 0 };
  // The QA stale total also includes machine entries with outdated keys.
  let locales = options.locales;
  if (!locales) {
    locales = (await readdir(join(options.catalogDir, "catalog")))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5));
  }
  const quote = await quoteProject({ ...options, locales });
  return { ...result, staleHuman: quote.locales.reduce((n, item) => n + item.staleHuman, 0) };
}

async function respond(run: () => unknown): Promise<CallToolResult> {
  try {
    const result = await run();
    return { content: [{ type: "text", text: jsonText(result) }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: "text", text: jsonText({ error: message }) }] };
  }
}

// Resolve existing ancestors before appending any not-yet-created output or catalog directories.
function canonicalPath(path: string): string {
  let ancestor = path;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error("Path escapes allowed workspace root");
    ancestor = parent;
  }
  try {
    return resolve(realpathSync(ancestor), relative(ancestor, path));
  } catch {
    // A dangling or cyclic link is not a safe parent for a future write.
    throw new Error("Path escapes allowed workspace root");
  }
}

export function createTranslatorMcpServer() {
  const allowedRoot = canonicalPath(resolve(process.env.TRANSLATOR_MCP_ROOT || process.cwd()));
  const prefix = allowedRoot.endsWith(sep) ? allowedRoot : allowedRoot + sep;
  function resolveConfinedPath(inputPath: string): string {
    const path = canonicalPath(resolve(allowedRoot, inputPath));
    if (path !== allowedRoot && !path.startsWith(prefix))
      throw new Error("Path escapes allowed workspace root");
    return path;
  }

  function confinedProject(input: Parameters<typeof projectOptions>[0]) {
    const source = resolveConfinedPath(input.source);
    const root = statSync(source).isFile() ? dirname(source) : source;
    const catalogDir = resolveConfinedPath(input.catalogDir ?? join(root, ".translator"));
    // The pipeline opens these implicit paths directly, including when discovering locales.
    resolveConfinedPath(join(root, "translator.config.json"));
    const catalogs = resolveConfinedPath(join(catalogDir, "catalog"));
    if (lstatSync(catalogs, { throwIfNoEntry: false })) {
      for (const file of readdirSync(catalogs, { withFileTypes: true })) {
        if (file.isSymbolicLink() && file.name.endsWith(".json"))
          resolveConfinedPath(join(catalogs, file.name));
      }
    }
    return { ...projectOptions(input), sourceDir: source, catalogDir };
  }
  const server = new McpServer({ name: "translator-agent", version: "0.1.0" });
  const path = z.string().min(1);
  const locales = z.string().min(1).describe('Comma-separated target locales or "all"');
  const project = { source: path, catalogDir: path.optional(), locales: locales.optional() };
  const targets = { ...project, locales, refresh: z.boolean().optional() };

  server.registerTool(
    "extract_segments",
    {
      description: "Count source files, segments and words and preview the first ten segments.",
      inputSchema: { source: path, allowHydrated: z.boolean().optional() },
    },
    ({ source, allowHydrated }) => respond(() => extractSegments(resolveConfinedPath(source), allowHydrated))
  );

  server.registerTool(
    "quote_translation",
    {
      description: "Price cache misses by locale without making calls or writing files.",
      inputSchema: targets,
    },
    (input) => respond(() => quoteProject(confinedProject(input)))
  );

  server.registerTool(
    "translate_project",
    {
      description:
        "Translate missing segments and write catalogs. Use dryRun for a preview or maxSpendUsd to cap the quote.",
      inputSchema: z.strictObject({
        ...targets,
        rail: railSchema.optional(),
        provider: providerSchema.optional(),
        model: z.string().min(1).optional(),
        review: z.boolean().optional(),
        reviewModel: z.string().min(1).max(120).optional(),
        dryRun: z.boolean().optional(),
        maxSpendUsd: z.number().nonnegative().optional(),
        mockLlm: z.boolean().optional(),
      }),
    },
    (input) =>
      respond(() =>
        translateSummary({
          ...confinedProject(input),
          rail: input.rail,
          provider: input.provider,
          model: input.model,
          review: input.review,
          reviewModel: input.reviewModel,
          dryRun: input.dryRun,
          maxSpendUsd: input.maxSpendUsd,
          mockLlm: Boolean(input.mockLlm),
        })
      )
  );

  server.registerTool(
    "build_localized",
    {
      description: "Replace a dedicated output directory with localized files and assets offline.",
      inputSchema: {
        ...project,
        output: path,
        generateMiddleware: z.boolean().optional(),
        allowIncomplete: z.boolean().optional(),
      },
    },
    (input) =>
      respond(() =>
        buildProject({
          ...confinedProject(input),
          outputDir: resolveConfinedPath(input.output),
          allowIncomplete: Boolean(input.allowIncomplete),
          generateMiddleware: input.generateMiddleware,
        })
      )
  );

  server.registerTool(
    "verify_catalog",
    {
      description: "Check catalogs for QA errors, stale translations and entries needing review.",
      inputSchema: project,
    },
    (input) => respond(() => verifyCatalog(confinedProject(input)))
  );

  server.registerTool(
    "list_payment_rails",
    {
      description: "List available payment modes, pricing and extension interfaces.",
      inputSchema: {},
    },
    () =>
      respond(() => ({
        rails: {
          "mock-provider": "FundingAdapter",
          "mock-x402": "ChallengeRail",
          "mock-l402": "ChallengeRail",
          byok: "Direct provider billing",
          remote: "Hosted batch API",
        },
        unitPrice: "$0.10 / 1,000 word-locales",
        extensions:
          "Implement FundingAdapter for checkout and webhooks or ChallengeRail for payment challenges. The hosted API uses Vercel Workflows + Vercel Blob, no database required.",
      }))
  );
  return server;
}

export async function startMcpServer() {
  await createTranslatorMcpServer().connect(new StdioServerTransport());
}
