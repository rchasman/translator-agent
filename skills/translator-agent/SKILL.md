---
name: translator-agent
description: Culture-aware AI transcreation for websites, docs, and i18n catalogs across 70 languages via CLI or MCP. Use when localizing HTML, JSON, or Markdown/MDX builds, quoting word-locale costs, verifying placeholders and RTL/CJK/Indic typography, or running offline deterministic localized builds.
---

# translator-agent

Transcreate for the reader, not word for word. Adapt idioms, humor, currency examples and cultural register. Preserve product facts, actual prices, protected terms, placeholders and links. Check RTL direction, CJK line breaks and Indic glyph spacing in the rendered result.

## Choose inputs and credentials

- Use static HTML, JSON or Markdown/MDX. Never translate hydrated React, Next.js or Astro HTML output. Locate its source messages or Markdown/MDX instead.
- No translator-agent signup is needed. For local BYOK, export `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GOOGLE_GENERATIVE_AI_API_KEY`. The provider bills model usage. Never print or commit keys.
- Without a model key, use `--rail remote` with `TRANSLATOR_API_KEY` for the hosted API. For HTTP 402 pay-per-use, use a payment-enabled server and authorized client. Confirm the cost before sending a payment proof.
- For a no-write preview, append `--dry-run` to `translate`. For a simulated local demo, append `--rail mock-x402 --mock-llm --catalog ./demo-catalog` instead. Keep mock entries out of production catalogs, even if they pass structural checks.

## Production workflow

Use Bun. Substitute the real source and target locales throughout. Keep catalogs in version control outside disposable build trees if needed, using the same `--catalog` path for all four steps.

1. Estimate uncached words and word-locale costs for free. Get approval for the spend. `--max-spend` caps the quote, not a model provider's bill.

   ```sh
   bunx translator-agent quote -s ./dist -l ja,ar,de
   ```

2. Transcreate only missing or changed segments. Review `.translator/catalog/<locale>.json` under the source. Mark human edits with `origin: "human"` and `status: "ok"`. Incremental runs preserve them. Reconcile stale edits against the changed source.

   ```sh
   bunx translator-agent translate -s ./dist -l ja,ar,de --max-spend 5
   ```

3. Run deterministic QA gates for placeholders, protected terms, URLs and HTML structure. Resolve failures and review flags before committing the manifest and catalogs.

   ```sh
   bunx translator-agent verify -s ./dist
   ```

4. In CI/CD, preinstall the pinned CLI before going offline. Verify and build from the same source and committed catalogs. Never run translation during deployment. Rendering is free, offline and deterministic. Use a dedicated output directory: `build` refuses to replace nonempty output without `.translator-build`.

   ```sh
   bunx translator-agent build -s ./dist -o ./out
   ```

## MCP over stdio

In Claude Code, Codex, Cursor or fx, set `TRANSLATOR_MCP_ROOT` to the allowed workspace (default: server working directory) and launch `bunx translator-agent mcp`. Keep all paths inside that root.

Use `extract_segments` to preview inputs, `list_payment_rails` to inspect billing, then `quote_translation` and `translate_project` with approved limits. Require `verify_catalog` to return `ok: true` before calling `build_localized`.
