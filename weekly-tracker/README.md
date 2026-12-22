# Weekly AI-visibility tracker

Every Monday, scrape each client's prompts in ChatGPT (via DataForSEO, country-targeted) and optionally the OpenAI API, store the results in Supabase with timestamps, and show them on a per-client Netlify dashboard that compares each week with the previous one.

This is separate from the ad-hoc skills (`/adhoc-chatgpt`, `/adhoc-google-ai-overview`), which keep writing to the local Elmo Postgres and Excel files. Day-to-day use goes through the `/weekly-tracker` command.

```mermaid
flowchart LR
    GH["GitHub Actions<br/>Mon 06:00 UTC"] --> S1
    AD["/admin extra run<br/>(now or at a set time)"] -->|"Supabase → workflow_dispatch"| S1["run-weekly.ts<br/>scrape + sentiment"]
    S1 --> S2["categorise.ts<br/>Claude Code"]
    S2 --> S3["competitors.ts<br/>Claude Code"]
    S1 & S2 & S3 --> DB[(Supabase)]
    DB --> UI["Netlify dashboard<br/>username + password"]
```

## One-time setup

1. **Supabase schema.** Run these from `weekly-tracker/`:
   ```bash
   supabase login
   supabase link --project-ref <project-ref>
   supabase db push --remote   # applies supabase/migrations/* (--remote: CLI v3 defaults to a local stack)
   ```
2. **Local env.** Copy `.env.example` to `.env` and fill it in.
3. **Add a client.**
   ```bash
   node scripts/client.ts upsert clients/<slug>.json
   ```
   This creates the client's first dashboard login and prints its username and password once.
4. **GitHub secrets.** In repo Settings → Secrets → Actions, add `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` and `OPENAI_API_KEY`.
5. **Runner token (for extra runs from `/admin`).** Supabase starts the GitHub workflow for one client. Create a fine-grained GitHub token for this repo only with **Actions: read and write**, then `node scripts/client.ts runner token` (asks for the token, checks it with GitHub, stores it in Supabase Vault). Check with `node scripts/client.ts runner status`.
6. **Netlify.** Import the repo and set the base directory to `weekly-tracker`. Build settings come from `netlify.toml`. Set the env vars `SUPABASE_URL` and `SUPABASE_ANON_KEY` (the publishable/anon key).

## Data model

- `clients` holds the setup: prompts, competitors, country, weekly on/off switch (`active`), branding. `competitors` holds both the **client-declared** list (from the client JSON) and competitors **found in the answers** (`declared: false`), see below.
- `dashboard_users` / `dashboard_sessions`: logins (bcrypt) tied to one client each, and 12-hour sessions (stored hashed).
- `batches` has one row per scrape of one client, such as each Monday. The dashboard compares the latest batch with the one before it.
- `runs` has one row per prompt × engine. It stores `brand_mentioned` (the name appears in the answer text), `brand_cited` (the client's site is a source), the competitor equivalents, and the full answer.
- `citations` and `search_results` hold sources and fan-out pages per run.
- `run_sentiment` has one row per answer, written by `scripts/sentiment.ts` (gpt-5.4-mini; `SENTIMENT_MODEL` overrides it) right after each scrape or import. For every tracked brand the answer names, it stores the tone (positive, neutral or negative), per-aspect tones, positioning labels (a core set plus `clients.profile.sentiment_labels`), verbatim quotes with the sources cited next to them, and short phrases. It also stores the brand's rank when the answer is a ranked list. The dashboard's Sentiment tab reads it.
- `clients.prompt_tags` holds per-prompt tags: intent, offering, location, product and, when the client has keyword research, `keyword` (primary) and `keywords` (all). Several prompts can track one keyword; the dashboard groups them in the Prompts table and adds a keyword filter and "Visibility by keyword".
- `insights` has one row per analysed batch, written by the `aeo-data-analysis` skill through `/weekly-tracker insights <slug>`. It stores a headline, summary, metrics, findings, actions, competitor notes and outreach targets. `clients.profile` and `clients.prompt_tags` hold the skill's setup answers (business type, offerings, brand colours, each prompt's offering and intent) so the weekly analysis only asks you to confirm them.

- Citation categories live in `clients.profile`: `client_categories` (the client's own list, each under one of the domain-categorising-agent's fixed 16 site types), `domain_categories` (domain → client category), `domain_site_types` (domain → site type) and `category_order`. They are assigned by Claude Code, never an API model: headless `claude -p` in the workflow right after each scrape (repo secret `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`), or `/weekly-tracker categorise <slug>` locally. Brief: `scripts/categorise-instructions.md`. Uncategorised domains show as "Other", never "Unclassified".

- Outreach (manual, about monthly, not part of the weekly scrape): `/weekly-tracker outreach` runs `scripts/outreach.ts`, which rebuilds `outreach_sites` (every cited or surfaced site, its pages, counts and auto priority) and Claude Code reviews new sites; each domain is reviewed once across clients. Only content publishers are targets. The team sets statuses on `/admin`; clients see them on the dashboard's Outreach tab. Table: [`docs/supabase-schema.md`](docs/supabase-schema.md) ("Outreach").
- Competitor discovery: after categorisation, Claude Code reviews brands in the answers' ranked lists and cited domains in the client's `profile.competitor_categories`, and `scripts/competitors.ts` adds the real competitors as found ones and re-checks every stored answer. All metrics count every competitor; the dashboard tags declared ones and ranks everyone by **AI presence** (average of named, cited and top-3 list rates). Full logic and diagrams: [`docs/competitor-discovery.md`](docs/competitor-discovery.md).

Weekly loop: GitHub Actions scrapes on Monday, categorises new citation domains and finds new competitors, then you run `/weekly-tracker insights <slug>`, which exports, analyses, saves to Supabase, and updates the dashboard.

Every table, column and JSON field, which ones the dashboard reads, and safe SQL recipes for editing without breaking it: [`docs/supabase-schema.md`](docs/supabase-schema.md). Read it before running SQL by hand.

The tables are locked with row-level security. The browser can only call `dashboard_login`, `dashboard_logout`, `client_dashboard(session)` and `client_run_detail(session, run_id)`. Data comes back only for the signed-in user's client. Five wrong passwords lock a username for 15 minutes.

## Design

Dashboard look and per-client theming rules (brand colour, logo, layout, metric definitions): [`DESIGN.md`](DESIGN.md).

Commands also cover `scripts/brand.ts` (scrape a client's icon and colours) and `client.ts user add|reset|remove|list` (dashboard logins).

## Notes

- Weekly switches: the global master switch is `settings.weekly_scrape_enabled` (owner only, `client.ts global on|off|status`). Each client's own switch is `clients.active`, which clients flip from the dashboard (logged in `weekly_toggle_log`). Monday runs need both; global off always wins. Extra runs from `/admin` ignore both switches.
- Client JSON files are gitignored because this repo is public. Supabase is the source of truth.
- Admin page (`/admin/`): add a client (fill the form or upload the client's prompt-library workbook or any sheet with a Prompt column), set up its Google AI Overview keywords, upload its logo, edit its details, add/remove/restore prompts (typed or from a sheet), and start an extra run now or at a set time when a client asks. The Monday scrape is unchanged. How extra runs are started and tracked: [`docs/supabase-schema.md`](docs/supabase-schema.md) ("Extra runs started from /admin"). How a sheet is read (which tab and column, why rows are left out): `dashboard/admin/sheet.js`, tested with `node --test scripts/sheet.test.mjs`.
- GitHub turns off scheduled workflows in public repos after 60 days with no commits. If that happens, re-enable the workflow in the Actions tab.
- Free Supabase projects pause after a week of inactivity. The weekly write normally keeps the project active.
