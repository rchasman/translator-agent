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

## Voice, glossary & nuance QA

Before `translate`, set `voice`, `formality`, `doNotTranslate` and a per-locale `glossary` in `translator.config.json`. Bloodfall (30 languages) uses blunt, brutalist systems language. NameBloom (70 languages) uses a warm, understated luxury voice for parents choosing baby names:

```json
{
  "voice": "Warm, refined and personal. A calling card is an illustrated baby keepsake.",
  "formality": "Address expectant parents as a couple, conversationally.",
  "doNotTranslate": ["NameBloom"],
  "glossary": {
    "calling card": { "ja": "お名前カード" },
    "partner": { "ar": "شريك حياتك" }
  }
}
```

Reject `名刺` (business card) and business partners where the reader expects a spouse or co-parent. Bump `voiceVersion` when the voice changes. Keep the provider defaults (`claude-sonnet-5-6`, `gpt-6.2-sol`, `gemini-helium`) for marketing copy. Mini models can turn “delete prod” into `حذف محصول` (“delete product”) and leave an illustrative `$500` untouched.

Audit key locales before release:

1. **Domain:** Check slang and false friends against the product. `prod` means the live server.
2. **Money:** Adapt example amounts and payment idioms: `70만 원 송금해`, Persian *kart-be-kart*, `75,000円振り込んで`. Preserve actual prices.
3. **Address:** Check gender and inclusive couple wording in Hebrew, Arabic, French and German. Stick to `du` or `Sie` throughout.
4. **Cadence:** Read display headlines aloud. Rewrite stiff literal commands to fit the voice and line breaks.
5. **Dialect:** Choose deliberately: neutral pan-Arabic or Gulf slang, Hong Kong Cantonese or Mandarin.

Export dynamic JavaScript and iOS strings to translatable JSON alongside static HTML. Require 100% source-key parity per locale. Check self-referencing canonical URLs, `hreflang`, `sitemap.xml`, `robots.txt` and `llms.txt` in the final site.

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

## Hosted CI & GitHub Actions

Set the hosted key with `gh secret set TRANSLATOR_API_KEY`. Save this workflow as `.github/workflows/i18n.yml`. Adjust `./content` and `content/.translator/` together. Confirm the $5 spending cap before running on `main`. Leave the PR drift check optional if you sync after merge.

For zero-click translation sync, enable **Allow GitHub Actions to create and approve pull requests** under **Settings → Actions → General → Workflow permissions** and **Allow auto-merge** under **Settings → General → Pull Requests**. GitHub merges each translation PR after required checks pass, or immediately if none are required. The PR history stays reviewable. For manual review, remove the `Auto-merge translation PR` step.

```yaml
name: i18n
on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
env:
  CLI: github:rchasman/translator-agent#70787f939477630229e60889d1f909af967bfd3a

jobs:
  check:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - uses: oven-sh/setup-bun@v2
      - name: Show translation drift and catalog quote
        shell: bash
        run: |
          bunx --package "$CLI" translator-agent quote -s ./content -l all --json |
            jq -r '"### Translation delta\n\(.misses) missing segments across locales · \(.missWords) word-locales · $\(.costUsd) quoted"' >> "$GITHUB_STEP_SUMMARY"
      - name: Check for missing, stale or invalid translations
        run: bunx --package "$CLI" translator-agent verify -s ./content -l all

  sync:
    if: github.event_name != 'pull_request' && github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    concurrency: i18n-sync
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
        with:
          ref: main
      - uses: oven-sh/setup-bun@v2
      - name: Translate only uncached segments
        env:
          TRANSLATOR_API_KEY: ${{ secrets.TRANSLATOR_API_KEY }}
        run: bunx --package "$CLI" translator-agent translate -s ./content -l all --rail remote --max-spend 5
      - run: bunx --package "$CLI" translator-agent verify -s ./content -l all
      - uses: peter-evans/create-pull-request@v7
        id: cpr
        with:
          branch: i18n/sync
          base: main
          add-paths: content/.translator/
          title: Sync translation catalogs
          commit-message: Sync translation catalogs
      - name: Auto-merge translation PR
        if: steps.cpr.outputs.pull-request-url != ''
        env:
          GH_TOKEN: ${{ github.token }}
          PR_URL: ${{ steps.cpr.outputs.pull-request-url }}
        run: |
          gh pr merge "$PR_URL" --auto --merge --delete-branch \
            || gh pr merge "$PR_URL" --merge --delete-branch
```

## MCP over stdio

In Claude Code, Codex, Cursor or fx, set `TRANSLATOR_MCP_ROOT` to the allowed workspace (default: server working directory) and launch `bunx translator-agent mcp`. Keep all paths inside that root.

Use `extract_segments` to preview inputs, `list_payment_rails` to inspect billing, then `quote_translation` and `translate_project` with approved limits. Require `verify_catalog` to return `ok: true` before calling `build_localized`.
