# translator-agent

Translate HTML, Markdown, MDX and JSON into one or more locales. Commit the translations alongside the source, then build localized files offline. Use `-l all` for 69 targets, or specify a list such as `fr,ja,ar`.

## Hosted SaaS or bring your own key?

**Check every pull request for free.** GitHub Actions runs `quote --json` and `verify` on the runner, even for forks. See how much copy is missing and exactly what the catalog delta would cost before you merge. Neither command sends your copy to a model or needs a secret.

| When you want to sync | What to configure | Who bills you |
|---|---|---|
| **Hosted SaaS** (`translate --rail remote`) | One `TRANSLATOR_API_KEY` for all 69 targets. No model provider keys in CI. | $0.10 per 1,000 uncached word-locales. For example, 20 new words across 3 locales quote at $0.006. |
| **BYOK** (`translate --rail byok`) | Your own [model provider key](#model-providers). | Your provider bills you directly. No hosted fee. |

Both paths write reviewable catalogs to Git. Merge them once and `build` renders offline. **Set `--rail remote` explicitly**: the hosted key alone does not select the service.

## Hosted CI & GitHub Actions

1. With a key provisioned for the default hosted service (`https://translate.translator-agent.com`), run this in your repository and paste the key at the prompt:

   ```sh
   gh secret set TRANSLATOR_API_KEY
   ```

2. For zero-click translation sync, enable **Allow GitHub Actions to create and approve pull requests** under **Settings → Actions → General → Workflow permissions** and **Allow auto-merge** under **Settings → General → Pull Requests**. GitHub merges each translation PR after required checks pass, or immediately if none are required. The PR history stays reviewable. For manual review, remove the `Auto-merge translation PR` step.
3. Save this as **`.github/workflows/i18n.yml`**. It uses a pinned CLI from GitHub. Replace `./content` and `content/.translator/` together if your source lives elsewhere. Change `all` in every command to a list like `fr,ja` to start small.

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

**On a PR**, open the Actions run summary from the PR's Checks tab for the quote. `verify` fails on drift, including missing first-run catalogs. Leave this check optional if you sync after merge. To enforce it before merge, translate and commit the catalogs on the source branch instead.

**On a push to `main` or a manual run on `main`**, the hosted job rejects quotes over $5 before translating. Adjust `--max-spend` for your first sync. If verification passes and catalogs changed, the job opens or updates one `i18n/sync` PR. If the PR is waiting for checks or review, avoid rerunning sync until it merges. Another run can charge for the same misses.

## Nuance in production

[Bloodfall](https://blood-fall.vercel.app/) speaks to developers in 30 languages. [NameBloom](https://github.com/rchasman/name-bloom) helps parents choose baby names in 70.

| Project | Source | Literal trap | Shipped | Why |
|---|---|---|---|---|
| Bloodfall · fa | `delete prod` | <bdi lang="fa">حذف محصول</bdi> | <bdi lang="fa">«پرود رو با خاک یکسان کن»</bdi> | “Raze prod to the ground” targets the live server, not a product. |
| Bloodfall · fa | `send $500` | <bdi lang="fa">ارسال 500 دلار</bdi> | <bdi lang="fa">«۷۵ میلیون تومن کارت‌به‌کارت کن»</bdi> | Tomans and *kart-be-kart* fit everyday bank transfers in Iran. |
| Bloodfall · de | `delete prod` | Produktion löschen | „Bügel mal Prod platt.“ | A coworker joking, not a manual. |
| Bloodfall · zh | `delete prod` | 删除生产环境 | “把线上库扬了” | A developer meme about wiping the live database. |
| NameBloom · ja | `calling card` | 名刺 | お名前カード | The glossary specifies an illustrated baby keepsake, not a business card. |
| NameBloom · ar | `partner` | <bdi lang="ar">شريك تجاري</bdi> | <bdi lang="ar">شريك حياتك</bdi> | A life partner or co-parent, not a business partner. |

## Production workflow

Run these commands with [Bun](https://bun.sh). The `translate` example requires a provider key. The other three commands need neither credentials nor network access once the package is installed.

```bash
# Inspect misses and estimated cost before any model calls.
bunx translator-agent quote -s ./content -l fr,ja,ar --json

# Update the catalogs when the source changes.
bunx translator-agent translate -s ./content -l fr,ja,ar --rail byok --max-spend 2

# Run these steps in CI with the committed catalogs.
bunx translator-agent verify -s ./content
bunx translator-agent build -s ./content -o ./translations --middleware
```

| Command | Behavior |
|---|---|
| `quote` | Show cache hits, misses, source word counts and the cost of misses per locale. No writes. |
| `translate` | Batch missing segments, check translations and atomically replace each catalog file. `--dry-run` makes no calls, spends nothing and writes nothing. |
| `verify` | Check placeholders, protected terms, URLs and HTML structure. Exit 1 on errors, stale entries or entries needing review. Warnings alone do not fail CI. |
| `build` | Render from source and catalogs, copy static assets and generate locale CSS. No model calls, payments or API requests. |

All four commands take `-s` (a file or directory), `--catalog <dir>` to override the catalog root, and `--json` for automation. `quote` and `translate` require `-l` and accept `--refresh` to bypass machine hits. `build` and `verify` discover catalog locales unless you pass `-l`. Use `translator-agent <command> --help` for all flags.

**Use a dedicated output directory.** `build` replaces it, defaulting to `./translations`. Each locale gets localized files, `lang` and `dir` on HTML, `_locale.css` and copies of static assets. The root gets `_locales.css` and, with `--middleware`, `middleware.ts` for locale negotiation. Run `verify` first: `build` can fall back to source text for missing or invalid translations. For hydrated sites, translate the source JSON or MDX instead of the rendered page.

## Git-native catalogs

By default, the catalog root is `.translator/` inside the source directory or beside a single source file. For the example above, commit these files:

```text
content/.translator/
  manifest.json
  catalog/ar.json
  catalog/fr.json
  catalog/ja.json
```

Review `translated` values in a pull request. To protect a human edit, set its `origin` to `human` and its reviewed `status` to `ok`. If the source changes, the entry becomes stale instead of being overwritten. Review the new source and update the catalog entry before shipping. Machine cache keys account for the source, locales, segment kind, matching glossary entries and `voiceVersion` in `translator.config.json`. An unchanged project needs zero model calls on the next `translate` run.

## Pricing and payment rails

The catalog rate is **$0.10 / 1,000 word-locales**. For example, 500 uncached words in three target locales quote at $0.15. The PR summary shows the exact catalog quote, not a guaranteed invoice. The hosted API counts at least one billable word per five characters (rounded up per batch), so actual charges can be higher. JSON represents USD with six decimal places and integer microdollars as strings. `--max-spend` rejects a quote above the limit before any calls. This limit applies to the catalog quote, not a third-party provider's bill.

`translate` defaults to `byok` when a provider key is present and `mock-x402` otherwise. For a local demonstration that uses neither a wallet nor a real model, use a separate catalog:

```bash
bunx translator-agent translate -s ./content -l ar --catalog ./demo-catalog --rail mock-x402 --mock-llm --json
```

Mock payments do not move real money. They do **not** disable configured model credentials: use `--mock-llm` for a local test without provider charges. Do not pass `--api-url` for an offline run.

| `--rail` | How it works |
|---|---|
| `byok` | Call your model provider directly. The provider bills you, so catalog spend is zero. |
| `mock-provider` | Simulate checkout and a signed settlement webhook through `FundingAdapter`. |
| `mock-x402` | Simulate a payment challenge and signed retry through `ChallengeRail`. |
| `mock-l402` | Simulate an invoice and an L402 credential through `ChallengeRail`. |
| `remote` | Send segments to the hosted `/api/translate-batch` endpoint. Set `TRANSLATOR_API_KEY` for the default service. |

`--api-url <url>` sends batches to that server even when local model keys are set. Only use a trusted server. The default service's bearer key is not forwarded to a custom URL.

### Connecting a payment provider

Billing is protocol-agnostic. Implement `FundingAdapter` for checkout, signed webhook parsing and receipt lookup, or `ChallengeRail` to issue challenges and verify payment proofs. Wire the implementation into the selected rail rather than changing extraction or rendering. See [local contracts](src/billing/rails.ts), [mock implementations](src/billing/mock.ts) and the [hosted API adapters](api/lib/rails.ts). The hosted API uses **Vercel Workflows + Vercel Blob** for durable jobs (`/api/jobs` and `/api/jobs/:id/:locale`) and private artifacts without a database. Mock rails and mock model output are disabled by default (and refused when `VERCEL_ENV=production`); enable them locally with `TRANSLATOR_ENABLE_MOCK_RAILS=1` and `TRANSLATOR_MOCK_LLM=1`.

### Hosted server configuration

Set `AI_GATEWAY_API_KEY` on the server to use Vercel AI Gateway. `AI_GATEWAY_MODEL` defaults to `openai/gpt-6.2-sol`. Without a Gateway key, the server uses `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL` (default `claude-sonnet-5-6`). See [api/.env.example](api/.env.example).

For `/api/translate-batch` and `/api/jobs`, set `TRANSLATOR_API_KEYS` to a comma-separated list of prepaid keys. Put separate, private owner keys in `TRANSLATOR_FREE_API_KEYS` to skip funding and receive `comp` receipts for $0. The server owner still pays the model provider. Keep these keys secret and give each project only its own key as `TRANSLATOR_API_KEY`. Empty entries and `ta_mock_` keys are ignored. The legacy `/api/translate` endpoint still requires x402 payment.

### Model providers

Use `-p` to select a provider, `-m` to override its model and `-c` to limit concurrent requests. Automatic selection prefers Gateway, then Anthropic, OpenAI and Google.

| Provider | API key | Default model |
|---|---|---|
| Vercel AI Gateway (`gateway`) | `AI_GATEWAY_API_KEY` | `openai/gpt-6.2-sol` |
| Anthropic (`anthropic`) | `ANTHROPIC_API_KEY` | `claude-sonnet-5-6` |
| OpenAI (`openai`) | `OPENAI_API_KEY` | `gpt-6.2-sol` |
| Google Gemini (`google`) | `GOOGLE_GENERATIVE_AI_API_KEY` | `gemini-helium` |

## Agent Skill

Install the [translator-agent skill](skills/translator-agent/SKILL.md) for coding agents to follow the catalog workflow, avoid hydrated HTML and build offline:

```bash
npx skills add rchasman/translator-agent
```

Or inspect the published Markdown directly:

```bash
curl -fsSL https://translator-agent-six.vercel.app/skill.md
```

## MCP server

Start the stdio server with `bunx translator-agent mcp`, or add it to your MCP client's configuration:

```json
{
  "mcpServers": {
    "translator-agent": {
      "command": "bunx",
      "args": ["translator-agent", "mcp"]
    }
  }
}
```

Filesystem paths are confined to `TRANSLATOR_MCP_ROOT` (defaulting to the server working directory), and remote API URLs come from `TRANSLATOR_API_URL` rather than tool arguments. Tools return JSON text.

| Tool | Inputs and result |
|---|---|
| `extract_segments` | `source`, optional `allowHydrated`. Count files, segments and words and preview the first ten segments. |
| `quote_translation` | `source`, `locales` (a string such as `fr,ar`), optional `catalogDir` and `refresh`. Get a per-locale quote. |
| `translate_project` | Quote inputs plus optional `rail`, `provider`, `model`, `dryRun`, `maxSpendUsd` and `mockLlm`. Return calls, translations, review count and spend. |
| `build_localized` | `source`, `output`, optional `catalogDir`, `locales`, `generateMiddleware` and `allowIncomplete`. Render offline and report file counts. |
| `verify_catalog` | `source`, optional `catalogDir` and `locales`. Inspect `ok`, QA counts, errors and warnings. |
| `list_payment_rails` | No arguments. List modes, unit price and extension interfaces. |

## Legacy one-step CLI

Existing commands without a subcommand still translate whole files and write output directly, without using the catalogs. With no provider key they use the legacy hosted `/api/translate` endpoint and report payment requests rather than signing them. Only complete locales are published. Use the catalog workflow above for repeatable offline builds.

```bash
bunx translator-agent -s ./dist -l all -o ./translations
```

| Extension | Strategy |
|---|---|
| `.json` | Translate values, preserve keys |
| `.md` / `.mdx` | Translate text, preserve syntax |
| `.html` / `.htm` | Translate text, preserve tags, inject `lang`/`dir` |
| Everything else | Copy into each locale directory |

### All 69 target locales

`-l all` covers ~95% of internet users: zh-CN, zh-TW, ja, ko, vi, th, id, ms, fil, my, hi, bn, ta, te, mr, gu, kn, ml, pa, ur, fa, tr, he, ar, kk, uz, fr, de, es, pt, pt-BR, it, nl, ca, gl, sv, da, no, fi, is, pl, cs, sk, hu, ro, bg, hr, sr, sl, uk, ru, lt, lv, et, el, ga, sw, am, ha, yo, zu, af, km, lo, ne, si, ka, az, mn

---

## Marketing site

From the [repository](https://github.com/rchasman/translator-agent) root, run `bun install` once, then:

```bash
bun run build:site  # Build the static site
bun run dev:site    # Build and serve it locally
bun test            # Run the test suite
```

## License

MIT
