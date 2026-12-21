# Competitor discovery and the "Who's winning" score

The competitor list a client gives us is never the whole market. AI answers often rank and cite
bigger or different players, so the tracker also finds competitors **in the answers themselves**
and measures everyone together. The logic is the same for every client: nothing here is
client-specific apart from the client's own settings (`profile.competitor_categories`).

- **Client-declared** competitor: on the list the client gave us (`clients.competitors[]` with
  no `declared` flag, or `declared: true`). Comes from `clients/<slug>.json`.
- **Found** competitor: discovered in the answers (`declared: false`, plus a `since` date).
  Added by `scripts/competitors.ts` after Claude Code reviews the candidates.

Both kinds live in the same `clients.competitors` array, so the scraper, sentiment scoring,
citation categories and every dashboard metric see one full list.

## 1. Pipeline

Each Monday's GitHub Actions run, in order:

```mermaid
flowchart TD
    subgraph GH["GitHub Actions: weekly-ai-visibility.yml"]
        A["1. Scrape<br/>scripts/run-weekly.ts"] --> B["2. Sentiment<br/>scripts/sentiment.ts<br/>(ranked list entries + tone)"]
        B --> C["3. Categorise cited domains<br/>scripts/categorise.ts + Claude Code"]
        C --> D["4. Find competitors<br/>scripts/competitors.ts + Claude Code"]
    end

    A -- "runs, citations,<br/>search_results" --> DB[(Supabase)]
    B -- "run_sentiment.list_entries" --> DB
    C -- "profile.domain_categories" --> DB
    D -- "clients.competitors (declared=false)<br/>+ re-checked runs" --> DB
    DB --> UI["Dashboard<br/>Overview / Visibility / Sentiment / Citations"]

    D -.->|"needs the domain categories<br/>from step 3"| C
```

Step 4 runs after step 3 because candidate domains are picked by their client category.
Locally, the same steps run through `/weekly-tracker categorise <slug>` and
`/weekly-tracker competitors <slug>`.

## 2. Discovery: from answers to found competitors

```mermaid
flowchart LR
    subgraph SRC["Candidate sources (only what isn't tracked yet)"]
        L["Ranked-list entries<br/>run_sentiment.list_entries<br/>e.g. 'Greenfield Law Solicitors'"]
        CD["Cited domains in a<br/>competitor category<br/>profile.competitor_categories<br/>e.g. 'Law firms & solicitors'"]
    end

    L --> X["competitors.ts --export<br/>competitors-todo.json"]
    CD --> X
    R["profile.competitor_review.rejected<br/>(never proposed again)"] -.->|filters| X

    X --> CL{"Claude Code review<br/>competitors-instructions.md"}
    CL -- "real competitor" --> N["New found competitor<br/>name + aliases + domains"]
    CL -- "spelling of a declared one" --> DA["declared_aliases"]
    CL -- "directory, government,<br/>heading, tool, client itself" --> RJ["rejected"]

    N --> S["competitors.ts --save<br/>validates, merges, stores"]
    DA --> S
    RJ --> S
    S --> RC["Re-check every stored answer<br/>runs.competitors_mentioned / _cited<br/>(text matching, no API cost)"]
```

**Candidate rules** (`candidates()` in `scripts/competitors.ts`):

| Source | Included when | Excluded when |
|---|---|---|
| List entry | it appears in a scored ranked list | it already matches the client or a tracked competitor's name/alias, or was rejected before |
| Domain | an answer **cites** it (`cited_in ≥ 1`) and its client category is in `profile.competitor_categories` | it only surfaced in a background search (fan-out), belongs to the client or a tracked competitor, or was rejected before |

**Review rules** (`scripts/competitors-instructions.md`): a competitor is a business the client's
customer could choose instead of the client, for the same service, in the client's market.
Bigger national players count. Directories, review sites, government, charities, news, guides,
generic headings and tools are rejected. Names and aliases must be distinctive, because they are
matched anywhere in an answer.

**Save checks** (the whole file is refused if any fails):

- every candidate is placed: matched by a competitor's name/alias/domain, or rejected;
- a name or alias is at least 4 letters/digits ("edX" is refused, "edX.org" is fine);
- a domain belongs to one competitor only;
- declared competitors can only gain spellings (`declared_aliases`), never be replaced.

`client.ts upsert` keeps found competitors and added spellings when a client's JSON is re-saved;
the JSON only holds the declared list.

## 3. Matching: named, cited and list position

```mermaid
flowchart TD
    ANS["One stored answer (run)"] --> P["proseOf(text)<br/>link targets and URLs removed,<br/>curly apostrophes and &amp;amp; normalised"]
    P --> NM{"namedBrands: any name or alias<br/>as a whole phrase, and not part<br/>of another tracked brand's name?"}
    NM -- yes --> NAMED["named"]
    ANS --> CT{"citedIn: any citation on<br/>one of the brand's domains?"}
    CT -- yes --> CITED["cited"]
    ANS --> LS{"Is the answer a<br/>ranked list?"}
    LS -- no --> NOL["not counted for list metrics"]
    LS -- yes --> POS["position = first entry naming the brand<br/>(client: sentiment rank)<br/>none = in a list but not placed"]
```

A name matches as a whole phrase, ignoring case, and tolerates the ways answers write it:

| Answers write | Matches | Rule |
|---|---|---|
| `HarborPoint`, `Harbor-Point`, `Harbor Point` | `Harbor Point Insurance` | spaces, hyphens, dots and commas between words are optional; `&` = `and` |
| `Hartley Lane` | `Hartley Lane Solicitors` | a trailing descriptor (Solicitors, Insurance, Academy, & Co, LLC…) may be dropped, if at least two words are left and the short form is capitalised |
| `Learnbrigde` | `Learnbridge` | one-letter slips, only for one-word names of 10+ letters |
| `Clara Byrne & Co` | not `Byrne & Co` | a match that is part of another tracked brand's name belongs to that brand |

It never matches a bare surname (`Keane Law` ≠ "Keane"), an everyday word left after dropping a descriptor
(`Smart Signage Company` ≠ "smart signage"), a camel-case name split by a space (`upLevel` ≠ "up level"),
or a multi-word name run into a domain (`HUB International` ≠ `hubinternational.com`). Spellings outside these
rules still need an alias.

The same rules run in the scraper (`namedBrands` / `namedIn` in `scripts/lib.ts`) and in the
dashboard (`nameMatcher` in `dashboard/app.js`), so a name never counts differently in the two.
After changing them, re-score stored answers with `node scripts/rescore.ts --dry-run`, then without `--dry-run`.

## 4. Metrics

All metrics use **every** competitor, declared and found. The dashboard's
"All competitors / Client-declared" switch only narrows which rows are listed.

```mermaid
flowchart LR
    N["Named rate<br/>answers naming ÷ answers"] --> AVG(("average"))
    C["Cited rate<br/>answers citing its site ÷ answers"] --> AVG
    T["Top-3 rate<br/>answers placing it top 3 ÷ answers"] --> AVG
    AVG --> AP["AI presence score<br/>'Who's winning in AI answers'"]
    N --> VR["Visibility score rank<br/>(named only)"]
```

| Metric | Definition | Where |
|---|---|---|
| Visibility (named rate) | answers naming the brand ÷ answers | Overview "Visibility score" switch, Visibility tab |
| Cited rate | answers citing the brand's domain ÷ answers | Who's winning, Visibility tab |
| Top 3 in lists | answers placing the brand in the top 3 of a ranked list ÷ answers | Who's winning |
| Avg list position | mean position over the lists that place the brand ("6 of 22" = placed in 6 of 22 lists) | Who's winning |
| **AI presence** | (named rate + cited rate + top-3 rate) ÷ 3 | Overview headline (default), Who's winning (Overview top 10, Visibility tab all) |
| Share of voice | brand mentions ÷ (brand + every competitor's mentions) | Overview, Visibility tab |
| Citation SOV | brand citations ÷ (brand + every competitor's citations) | Visibility, Citations tabs |

### Why the two Overview rankings can disagree

"Visibility score rank" counts only **being named**. "Who's winning" also weighs **where** a
brand is placed when the answer ranks options. A brand can be named most but recommended last.

Worked example, Hartley & Lane Solicitors, one weekly scrape (22 answers, all ranked lists; names invented):

| | Hartley & Lane | Moore & Quinn Solicitors |
|---|---|---|
| Named | 7 of 22 (32%) | 6 of 22 (27%) |
| Cited | 7 of 22 (32%) | 6 of 22 (27%) |
| List positions | #4, #4, #4, #5, #5, #6 | #1, #1, #3, #3, #4, #5 |
| Top 3 | 0 of 22 (0%) | 4 of 22 (18%) |
| **AI presence** | (32 + 32 + 0) ÷ 3 = **21%** | (27 + 27 + 18) ÷ 3 = **24%** |
| Visibility score rank | **#1** | #2 |
| Who's winning | #2 | **#1** |

Reading: ChatGPT names the client more than any other firm but places it near the bottom of its
recommendations; the opportunity is position, not presence.

## 5. Dashboard display

- **Overview headline:** AI presence by default (big number, trend line, "AI presence rank"), with a **Visibility score** switch for the named-only view. The chart, rank list and the top 3 competitors drawn on the chart all follow the switch.
- **Client-declared** tag (short form "Declared" in the narrow rank list) marks declared competitors.
- **All competitors / Client-declared** switch on the Overview rank, Who's winning (Visibility
  tab) and Sentiment "You vs competitors". Hidden for a client with no found competitors yet.
- Citations tab: a competitor's domain shows the competitor's name under it; Who's winning shows
  each brand's domain under its name, so the two tabs connect.
- Share of voice card: top 8 plus one "N other competitors" row.
- Found competitors get tone and sentiment from the next scored batch (re-scoring old batches
  costs about $0.003 per answer).

## 6. Files

| File | Role |
|---|---|
| `scripts/competitors.ts` | candidates, export, save + validation, re-check of stored answers, `--pending` for CI |
| `scripts/competitors-instructions.md` | the review brief Claude Code follows |
| `scripts/lib.ts` | `Competitor` type (`declared`, `since`), `isDeclared`, `namedIn`, `citedIn` |
| `scripts/client.ts` | `upsert` keeps found competitors and added spellings |
| `dashboard/app.js` | `brandStats`, `entityRows`, `winnersHtml`, `compSetSwitch`, `nameMatcher` |
| `.github/workflows/weekly-ai-visibility.yml` | "Find competitors in the answers (Claude Code)" step |
| `clients.profile.competitor_categories` | per client: which citation categories are competitors |
| `clients.profile.competitor_review.rejected` | candidates already ruled out |
