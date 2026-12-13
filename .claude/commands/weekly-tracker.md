---
description: Weekly AI-visibility tracker: add/update a client, manage dashboard logins, run a scrape now, schedule switches, insights (Supabase + Netlify; separate from the ad-hoc skills)
argument-hint: [add <client details> | user add|reset|remove|list | run [slug] | sentiment <slug> | insights <slug> | schedule status|on|off | weekly <slug> on|off | import | list]
---

Manage the **weekly tracker** in `weekly-tracker/` (repo root). It is deliberately separate from the ad-hoc skills (`/adhoc-chatgpt`, `/adhoc-google-ai-overview`): never edit or call `elmo/packages/lib/scripts/run-scrape.ts` from here, and never write tracker data to the local Elmo Postgres.

How it works: client setups (name, domain, prompts, competitors, country) live in the Supabase `clients` table. A GitHub Actions workflow (`.github/workflows/weekly-ai-visibility.yml`) runs every Monday 06:00 UTC, scrapes each active client's prompts (ChatGPT via DataForSEO + optionally the OpenAI API), and stores one timestamped **batch** per client in Supabase. There is ONE dashboard URL (`DASHBOARD_URL`, currently https://ai-visibility-cfc153.netlify.app). Each user signs in with a username + password and sees only their own client's data (enforced in Supabase). The dashboard reads Supabase live, so a new batch shows up straight away.

All commands run from the repo root with Node 24, no install needed. Credentials come from `weekly-tracker/.env` (see `.env.example`). If `.env` is missing or a key is empty, say which one and stop.

The repo is **public**: client JSON files under `weekly-tracker/clients/` are gitignored on purpose. Never commit them, never print service keys, and only show a dashboard password back to the user (it's printed once at creation/reset).

**Prompts and keywords are the user's call.** Never write, pick, reuse or change a client's prompts (or keywords) on your own: not from an old ad-hoc scrape, not drafted from the client's offerings, not "improved". Use only the exact list the user gives, or one they have explicitly approved. If you think a different set would help, propose it and wait for a clear yes before saving. The same goes for `prompt_tags` and the `profile` offerings derived from prompts: confirm them first.

**Citation categories are done by Claude Code, never an API model, and never left "Unclassified".** Every cited domain gets two labels, using the domain-categorising-agent skill's rules (categorisation only, no relevance or priority scoring; the brief is `weekly-tracker/scripts/categorise-instructions.md`): a **site type** from the skill's fixed 16, and a **client category** from that client's own list (`profile.client_categories`). The dashboard charts the client category, because the 16 alone put nearly everything in one bucket for a single-industry client. A domain not categorised yet shows as "Other" until the next categorise step.

User input: $ARGUMENTS

## add — add or update a client

Admins can also do this on `/admin` (+ Add client: form or upload of the client's prompt-library workbook; Edit details on a client page). Both write the same `clients` row. After a client exists, Supabase is the source of truth for prompts: `client.ts upsert` keeps stored prompts unless `--replace-prompts`.

1. Collect in ONE message whatever is missing: **brand name**, **domain**, **prompts** (each ≤ 500 chars; always from the user, see the rule above), **country** (default US). Optional: aliases, competitors (`Name:domain`), language (default `en`), whether to include the OpenAI API comparison (default yes).
   - Country → DataForSEO `location_code`: US 2840, UK 2826, Canada 2124, Australia 2036, India 2356, Germany 2276, France 2250, Spain 2724, Ireland 2372. ChatGPT geo is country-level only (DataForSEO lists all supported countries at `ai_optimization/chat_gpt/llm_scraper/locations`).
   - If the user says to detect competitors from citations: run a one-off `node weekly-tracker/scripts/run-weekly.ts --client <slug>` after saving without competitors, then read the cited/search-result domains for that batch from Supabase, propose the insurers/vendors (exclude media, government, directories), and save again with them.
2. Write `weekly-tracker/clients/<slug>.json` (shape: `weekly-tracker/clients/example.json`). Slug = lowercase-hyphenated brand name. For competitor `aliases`, only add names specific enough not to match ordinary words (e.g. "Progressive Insurance", not "Progressive").
3. Save it: `node weekly-tracker/scripts/client.ts upsert weekly-tracker/clients/<slug>.json`. A new client automatically gets a dashboard login (username = slug, random 16-char password, printed once; only a bcrypt hash is stored). Give the user the URL, username and password, and suggest sending the password separately. Its weekly switch starts **off**.
4. Brand the dashboard: `node weekly-tracker/scripts/brand.ts --client <slug> --dry-run`, then without `--dry-run`. It scrapes the site's icon (stored in Supabase Storage) and colours (stored in `profile.branding`). Download the icon URL it reports and look at it, and tell the user the hex codes picked. If the icon is wrong or the colours look off (or the site blocks scraping), re-run with `--icon <url>` or `--icon-file <path>` (e.g. a square crop of the site's SVG logo when the only icon is tiny) and/or `--primary "#hex" --accent "#hex"`.
5. Client categories: propose 6-10 `profile.client_categories` for the client's industry (each `{ "name", "site_type" }`, site type from the 16 in `categorise-instructions.md`, always ending with `{ "name": "Other", "site_type": "Other" }`), get the user's OK, save with `client.ts upsert`. Without them a client's domains can't be categorised. Trucker Path's list is a good model (carriers vs agencies & brokers vs comparison sites, trade media, government & regulators, associations, platforms, forums).
6. Keywords (optional, only from the user's own keyword research, never AIO/SEO keyword lists): per prompt in `prompt_tags`, `keyword` = primary keyword and `keywords` = all of that prompt's keywords (primary first). Several prompts may share a keyword. The dashboard then shows a Keyword column, a keyword filter and "Visibility by keyword"; without them those stay hidden.
7. Competitor categories: set `profile.competitor_categories` to the client categories whose sites are competitors (e.g. `["Law firms & solicitors"]`, `["Insurance carriers", "Insurance agencies & brokers"]`), tell the user which ones, and save with `client.ts upsert`. Competitor discovery uses them (see `competitors` below).
8. Tell the user the weekly cost: prompts × (~$0.004 ChatGPT + ~$0.01 OpenAI if enabled) + answers × ~$0.003 sentiment, per Monday.

## run — scrape now instead of waiting for Monday

- Preview first: `node weekly-tracker/scripts/run-weekly.ts [--client <slug>] --dry-run` and show the estimated cost. If it's more than ~$1, confirm before spending.
- Run in the cloud (preferred): the Run now button on `/admin` (tracked in `run_requests`), or `gh workflow run weekly-ai-visibility.yml -f client=<slug>` (blank = all; not tracked on `/admin`). Then `gh run watch` or `gh run list --workflow weekly-ai-visibility.yml -L 1`.
- Or run locally: `node weekly-tracker/scripts/run-weekly.ts [--client <slug>]`.
- A manual run creates its own batch; the dashboard compares each batch with the one before it. Avoid several runs in the same week unless the user wants that.

## categorise: citation-domain categories (after every scrape and import)

The cloud workflow does this itself: after each scrape, headless Claude Code (`claude -p`) categorises the new domains (needs the repo secret `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`). After a **local** run or import, or when the workflow warns that it had no credentials, do it here:

1. `node weekly-tracker/scripts/categorise.ts --client <slug> --status` (0 = nothing to do). `--force` with `--export` redoes every domain, e.g. after the client categories change.
2. `node weekly-tracker/scripts/categorise.ts --client <slug> --export` writes `weekly-tracker/exports/<slug>/categories-todo.json`.
3. Categorise every domain yourself, following `weekly-tracker/scripts/categorise-instructions.md` exactly (judge the site, not the page; domain first, title narrows; one of the 16 site types; one of the client's categories, using "Other" only when nothing fits honestly). Write `categories-done.json` next to the to-do file as `{ "<domain>": { "site_type": "...", "category": "..." } }`.
4. `node weekly-tracker/scripts/categorise.ts --client <slug> --save weekly-tracker/exports/<slug>/categories-done.json`. It refuses the whole file if any label isn't valid, so fix and re-save. Confirm `--status` shows 0, and tell the user the split per category.

## competitors: competitors found in the answers (after every categorise step)

The client's own list (`competitors` in the client JSON, shown as **Client-declared**) is never the whole picture. After each scrape, competitors the answers rank or cite are added as **found** competitors (`declared: false` in `clients.competitors`), so every metric and the dashboard's "Who's winning in AI answers" view cover the real field. Same for every client. The cloud workflow does this with headless Claude Code after categorisation; locally, or when the workflow warns:

1. `node weekly-tracker/scripts/competitors.ts --client <slug> --status` (needs `profile.competitor_categories`; without them only ranked-list names are reviewed).
2. `--export` writes `weekly-tracker/exports/<slug>/competitors-todo.json`.
3. Review it yourself following `weekly-tracker/scripts/competitors-instructions.md` (real competitors only, distinctive names/aliases, domains only from the file; every candidate placed or rejected). Write `competitors-done.json` next to it.
4. `--save weekly-tracker/exports/<slug>/competitors-done.json`. It refuses the whole file on any problem; fix and re-save. It then re-checks named/cited for every stored answer (no API cost). Tell the user the top new competitors.

- `client.ts upsert` keeps found competitors and added spellings; the client JSON only holds the declared list. Rejected candidates are remembered in `profile.competitor_review.rejected` and not proposed again (edit that list to reconsider one).
- `--recompute` re-checks stored answers after hand edits to competitors. Found competitors get tone/list-rank sentiment from the next scored batch; re-scoring old batches costs ~$0.003 per answer, so ask first.

## outreach: the outreach list (manual, about once a month)

Every site the answers cite or ChatGPT's searches surface becomes a row in `outreach_sites`. Only **content publishers** (blogs, niche/informational sites, smaller publications that get cited) are outreach targets; government sites, big publishers, platforms, directories, business sites, competitors and the client's own site are not. The team sets statuses on `/admin` (client page → Outreach) and clients see them on the dashboard's Outreach tab. It is **not** part of the weekly scrape: the user runs it by hand about once a month, once Supabase holds the month's citations. With no client named, do every client:

1. `node weekly-tracker/scripts/outreach.ts --refresh [--client <slug>]` (counts, top pages, auto priority; copies reviews other clients already have for the same domain; every client without `--client`). It prints how many sites are left for review per client. `--pending` lists the clients that still have sites to review.
2. For each pending client: `--client <slug> --export` writes `weekly-tracker/exports/<slug>/outreach-todo.json`.
3. Review each site yourself following `weekly-tracker/scripts/outreach-instructions.md` (one kind per site; judge the site, not the page). Write `outreach-done.json` next to it as `{ "<domain>": { "kind": "...", "reason": "one short line" } }`.
4. `--client <slug> --save weekly-tracker/exports/<slug>/outreach-done.json`. It refuses the whole file if a kind isn't valid. Do the clients one after another (later clients reuse earlier reviews), then tell the user per client how many targets there are and the top P1 sites.

- Priority is automatic (P1 cited in 3+ answers, P2 in 1-2, P3 only in searches); the team can override it, and target yes/no, on `/admin`. Refresh and save never touch statuses, notes or overrides.

## sentiment: tone, positioning and list rank (the dashboard's Sentiment tab)

Scored automatically after every scrape (`run-weekly.ts`) and import (`import-adhoc.ts`): one gpt-5.4-mini call per answer (override with the `SENTIMENT_MODEL` env var or repo variable if OpenAI retires it), about $0.003 each, stored in `run_sentiment`. It uses `OPENAI_SENTIMENT_API_KEY`, falling back to `OPENAI_API_KEY`.

- Re-score or backfill: `node weekly-tracker/scripts/sentiment.ts --client <slug> [--all] [--force] [--dry-run]` (latest batch by default; `--all` = every batch not yet scored; `--force` re-scores). One batch: `--batch <uuid>`. Dry-run first and confirm if it's more than about $1.
- Extra positioning labels for a client's vertical go in `profile.sentiment_labels` in its JSON (e.g. "Placement-focused", "Fast claims"), then `client.ts upsert`. Re-score with `--all --force` so the new labels apply to past weeks too.
- List rank is the brand's position in the answer's ranked list ("#2 of 6"). Quotes are verbatim, and quotes not found in the answer are dropped. Sources are the links cited next to each claim.

## insights — weekly analysis with aeo-data-analysis → dashboard

Run after Monday's batch lands (check with `gh run list --workflow weekly-ai-visibility.yml -L 1`).

1. Export: `node weekly-tracker/scripts/export-batch.ts --client <slug>` (use `--weeks 6` when a trend is wanted). It writes `weekly-tracker/exports/<slug>/<date>/` with `-DataForSEO.csv`, `-OpenAI.csv`, `-Fan-Out.csv` (the skill's three input sheets, plus `run_date`, `brandCited`, `competitorsCited`) and `-context.json` (client profile, offerings, prompt tags, competitors, batch ids, previous weeks' metric snapshots).
2. Invoke the `aeo-data-analysis` skill on those files. Pre-fill its intake from `context.json` → `client.profile` / `competitors` / `prompt_tags` and ask the user to confirm in one line (the skill requires asking every run). If the profile is empty or the user changes an answer, update `weekly-tracker/clients/<slug>.json` (`profile`, `prompt_tags`) and re-run `client.ts upsert` so next week starts from it.
   - `brandMentioned` here = name in the answer prose; `brandCited` = the client's domain among sources. Use them as the skill's "named" and "cited".
   - Use `previous_snapshots` as the skill's Snapshots for trend tabs; compare like-for-like prompts only.
3. Besides the workbook, write `weekly-tracker/exports/<slug>/<date>/insights.json` (don't put `domain_categories` or `category_order` in it; categories come from the categorise step, so run that first) in the shape documented at the top of `weekly-tracker/scripts/save-insights.ts`. Every number must come from the same computed data as the workbook (never estimated). `batch_id` / `previous_batch_id` come from `context.json`. Same style rules as the skill: no em/en dashes, no tool names, client-ready wording.
4. Save: `node weekly-tracker/scripts/save-insights.ts --client <slug> --file <insights.json>` (add `--draft` if the user wants to review before it shows on the dashboard; re-run without `--draft` to publish).
5. Report the headline, the top actions, and the workbook path.

## schedule: the Monday auto-scrape, with two switches (to control API cost)

1. **Global (owner only):** `settings.weekly_scrape_enabled` in Supabase. Unless it is on, the Monday run exits before any API call. Clients can't change it. Change it only when the user explicitly asks.
2. **Per client:** `clients.active`. **Clients flip their own** from the dashboard ("Weekly updates" in the top bar; each flip is logged in `weekly_toggle_log`). You can also flip one with `client.ts weekly <slug> on|off`. New clients start off.

Global off always wins: a client who switched on sees "On · paused by your account team", their choice is kept, and they're included from the first Monday after the global switch goes on. Extra runs from `/admin` (Run now, or a one-off time; Supabase starts the workflow for that client) and manual `run --client <slug>` ignore both switches. `node weekly-tracker/scripts/client.ts runner status` shows whether Supabase can start GitHub runs (token set, dispatcher on, recent requests).

- `schedule status`: `node weekly-tracker/scripts/client.ts global status` shows the global state, which clients are switched on (waiting, if global is off), the cost per Monday and the latest toggles. Also run `gh workflow list --repo product-punk/ai-scraping` to confirm the workflow exists.
- `schedule on` / `schedule off`: `node weekly-tracker/scripts/client.ts global on|off`. Show `global status` (who's waiting and the weekly cost) before turning it on.
- `weekly <slug> on|off`: `node weekly-tracker/scripts/client.ts weekly <slug> on|off`.

## import: load an existing ad-hoc scrape as a dated batch

`node weekly-tracker/scripts/import-adhoc.ts --client <slug> --csv elmo/scrapes/<file>.csv --date YYYY-MM-DD [--dry-run]` reads the ad-hoc CSV and its `-search-results.csv` (read-only) and creates one batch on that date, recomputing named and cited with the tracker's rules. Check the run date with the user (file dates can mislead). Don't import the same file twice: it would count as a second week.

## users: dashboard logins (one URL, each user sees only their client)

- `user add <client-slug> <username> [password]`: another login for a client (e.g. `scaler-marketing`). Usernames are lowercase, 3-64 chars, `a-z 0-9 . _ -`. Omitting the password generates one, printed once.
- `user reset <username> [password]`: new password, and signs that user out everywhere.
- `user remove <username>`: deletes the login and its sessions. Confirm with the user first.
- `user list [client-slug]`: logins with last sign-in and lock state.
- Run each as `node weekly-tracker/scripts/client.ts user …`. 5 wrong passwords lock a username for 15 minutes (it clears by itself; `user reset` also clears it). Sessions last 12 hours.

## list / weekly

- `node weekly-tracker/scripts/client.ts list` — all clients, active state, dashboard links.
- `node weekly-tracker/scripts/client.ts weekly <slug> on|off` (also `pause`/`resume`): switched-off clients are skipped on Mondays; history and dashboard are kept.

## Schema changes

Before editing data with SQL (or changing the schema), read `weekly-tracker/docs/supabase-schema.md`: never assign a whole jsonb column, merge with `||` or `jsonb_set`, run its section 5 checks before commit, and keep it updated with every migration.

Schema lives in `weekly-tracker/supabase/migrations/` (Supabase project `ai-visibility-tracker`, ref `mwqpyqkfwszrwwbuonxr`, already linked). Change it only by adding a new migration file, and only when the user asks for a schema change. Then, from `weekly-tracker/`, with `SUPABASE_DB_PASSWORD` exported from `.env`:

```bash
supabase db push --remote --dry-run   # check the target says ai-visibility-tracker
supabase db push --remote --yes
```

Always pass `--remote`: CLI v3 otherwise targets a local stack, and another project's local Supabase runs on this machine. There's no global `supabase` binary; use `/Users/mridulkathuria/Documents/dev/report-a-badmash/node_modules/.bin/supabase` (or install one).
