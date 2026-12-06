# Outreach review brief

Headless Claude Code follows this file in GitHub Actions after every scrape, and Claude Code
follows it locally for `/weekly-tracker outreach <slug>`. It decides what kind of site each
domain is, so the team knows which sites are worth outreach. Judging only; no scoring.

## Task

Read `weekly-tracker/exports/<slug>/outreach-todo.json`. It has:

- `kinds`: the fixed list below.
- `client`: the client's domain, business type and notes (context only).
- `sites`: `{ domain, category, site_type, cited_answers, surfaced_answers, pages[{url, title}] }`
  for every site that needs a review. `category`/`site_type` come from the citation
  categorisation and may be null.

Write `weekly-tracker/exports/<slug>/outreach-done.json`, one entry per site in the to-do file
and nothing else:

```json
{ "examplelawblog.ie": { "kind": "Content publisher", "reason": "Independent legal blog publishing family-law guides" } }
```

- `kind`: exactly one of the kinds below, spelled exactly.
- `reason`: one short line (under 120 characters) saying what the site is. No hype.

## What we target

Outreach aims at sites that **produce informational content and already get cited by AI
answers**: we pitch them to mention or link the client. These are reachable, editorially open
sites, not institutions or giants.

## The kinds

| Kind | Assign when | Target? |
|---|---|---|
| Content publisher | Blogs, niche informational sites, guides, how-to/explainer sites, independent or trade publications, comparison/"best of" articles written to inform, smaller regional/local news and magazines, content sections of small organisations | **Yes** |
| Big publisher | National or international news and media brands (nytimes.com, bbc.co.uk, theguardian.com, forbes.com, irishtimes.com, cnn.com), and large publisher networks | No |
| Government / public body | Government, councils, courts, regulators, public agencies, official registers (.gov, .gov.uk, gov.ie, citizensinformation.ie, courts.ie) | No |
| Platform / community | User-generated or giant platforms: reddit, quora, youtube, wikipedia, linkedin, facebook, medium.com root, tiktok, x.com | No |
| Directory / review platform | Listings and review sites: yelp, trustpilot, yellow pages, google business, bbb, legal or trade directories whose pages are mainly listings | No |
| Business or service site | A company selling its own product or service (law firms, agencies, insurers, shops, SaaS vendors) where content is marketing for itself | No |
| Other | Too little signal to judge honestly | No |

## How to judge

1. Use the domain name, the page titles and URLs given, and what a well-known site is. Never
   assume information that is not there.
2. Judge the **site**, not the page: a law firm's blog post is still a "Business or service
   site"; a council page is still "Government / public body".
3. Size matters for publishers: a household-name national outlet is a "Big publisher"; a
   niche, trade, regional or independent publication is a "Content publisher".
4. A non-profit or association that publishes guides is a "Content publisher" unless it is a
   government body.
5. When torn between "Content publisher" and anything else, choose the other kind only if you
   are confident; the team can override either way on /admin.
