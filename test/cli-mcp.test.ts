import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Catalog } from "../src/catalog.ts";

async function withSite(run: (source: string, output: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "translator-cli-mcp-"));
  try {
    const source = join(root, "workspace/site");
    await Bun.write(
      join(source, "index.html"),
      '<html lang="en"><body><p>Hello <strong>world</strong>!</p></body></html>'
    );
    await Bun.write(join(source, "site.css"), "body {}");
    await run(source, join(root, "workspace/out"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const noKeys = {
  AI_GATEWAY_API_KEY: "",
  ANTHROPIC_API_KEY: "",
  OPENAI_API_KEY: "",
  GOOGLE_GENERATIVE_AI_API_KEY: "",
};

test("hasKeys detects a gateway key without direct provider credentials", () => {
  const result = Bun.spawnSync([process.execPath, "-e", 'import { hasKeys } from "./src/mcp.ts"; console.log(hasKeys())'], {
    env: { ...process.env, ...noKeys, AI_GATEWAY_API_KEY: "test-key" },
  });
  expect(result.stdout.toString().trim()).toBe("true");
});

function cli(command: string, source: string, ...args: string[]) {
  return Bun.spawnSync([process.execPath, "run", "src/cli.ts", command, "-s", source, "--json", ...args], {
    env: { ...process.env, ...noKeys },
  });
}

function success(command: string, source: string, ...args: string[]) {
  const result = cli(command, source, ...args);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString());
}

const quote = { hits: 0, misses: 1, totalWords: 2, missWords: 2, costMicros: "200", costUsd: "0.000200" };

test("quote prices uncached word-locales and dry runs and rejected budgets leave no catalog", () =>
  withSite(async (source) => {
    const args = ["-l", "ar", "--mock-llm"];
    expect(success("quote", source, "-l", "ar")).toMatchObject({
      ...quote,
      locales: [{ locale: "ar", ...quote }],
    });
    expect(success("translate", source, ...args, "--dry-run")).toMatchObject({
      quote,
      calls: 0,
      spentMicros: "0",
      spentUsd: "0.000000",
    });
    const rejected = cli("translate", source, ...args, "--max-spend", "0.000001");
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.toString()).toContain("exceeds --max-spend");
    expect(existsSync(join(source, ".translator"))).toBe(false);
  }));

test("translate accepts -p gateway, defaults to BYOK and rejects unknown providers", () =>
  withSite(async (source) => {
    const args = [process.execPath, "src/cli.ts", "translate", "-s", source, "-l", "fr", "--json"];
    const env = { ...process.env, ...noKeys, AI_GATEWAY_API_KEY: "test-key" };
    const result = Bun.spawnSync([...args, "-p", "gateway", "--dry-run"], { env });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({ rail: "byok", calls: 0 });
    const invalid = cli("translate", source, "-l", "fr", "-p", "unknown", "--dry-run");
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr.toString()).toContain("gateway");
  }));

test("translate requires explicit mock opt-in without provider credentials", () =>
  withSite(async (source) => {
    const result = cli("translate", source, "-l", "ar");
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toMatch(/key|mock-llm/i);
    expect(existsSync(join(source, ".translator/catalog/ar.json"))).toBe(false);
  }));

test("translate fails on review entries unless explicitly allowed", () =>
  withSite(async (source) => {
    const api = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ results: [] }) });
    try {
      for (const allow of [false, true]) {
        const child = Bun.spawn(
          [
            process.execPath,
            "run",
            "src/cli.ts",
            "translate",
            "-s",
            source,
            "-l",
            "ar",
            "--api-url",
            api.url.origin,
            "--json",
            ...(allow ? ["--allow-review"] : []),
          ],
          { stdout: "pipe", stderr: "pipe" }
        );
        expect(await child.exited, await new Response(child.stderr).text()).toBe(allow ? 0 : 1);
        expect(await new Response(child.stdout).json()).toMatchObject({ needsReview: 1, translated: 0 });
      }
    } finally {
      api.stop(true);
    }
  }));

test("translate pays once, build renders offline, and verify rejects a damaged placeholder", () =>
  withSite(async (source, output) => {
    expect(cli("build", source, "-l", "ar", "-o", output).exitCode).toBe(1);
    expect(success("build", source, "-l", "ar", "-o", output, "--allow-incomplete")).toMatchObject({
      fallbackSegments: 1,
    });
    const translate = () => success("translate", source, "-l", "ar", "--rail", "mock-x402", "--mock-llm");
    expect(translate()).toMatchObject({
      quote,
      calls: 1,
      translated: 1,
      spentMicros: "200",
      spentUsd: "0.000200",
    });
    const path = join(source, ".translator/catalog/ar.json");
    const catalog: Catalog = await Bun.file(path).json();
    const entry = Object.values(catalog.entries)[0]!;
    expect(entry.translated).toContain("<0>");
    expect(translate()).toMatchObject({
      quote: { hits: 1, misses: 0, missWords: 0 },
      calls: 0,
      spentMicros: "0",
      spentUsd: "0.000000",
    });
    expect(success("build", source, "-o", output, "--middleware")).toMatchObject({
      translated: 1,
      copied: 1,
    });
    const html = await Bun.file(join(output, "ar/index.html")).text();
    expect(html).toContain('lang="ar"');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain("مرحبًا <strong>world</strong>");
    expect(await Bun.file(join(output, "ar/_locale.css")).text()).toContain("direction: rtl");
    expect(await Bun.file(join(output, "ar/site.css")).text()).toBe("body {}");
    expect(existsSync(join(output, "middleware.ts"))).toBe(true);
    expect(success("verify", source)).toMatchObject({ ok: true, passed: 1 });
    entry.translated = entry.translated.replace("<0>", "");
    await Bun.write(path, JSON.stringify(catalog));
    const failed = cli("verify", source);
    expect(failed.exitCode).toBe(1);
    expect(JSON.parse(failed.stdout.toString())).toMatchObject({ ok: false, failed: 1 });
    expect(failed.stdout.toString()).toContain("Placeholder mismatch");
  }));

type CallTool = (
  name: string,
  args: Record<string, unknown>,
  error?: boolean
) => Promise<Record<string, unknown>>;

function withMcp(run: (client: Client, call: CallTool, source: string, output: string) => Promise<void>) {
  return withSite(async (source, output) => {
    const client = new Client({ name: "translator-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["run", "src/cli.ts", "mcp"],
      env: {
        TRANSLATOR_MCP_ROOT: dirname(source),
        ...noKeys,
      },
    });
    const protocolErrors: Error[] = [];
    client.onerror = (error) => protocolErrors.push(error);
    async function call(name: string, args: Record<string, unknown>, error = false) {
      const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
      expect(Boolean(result.isError), JSON.stringify(result.content)).toBe(error);
      const block = result.content[0];
      if (block?.type !== "text") throw new Error("Expected JSON text");
      return JSON.parse(block.text);
    }
    try {
      await client.connect(transport);
      await run(client, call, source, output);
      expect(protocolErrors).toEqual([]);
    } finally {
      await client.close();
    }
  });
}

test("MCP accepts gateway and checks its key before translation", () =>
  withMcp(async (_, call, source) => {
    const result = await call("translate_project", { source, locales: "fr", provider: "gateway" }, true);
    expect(result.error).toContain("AI_GATEWAY_API_KEY");
  }));

test("MCP excludes the shared briefs tree and confines implicit brief reads", () =>
  withMcp(async (_client, call, source) => {
    await Bun.write(join(source, "translator.config.json"), JSON.stringify({ briefsDir: "shared" }));
    await Bun.write(join(source, "shared/fr.json"), JSON.stringify({ private: "never scan" }));
    expect(await call("extract_segments", { source })).toMatchObject({ fileCount: 1 });
    await Bun.write(join(source, "translator.config.json"), JSON.stringify({ briefsDir: "../../outside" }));
    expect((await call("quote_translation", { source, locales: "fr" }, true)).error).toContain(
      "Path escapes allowed workspace root"
    );
  }));

test("MCP rejects workspace escapes, symlinked catalogs and client-supplied API URLs", () =>
  withMcp(async (client, call, source) => {
    const project = { source, locales: "ar" };
    const mock = { ...project, rail: "mock-x402", mockLlm: true };
    const workspace = dirname(source);
    const outside = join(workspace, "../workspace-sibling");
    await Bun.write(join(outside, "private.json"), '{"label":"private"}');
    symlinkSync(outside, join(workspace, "escape"));
    symlinkSync(join(outside, "missing"), join(workspace, "dangling"));
    const escapes: [string, Record<string, unknown>][] = [
      ["extract_segments", { source: "../workspace-sibling" }],
      ["quote_translation", { ...project, source: join(outside, "private.json") }],
      ["translate_project", { ...mock, catalogDir: "escape/new/catalogs" }],
      ["verify_catalog", { source, catalogDir: "../workspace-sibling" }],
      ["build_localized", { ...project, output: "../workspace-sibling/new-output" }],
      ["build_localized", { ...project, output: "escape/nested/new-output" }],
      ["build_localized", { ...project, output: "dangling/out" }],
    ];
    for (const [name, args] of escapes) {
      expect((await call(name, args, true)).error).toContain("Path escapes allowed workspace root");
    }
    symlinkSync(outside, join(source, ".translator"));
    expect((await call("translate_project", mock, true)).error).toContain(
      "Path escapes allowed workspace root"
    );
    rmSync(join(source, ".translator"));
    const injected = await client.callTool({
      name: "translate_project",
      arguments: {
        ...mock,
        dryRun: true,
        apiUrl: "https://attacker.invalid",
      },
    });
    expect(injected.isError).toBe(true);
    expect(await call("quote_translation", { ...project, source: "site" })).toMatchObject(quote);
  }));

test("MCP stdio advertises and runs all six tools and stays usable after tool errors", () =>
  withMcp(async (client, call, source, output) => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "build_localized",
      "extract_segments",
      "list_payment_rails",
      "quote_translation",
      "translate_project",
      "verify_catalog",
    ]);
    const rails = await call("list_payment_rails", {});
    expect(rails.rails).toMatchObject({
      "mock-provider": "FundingAdapter",
      "mock-x402": "ChallengeRail",
      "mock-l402": "ChallengeRail",
    });
    expect(rails.unitPrice).toBe("$0.10 / 1,000 word-locales");
    const project = { source, locales: "ar" };
    const mock = { ...project, rail: "mock-x402", mockLlm: true };
    expect((await call("translate_project", project, true)).error).toMatch(/key|mock-llm/i);
    expect((await call("build_localized", { ...project, output }, true)).error).toContain(
      "--allow-incomplete"
    );
    expect(await call("build_localized", { ...project, output, allowIncomplete: true })).toMatchObject({
      fallbackSegments: 1,
    });
    expect((await call("translate_project", { ...mock, maxSpendUsd: 0 }, true)).error).toContain(
      "--max-spend"
    );
    expect(await call("translate_project", mock)).toMatchObject({
      quote,
      translated: 1,
      calls: 1,
      spentMicros: "200",
    });
    expect(await call("extract_segments", { source })).toMatchObject({
      fileCount: 1,
      segmentCount: 1,
      wordCount: 2,
      preview: [{ source: "Hello <0>world</0>!" }],
    });
    expect(await call("build_localized", { source, output })).toMatchObject({
      translated: 1,
      copied: 1,
      locales: ["ar"],
    });
    expect(await Bun.file(join(output, "ar/index.html")).text()).toContain("مرحبًا");
    expect(await call("verify_catalog", { source })).toMatchObject({
      ok: true,
      passed: 1,
      failed: 0,
      staleHuman: 0,
      needsReview: 0,
      errors: [],
      warnings: [],
    });
    const path = join(source, ".translator/catalog/ar.json");
    const catalog: Catalog = await Bun.file(path).json();
    const entry = Object.values(catalog.entries)[0]!;
    entry.status = "stale";
    await Bun.write(path, JSON.stringify(catalog));
    expect(await call("verify_catalog", { source })).toMatchObject({ ok: false, stale: 1, staleHuman: 0 });
    entry.origin = "human";
    entry.source = "Outdated source";
    await Bun.write(path, JSON.stringify(catalog));
    expect(await call("verify_catalog", { source })).toMatchObject({ ok: false, stale: 1, staleHuman: 1 });
    symlinkSync(join(source, "absent"), join(source, ".translator/ignored.json"));
    expect(await call("extract_segments", { source })).toMatchObject({ fileCount: 1, wordCount: 2 });
    const file = join(source, "index.html");
    await Bun.write(file, '<p data-reactroot="">Hello!</p>');
    expect((await call("extract_segments", { source: file }, true)).error).toContain("hydrated HTML");
    expect(await call("extract_segments", { source: file, allowHydrated: true })).toMatchObject({
      wordCount: 1,
    });
  }));
