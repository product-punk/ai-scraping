# Supabase schema: what the dashboard needs, and how to edit it safely

Project `ai-visibility-tracker`. The schema lives in `supabase/migrations/` (the source of
truth for DDL). This file explains every table and column, the JSON shapes inside the `jsonb`
columns, which fields each dashboard tab depends on, and SQL recipes that edit data without
breaking the dashboard.

**The live dashboard and the local one read the same database.** Every SQL edit is live for
clients the moment it commits.

## 0. Rules before you run any SQL

1. **Prefer the scripts.** They validate before writing:
   `client.ts upsert` (setup, prompts, keywords, declared competitors),
   `categorise.ts --save` (citation categories), `competitors.ts --save` / `--recompute`
   (found competitors), `brand.ts` (logo, colours), `save-insights.ts` (insights).
   Use SQL for small fixes only.
2. **Never assign a whole `jsonb` column.** `set profile = '{...}'`, `set competitors = '[...]'`
   or `set prompt_tags = '{...}'` replaces everything in it: the logo, colours, citation
   categories, found competitors and keywords disappear. Merge with `||`, change one path with
   `jsonb_set`, remove one key with `-` (recipes in section 4).
3. **`||` is shallow.** `profile || '{"branding":{"primary":"#000"}}'` replaces the whole
   `branding` object (the logo URL goes). For a nested value use
   `jsonb_set(profile, '{branding,primary}', '"#000"')`.
4. **Names and prompt text are join keys.** A competitor's `name` is stored in
   `runs.competitors_mentioned/_cited` and `run_sentiment.brands[].name`. A prompt's exact text
   is the key of `prompt_tags` and is stored in every `runs.prompt`. Renaming either one
   splits history (recipes 4.6 and 4.7).
5. **Arrays must stay arrays, never `null`.** The dashboard calls `.includes()`, `.map()` and
   `.length` on them. Columns are `not null default '{}'`/`'[]'`, so a `null` write errors.
   Inside `jsonb`, nothing stops you, so check with section 5.
6. **Domains are stored bare:** lowercase, no `https://`, no `www.`, no path
   (`example.ie`). Category maps use the registrable domain
   (`baseDomain()`: `news.bbc.co.uk` → `bbc.co.uk`).
7. **Deleting cascades.** Deleting a client removes everything for it. Deleting a batch removes
   its runs, citations, search results, sentiment and insights.
8. **A new `profile` key is invisible to the dashboard** until the `client_dashboard` function
   returns it, which needs a new migration (section 1).
9. Wrap edits in `begin; ... commit;`, check the result with section 5 before `commit`, and use
   `rollback;` if anything looks wrong.

## 1. How the dashboard reads data

The browser never reads tables. Every table has row-level security on and no grants to `anon`.
The page calls security-definer functions:

| Function | Called by | Returns |
|---|---|---|
| `dashboard_login(username, password)` / `dashboard_logout(session)` | login screen | session token / ok |
| `client_dashboard(session)` | every page load | the whole payload below |
| `client_run_detail(session, run_id)` | prompt row click | answer `text_content`, `web_queries`, `search_results` |
| `client_set_weekly(session, enabled)` | account menu | the client's weekly switch |
| `admin_*` | `/admin/` page | overview, switches, password resets; add/edit a client with its first login (`admin_save_client`, every field of `clients/<slug>.json`); per client (`admin_client`): prompts (`admin_prompts`), Run now (`admin_request_run`), one-off runs (`admin_save_schedule`, `admin_delete_schedule`) |

`client_dashboard(session)` payload. These are the only client fields the dashboard can see:

```
client: name, domain, competitors, location_code, prompts, prompt_tags,
        offerings          ← profile.offerings
        branding           ← profile.branding
        domain_categories  ← profile.domain_categories
        category_order     ← profile.category_order
        domain_site_types  ← profile.domain_site_types
        weekly: { enabled ← clients.active, global ← settings.weekly_scrape_enabled,
                  next_run ← earliest enabled weekly run_schedules.next_run_at }
batches:   last 52 batches (id, trigger, started_at, runs_expected, runs_failed)
runs:      id, batch_id, prompt, provider, model_version, brand_mentioned, brand_cited,
           competitors_mentioned, competitors_cited, created_at   (no answer text)
citations: run_id, position, domain, url, title
fanout:    run_id, domain, url          ← search_results
sentiment: run_id, is_list, list_entries, brands   ← run_sentiment
insights:  published rows for those batches
```

Every other `profile` key (`notes`, `business_type`, `competitor_categories`, `aio_keywords`, …)
is used by scripts only.

## 2. Tables and columns

Legend for **Dashboard**: ● read directly, ○ used by scripts only, – internal.

### `clients`: one row per client (setup)

| Column | Type | Default | Written by | Dashboard | Notes |
|---|---|---|---|---|---|
| `id` | uuid PK | random | insert | – | everything references it |
| `slug` | text unique | | `client.ts upsert` | – | `hartley-lane`; upsert key |
| `name` | text | | upsert | ● | the client's brand name; also matched in answers |
| `domain` | text | | upsert | ● | bare domain (rule 6) |
| `aliases` | text[] | `{}` | upsert | ○ | other spellings the scraper matches (`Hartley Lane & Co`) |
| `competitors` | jsonb array | `[]` | upsert (declared), `competitors.ts` (found) | ● | shape in 3.1 |
| `prompts` | text[] | `{}` | `/admin` (`admin_prompts`), first upsert | ● | active prompts, exact text; order = table order. After the first upsert Supabase is the source of truth: `upsert` keeps them unless `--replace-prompts` |
| `archived_prompts` | text[] | `{}` | `/admin` | – | removed prompts: not scraped, past answers stay; Restore moves one back |
| `prompt_tags` | jsonb object | `{}` | upsert (merged per prompt), `/admin` (form, workbook upload, keyword) | ● | keyed by exact prompt text, shape in 3.3 |
| `location_code` | integer | 2840 | upsert | ● | DataForSEO country (2372 Ireland, 2356 India, 2840 US) |
| `language_code` | text | `en` | upsert | ○ | |
| `include_openai` | boolean | true | upsert | ○ | also scrape the OpenAI API |
| `active` | boolean | false | dashboard menu, `client.ts weekly`, admin | ● (`weekly.enabled`) | the client's weekly switch |
| `profile` | jsonb object | `{}` | upsert (merge), `brand.ts`, `categorise.ts`, `competitors.ts` | ● partly | shape in 3.2 |
| `created_at` / `updated_at` | timestamptz | now() | | – | set `updated_at = now()` on manual edits |

### `batches`: one scrape of all of a client's prompts

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `client_id` | uuid → clients (cascade) | |
| `trigger` | text | `scheduled`, `manual`, `import` |
| `started_at` | timestamptz | **the date the dashboard shows and sorts by**; the latest 52 are returned |
| `finished_at` | timestamptz | |
| `runs_expected` / `runs_failed` | integer | |

### `runs`: one answer (prompt × source × batch)

| Column | Type | Dashboard | Notes |
|---|---|---|---|
| `id` | uuid PK | ● | |
| `batch_id` / `client_id` | uuid (cascade) | ● | |
| `prompt` | text | ● | must equal a `clients.prompts` entry to get its tags, filters and keyword |
| `provider` | text | ● | `chatgpt-scraped` (Live ChatGPT) or `openai-api` |
| `model_version` | text | ● | |
| `location_code` | integer | ○ | |
| `brand_mentioned` | boolean | ● | client named in the answer prose |
| `brand_cited` | boolean | ● | client domain among the citations |
| `competitors_mentioned` | text[] | ● | competitor **names** exactly as in `clients.competitors[].name` |
| `competitors_cited` | text[] | ● | same, for cited domains |
| `web_queries` | text[] | ● (detail) | the searches ChatGPT ran |
| `text_content` | text | ● (detail) | full answer markdown; `competitors.ts --recompute` re-reads it |
| `created_at` | timestamptz | ● | |

`competitors_mentioned/_cited` are derived. After any change to competitor names, aliases or
domains, rebuild them with `node scripts/competitors.ts --client <slug> --recompute`, never by hand.

### `citations` and `search_results`: sources per run

| Table | Columns | Dashboard |
|---|---|---|
| `citations` | `id`, `run_id` (cascade), `position`, `url`, `domain`, `title` | ● Citations tab, cited rates, competitor detection |
| `search_results` | `id`, `run_id` (cascade), `position`, `url`, `domain`, `title`, `description` | ● Fan-out tab (as `fanout`), answer detail |

`domain` is the host as scraped (may include a subdomain). The dashboard reduces it with
`baseDomain()` before matching categories and competitor domains.

### `run_sentiment`: one row per scored answer (`scripts/sentiment.ts`)

| Column | Type | Notes |
|---|---|---|
| `run_id` | uuid PK → runs (cascade) | |
| `client_id` / `batch_id` | uuid (cascade) | |
| `model` | text | `gpt-5.4-mini` (older rows `gpt-5-mini`) |
| `is_list` | boolean | the answer's main content is a ranked list |
| `list_entries` | text[] | every list entry in order (tracked or not). Feeds list positions, top-3 rates and competitor discovery |
| `brands` | jsonb array | shape in 3.4; names must match `clients.competitors[].name` or the client name |
| `created_at` | timestamptz | |

### `insights`: weekly analysis (`save-insights.ts`)

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `client_id`, `batch_id` (cascade), `previous_batch_id` (set null) | uuid | unique (`batch_id`, `status`) |
| `status` | text | only `published` reaches the dashboard; `draft` is hidden |
| `generated_by` | text | |
| `headline`, `summary` | text | top of the Insights tab |
| `content` | jsonb | `{ metrics, findings[], actions[{priority,title,detail}], competitors[{name,note}], outreach[{domain,tier,url,angle,gap}] }` |
| `report_file` | text | |
| `created_at` | timestamptz | |

### Logins, switches and logs

| Table | Columns | Notes |
|---|---|---|
| `dashboard_users` | `id`, `client_id`, `username` (lowercase, `^[a-z0-9][a-z0-9._-]{2,63}$`), `password_hash` (bcrypt), `disabled`, `failed_attempts`, `locked_until`, `last_login_at`, `created_at` | manage with `client.ts user …`; never write `password_hash` by hand |
| `dashboard_sessions` | `token_hash` (sha256) PK, `user_id`, `client_id`, `expires_at`, `created_at` | 12-hour sessions; deleting rows signs people out |
| `admin_users` / `admin_sessions` | same pattern for the owner `/admin/` page | `client.ts admin …` |
| `settings` | `key` PK, `value` jsonb, `updated_at`, `updated_by` | `weekly_scrape_enabled` = global master switch (`true`/`false`) |
| `weekly_toggle_log` | `id`, `client_id`, `username`, `enabled`, `created_at` | audit trail of client switch flips |
| `admin_log` | `id`, `created_at`, `admin`, `client_id`, `action` (`client.create/update`, `prompts.add/archive/restore/forget`, `run.manual`, `schedule.save/delete`, `outreach.update`), `detail` jsonb | who changed what on `/admin` |

`settings.github_dispatch` = `{"repo","workflow","ref"}`: where Supabase sends `workflow_dispatch`. The GitHub token is in
Supabase Vault as `github_dispatch_token` (set with `node scripts/client.ts runner token`, which asks for it and checks it with GitHub; check with `runner status`).

### Extra runs started from /admin (`run_requests`, `run_schedules`)

The Monday scrape stays a cron in the GitHub workflow (both switches apply). On top of it, an admin can start an
extra run for one client when the client asks: **Run now**, or a one-off run at a set time. Supabase calls the workflow
for that client (pg_net → GitHub `workflow_dispatch`, inputs `client`, `request_id`); the workflow reports back with
`scripts/run-request.ts`. pg_cron job `dispatch-ai-visibility-runs` runs `dispatch_runs()` every 5 minutes to start
due one-off runs and to check GitHub's answers.

```mermaid
flowchart LR
    CR["GitHub cron<br/>Mon 06:00 UTC"] --> GH
    A["/admin Run now"] --> RQ[(run_requests<br/>queued)]
    SC[("run_schedules<br/>one-off times")] -->|"pg_cron every 5 min<br/>dispatch_runs()"| RQ
    RQ -->|"dispatch_run_request()<br/>pg_net + Vault token"| GH["GitHub Actions<br/>weekly-ai-visibility.yml"]
    GH -->|"run-request.ts start / finish"| RQ
    GH --> DB[(batches, runs, …)]
```

| Table | Column | Notes |
|---|---|---|
| `run_schedules` | `id`, `client_id`, `run_at`, `note`, `pending`, `fired_at`, `created_by`, `created_at` | one-off extra runs; `pending` turns false when the run is handed to `run_requests` |
| `run_requests` | `id`, `client_id`, `source` (`manual`/`once`), `schedule_id`, `requested_by`, `status`, `message`, `net_request_id`, `gh_run_url`, `batch_id`, `created_at`, `dispatched_at`, `started_at`, `finished_at` | status: `queued` → `dispatched` (GitHub called) → `running` → `done` / `failed` / `skipped`. One active request per client (unique index). Dispatched > 30 min or running > 4 h becomes `failed` |

Extra runs ignore both weekly switches; their batch has `trigger = 'manual'` and shows on the client
dashboard like any other scrape.

### CSV exports

`admin_citations(session, slug, scope)` (read-only, admins): every citation and search result for
one client, `scope` = `latest` batch or `all`, with `run_date`, `provider`, `prompt`, `source`
(`cited` / `search`), plus `domain_categories`, `domain_site_types` and every competitor (declared and
found) so `/admin` can filter by category and build the CSV in the browser. The client dashboard's
exports need no function: they are built from the `client_dashboard` payload it already has.

### Outreach (`outreach_sites`)

One row per client and registrable domain that the client's answers cite or ChatGPT's searches surfaced.
`scripts/outreach.ts --refresh` (run by hand about once a month via `/weekly-tracker outreach`, no AI; not in the weekly workflow) writes the counts, `urls`, seen dates and
`auto_priority`; it also copies a review another client already has for the same domain. Headless
Claude Code fills `kind` / `reason` for the rest (`scripts/outreach-instructions.md`). The team edits
status, overrides and notes on `/admin` (`admin_outreach`, `admin_outreach_update`); clients read it with
`client_outreach(session)`, which leaves out notes, reasons, overrides and "declined".

| Column | Notes |
|---|---|
| `client_id`, `domain` | primary key; `domain` is the registrable domain (`baseDomain()`) |
| `kind` | `Content publisher` (the only target kind), `Big publisher`, `Government / public body`, `Platform / community`, `Directory / review platform`, `Business or service site`, `Other`, plus `Your site` / `Competitor` set by the refresh. Null = not reviewed |
| `reason` | Claude's one-line note (team only) |
| `relevant_override` | team override of target yes/no; null = follow `kind` |
| `auto_priority` / `priority_override` | 1-3. P1 cited in 3+ answers, P2 in 1-2, P3 only surfaced; override null = auto |
| `cited_answers` / `fanout_answers` | distinct answers citing / surfacing the domain |
| `urls` | top 10 `[{url, title, cited, surfaced}]` |
| `first_seen` / `last_seen` | from the answers' `created_at` |
| `status`, `status_at` | `planned`, `sent`, `in_touch`, `published`, `declined` (team only) |
| `note`, `updated_by`, `updated_at` | team-only note and who last changed the row |

Never edit `kind` by hand to change a target; use the Target override on `/admin` so the next review doesn't fight it.

### Google AI Overview (`aio_keywords`; migration `20261220000000_google_aio.sql`)

Google AI Overview is tracked per keyword, not per prompt, and scraped as its own batch.

| Table / column | Notes |
|---|---|
| `aio_keywords` | one row per client keyword: `keyword` (1-200 chars, unique per client ignoring case), `position`, `archived` / `archived_at`, `created_by`. Edited on `/admin` (`admin_keywords`: add, archive, restore, forget) or `client.ts keywords <slug> add <file>` |
| `clients.aio_active` | the client's Monday AI Overview switch (default off; `admin_set_client_aio`, `client.ts aio <slug> on\|off`). The global switch still wins |
| `batches.kind` | `chat` (ChatGPT sources) or `aio`. The dashboard keeps a separate timeline per kind; "latest batch" always means latest of a kind |
| `runs.provider = 'google-aio'` | `runs.prompt` holds the keyword. Also `aio_shown` (Google showed an AI Overview), `organic_rank` / `organic_url` (client's best position in the organic top 10) |
| `citations.kind` | AIO only: `inline` (link inside the answer) or `reference` (source card) |
| `run_requests.kind` | `chat` or `aio`, passed to the workflow as its `kind` input |

Google gives its own redirect links (`google.com/goto`, `searchviewer`) in place of page URLs. The scraper recovers the real site from the organic `breadcrumb` and by matching source names, so an AIO citation's `domain` can be a business name (e.g. a local-pack firm) when no site could be matched. AIO runs never go into "All models" on the dashboard.

## 3. JSON shapes

### 3.1 `clients.competitors` (array)

```json
[
  { "name": "Fairview Law Solicitors", "domains": ["fairviewlaw.example"], "aliases": [], "declared": true },
  { "name": "Greenfield Law Solicitors", "domains": ["gflaw.example", "greenfieldlaw.example"],
    "aliases": ["Greenfield Law", "Greenfield LLP"], "declared": false, "since": "2026-11-30" }
]
```

| Key | Type | Required | Meaning |
|---|---|---|---|
| `name` | string | yes | display name and join key (rule 4); unique per client |
| `domains` | string[] | yes (may be `[]`) | bare domains; one competitor per domain |
| `aliases` | string[] | no | other spellings, matched as whole phrases anywhere in an answer, so they must be distinctive |
| `declared` | boolean | no | absent/`true` = client-declared (tagged), `false` = found in the answers |
| `since` | string date | found only | when it was found |

`client.ts upsert` rewrites the declared entries from the client JSON and keeps every
`declared: false` entry. A competitor's domains turn its citations into "Competitor" on the
Citations tab.

### 3.2 `clients.profile` (object)

| Key | Shape | Dashboard | Written by |
|---|---|---|---|
| `branding` | `{ primary, accent, dark, icon_url, icon_source, source, assumed, scraped_at }` | ● logo + theme | `brand.ts`, `/admin` (logo, colours; an admin logo has `icon_source: "admin"` and `brand.ts` keeps it) |
| `offerings` | `[{ name, keywords[] }]` | ● offering fallback | upsert |
| `domain_categories` | `{ "<domain>": "<client category>" }` | ● Citations chart | `categorise.ts --save` |
| `domain_site_types` | `{ "<domain>": "<one of the 16 site types>" }` | ● Citations tables | `categorise.ts --save` |
| `category_order` | `["<client category>", …]` | ● legend order | `categorise.ts --save` |
| `client_categories` | `[{ name, site_type }]` | ○ | upsert (user-approved) |
| `competitor_categories` | `["Law firms & solicitors", …]` | ○ | upsert / SQL; drives competitor discovery |
| `competitor_review` | `{ rejected: [entry or domain], reviewed_at }` | ○ | `competitors.ts --save` |
| `sentiment_labels` | `["Affordable", …]` | ○ | upsert |
| `business_type`, `notes`, `legacy_names`, `competitor_groups`, `client_named_competitors` | various | ○ | upsert |
| `aio_keywords` | `[{ keyword, volume, position, prompt_id, … }]` | ○ | SEO research only. **Not** the dashboard's prompt keywords |

Domains without a `domain_categories` entry show as "Other". A category missing from
`category_order` still shows, after the ordered ones.

### 3.3 `clients.prompt_tags` (object keyed by exact prompt text)

```json
{
  "i'm looking for a divorce solicitor in riverton. which family law firms would you recommend?": {
    "id": "HL-006", "intent": "commercial", "offering": "Family law", "location": "Riverton",
    "product": "Divorce", "topic": "Divorce", "audience": "…", "stage": "Evaluation", "prompt_type": "Best",
    "keyword": "divorce solicitor riverton",
    "keywords": ["divorce solicitor riverton", "divorce solicitor in riverton", "divorce lawyer riverton", "divorce lawyer in riverton"]
  }
}
```

| Key | Dashboard use |
|---|---|
| `intent` | `commercial` / `branded` / `comparison`: commercial KPIs and the intent filter |
| `offering` | Offering column, filter, "Offering performance" |
| `location` | location tag, filter, "Visibility by location" (`National` = none) |
| `product` | product tag, filter, "Product in the prompt" |
| `keyword` / `keywords` | Keyword column (primary + "+N more"), keyword filter, "Visibility by keyword". Only from the user's own keyword research |
| `id`, `topic`, `audience`, `stage`, `prompt_type` | scripts / analysis |

A key that doesn't exactly match a prompt is ignored, and that prompt loses its tags.

### 3.4 `run_sentiment.brands` (array)

```json
[{ "name": "Hartley & Lane Solicitors", "is_client": true, "rank": 4, "tone": "positive",
   "aspects": [{ "aspect": "trust", "tone": "positive" }], "labels": ["Trusted"],
   "quotes": [{ "text": "…", "tone": "positive", "sources": ["https://…"] }],
   "phrases": [{ "text": "local family law expertise", "tone": "positive" }] }]
```

Re-score instead of editing: `node scripts/sentiment.ts --client <slug> --all --force`
(about $0.003 per answer; ask first).

## 4. Safe SQL recipes

Run in the Supabase SQL editor. Each recipe changes one thing and keeps everything else.

### 4.1 Add or replace one top-level `profile` key

```sql
begin;
update clients
set profile = profile || jsonb_build_object('competitor_categories', '["Law firms & solicitors"]'::jsonb),
    updated_at = now()
where slug = 'hartley-lane';
-- check (section 5), then:
commit;
```

Remove one key: `set profile = profile - 'notes'`.

### 4.2 Change one nested value (e.g. a brand colour)

```sql
update clients
set profile = jsonb_set(profile, '{branding,primary}', '"#1d4ed8"'), updated_at = now()
where slug = 'hartley-lane' and profile ? 'branding';
```

`jsonb_set` does nothing if the parent (`branding`) is missing, hence the `?` guard.

### 4.3 Set one domain's citation category

```sql
update clients
set profile = jsonb_set(jsonb_set(profile,
      '{domain_categories,rivertonsolicitors.example}', '"Law firms & solicitors"'),
      '{domain_site_types,rivertonsolicitors.example}', '"Local Services"'),
    updated_at = now()
where slug = 'hartley-lane';
```

The category must be one of `profile.client_categories[].name`. The site type must be one of the
16 in `scripts/categorise-instructions.md`.

### 4.4 Add an alias or a domain to one competitor

```sql
begin;
update clients c
set competitors = (
      select jsonb_agg(
               case when e->>'name' = 'O''Donoghue & Associates'
                    then jsonb_set(e, '{domains}', (e->'domains') || '["rivertonsolicitors.example"]')
                    else e end
               order by i)
      from jsonb_array_elements(c.competitors) with ordinality as t(e, i)),
    updated_at = now()
where slug = 'hartley-lane';
commit;
```

For an alias: `jsonb_set(e, '{aliases}', coalesce(e->'aliases', '[]') || '["Some Name"]')`.
Then `node scripts/competitors.ts --client <slug> --recompute`. For a client-declared competitor,
also add it to `clients/<slug>.json`.

### 4.5 Add a found competitor, or make one client-declared

```sql
-- add (declared=false keeps it through client.ts upsert)
update clients
set competitors = competitors || '[{"name":"Example Solicitors","domains":["example.ie"],"aliases":[],"declared":false,"since":"2026-11-30"}]'::jsonb
where slug = 'hartley-lane';
```

To make a found competitor client-declared, add it to `clients/<slug>.json` and run
`client.ts upsert`. Upsert turns the matching found entry into the declared one. Then `--recompute`.

### 4.6 Rename a competitor (keeps history)

```sql
begin;
-- 1. the competitor entry
update clients c
set competitors = (select jsonb_agg(case when e->>'name' = 'Old Name' then jsonb_set(e, '{name}', '"New Name"') else e end order by i)
                   from jsonb_array_elements(c.competitors) with ordinality as t(e, i))
where slug = 'acme';
-- 2. sentiment rows that name it
update run_sentiment s
set brands = (select jsonb_agg(case when b->>'name' = 'Old Name' then jsonb_set(b, '{name}', '"New Name"') else b end order by i)
              from jsonb_array_elements(s.brands) with ordinality as t(b, i))
where client_id = (select id from clients where slug = 'acme') and brands @> '[{"name":"Old Name"}]';
commit;
```

Then `--recompute` to rebuild `runs.competitors_mentioned/_cited`. Rename declared ones in the
client JSON too, or the next upsert adds the old name back.

### 4.7 Fix the text of a prompt (avoid if you can)

To add or remove prompts, use `/admin` (Remove keeps history). Only use this recipe to fix a typo while keeping history.

Changing a prompt starts a new history line. Older runs keep the old text. To correct a typo
and keep history, change all three places in one transaction:

```sql
begin;
update clients
set prompts = array_replace(prompts, 'old exact text', 'new exact text'),
    prompt_tags = (prompt_tags - 'old exact text') || jsonb_build_object('new exact text', prompt_tags->'old exact text'),
    updated_at = now()
where slug = 'acme' and prompt_tags ? 'old exact text';
update runs set prompt = 'new exact text'
where client_id = (select id from clients where slug = 'acme') and prompt = 'old exact text';
commit;
```

Also fix it in `archived_prompts` if it's there. The JSON file no longer overwrites prompts, so mirroring it is optional.

### 4.8 Set one prompt's keyword

```sql
update clients
set prompt_tags = jsonb_set(jsonb_set(prompt_tags,
      array['<exact prompt text>', 'keyword'], '"divorce solicitor riverton"'),
      array['<exact prompt text>', 'keywords'], '["divorce solicitor riverton", "divorce lawyer riverton"]'),
    updated_at = now()
where slug = 'hartley-lane' and prompt_tags ? '<exact prompt text>';
```

Better: add the prompt again on `/admin` with the keyword, or edit `clients/<slug>.json` and run `client.ts upsert` (file tags win per prompt; others are kept).

### 4.9 Remove a bad scrape

```sql
-- look first: which batch, how many runs
select b.id, b.started_at, b.trigger, count(r.id) runs
from batches b left join runs r on r.batch_id = b.id
where b.client_id = (select id from clients where slug = 'acme')
group by b.id order by b.started_at desc;

delete from batches where id = '<batch uuid>';   -- cascades to runs, citations, search_results, run_sentiment, insights
```

## 5. Checks after any edit (run before `commit`)

Every query should return **no rows**.

```sql
-- jsonb columns have the right top-level type
select slug from clients
where jsonb_typeof(competitors) <> 'array' or jsonb_typeof(profile) <> 'object' or jsonb_typeof(prompt_tags) <> 'object'
   or (profile ? 'branding' and jsonb_typeof(profile->'branding') <> 'object')
   or (profile ? 'domain_categories' and jsonb_typeof(profile->'domain_categories') <> 'object')
   or (profile ? 'category_order' and jsonb_typeof(profile->'category_order') <> 'array');

-- every competitor has a string name and array domains/aliases
select c.slug, e from clients c, jsonb_array_elements(c.competitors) e
where jsonb_typeof(e->'name') is distinct from 'string'
   or jsonb_typeof(e->'domains') is distinct from 'array'
   or (e ? 'aliases' and jsonb_typeof(e->'aliases') <> 'array')
   or (e ? 'declared' and jsonb_typeof(e->'declared') <> 'boolean');

-- competitor names are unique per client
select c.slug, e->>'name' name, count(*) from clients c, jsonb_array_elements(c.competitors) e
group by 1, 2 having count(*) > 1;

-- a domain belongs to one competitor only
select c.slug, d, count(*) from clients c, jsonb_array_elements(c.competitors) e, jsonb_array_elements_text(e->'domains') d
group by 1, 2 having count(*) > 1;

-- prompt_tags keys that match no prompt (those tags are silently ignored)
select c.slug, k from clients c, jsonb_object_keys(c.prompt_tags) k where not (k = any (c.prompts));

-- runs naming a competitor that is no longer on the list (run --recompute)
select c.slug, n, count(*) from runs r join clients c on c.id = r.client_id,
       unnest(r.competitors_mentioned || r.competitors_cited) n
where not exists (select 1 from jsonb_array_elements(c.competitors) e where e->>'name' = n)
group by 1, 2;

-- category values that aren't one of the client's categories (they'd chart as their own slice)
select c.slug, kv.key domain, kv.value category
from clients c, jsonb_each_text(c.profile->'domain_categories') kv
where c.profile ? 'client_categories'
  and not exists (select 1 from jsonb_array_elements(c.profile->'client_categories') cc where cc->>'name' = kv.value);
```

Then open the local dashboard for that client (`dashboard/` on http://127.0.0.1:8787) and
check Overview, Prompts and Citations load without errors.

## 6. Changing the schema itself

DDL (new columns, tables, or new fields returned by `client_dashboard`) goes in a **new**
migration file `supabase/migrations/<timestamp>_<name>.sql`, never an edit of an old one and
never ad-hoc in the SQL editor. Apply with the Supabase CLI (`db push --remote`). When
`client_dashboard` changes, copy its latest full definition (currently
`20261129010000_site_types.sql`) and add to it, because `create or replace` swaps the whole
function. Update this file in the same change.
