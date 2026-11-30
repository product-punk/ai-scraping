# Competitor discovery brief

The client gave us a list of competitors, but AI answers often favour bigger or different
players. This step finds them so the dashboard shows who is really winning. Headless Claude
Code follows this file in GitHub Actions after every scrape, and Claude Code follows it
locally for `/weekly-tracker competitors <slug>`.

## Input

`weekly-tracker/exports/<slug>/competitors-todo.json`:

- `client`: name, domain, business type and offerings (what the client sells, and where).
- `competitors`: everyone already tracked. `declared: true` = the client gave it to us;
  `declared: false` = found earlier. Their names, aliases and domains are already matched.
- `list_entries`: names from the answers' ranked lists that match no tracked brand, with the
  number of answers they appear in.
- `domains`: domains that answers cited, in the client's competitor categories, that belong to
  no tracked brand, with page titles and how many answers cited them (`cited_in`) or surfaced
  them in a background search (`fanout_in`).

## Output

Write `weekly-tracker/exports/<slug>/competitors-done.json` and nothing else:

```json
{
  "competitors": [
    { "name": "Greenfield Law Solicitors", "domains": ["greenfieldlaw.example"], "aliases": ["Greenfield Law LLP"] }
  ],
  "declared_aliases": { "Ashby & Co Solicitors": ["Ashby & Company Solicitors"] },
  "rejected": ["Citizens Information", "lawsociety.ie"]
}
```

Every list entry and every domain in the to-do file must end up in exactly one place, or the
save is refused:

- **A new competitor** (`competitors`): its `name` or one of its `aliases` must match the list
  entry as written (word for word, ignoring case), and its domain goes in `domains`.
- **Another website of a declared competitor** (`declared_domains`, keyed by the declared name): only when the domain or its titles clearly name that firm (e.g. fairviewlawsolicitors.example titled "Fairview Law Solicitors").
- **A spelling of a declared competitor** (`declared_aliases`, keyed by the declared name
  exactly as given): e.g. "Ashby & Company Solicitors" for "Ashby & Co Solicitors".
  A spelling of an earlier *found* competitor goes in `competitors` under that same name.
- **Not a competitor** (`rejected`): the entry text or domain exactly as given.

## What counts as a competitor

A business the client's customer could choose **instead of the client**, for the same
service, in the client's market (same country; for local services, the same area or one
that serves it).

Keep: firms, providers, carriers, agencies, schools or products that sell what the client
sells. Bigger national players count too: that is the point of this step. Being listed or
cited in an answer to the client's own prompts is evidence that a business competes for those
customers, so don't reject a firm only because it is based in another town. Individual
practitioners who sell the same service (e.g. a commissioner for oaths) count as competitors.

Reject:
- directories, review and comparison sites, marketplaces, lead-generation sites;
- government bodies, courts, regulators, charities, associations, free advice services;
- news, blogs, forums, guides, generic advice ("Hire a local solicitor", "Check reviews");
- the client itself under another spelling, and anything you cannot identify honestly.

## Names, aliases, domains

- `name`: what the dashboard shows. Make it recognisable on its own: a person's name gets
  their service ("David O'Sullivan, Commissioner for Oaths", with "David O'Sullivan" as an
  alias), and a name that is also a plain phrase ("Riverton Solicitors") uses its domain
  form ("RivertonSolicitors.com") so ordinary sentences don't match it.
- Prefer the shortest distinctive core of the business name as `name` or an alias, so every
  variant matches: "Kerr & Co" matches "Kerr & Co. Solicitors" too.
- The business's usual full name as the answers write it ("Ashby & Co
  Solicitors"), not a course or product title. For "Northfield University – Advanced Certificate in AI"
  the competitor is "Northfield University" with the full entry as an alias.
- `aliases`: other spellings that appear in the list entries (accents dropped, "Co." vs
  "Company", "O Driscoll" vs "O'Driscoll", with or without "LLP"/"Ltd"/a town). Every alias
  must be distinctive: never a single common word, surname or place ("Progressive",
  "Smith", "Riverton"), because aliases are matched anywhere in an answer.
- `domains`: only domains given in the to-do file whose titles show they are that
  business's own site. Do not guess a domain from the name. A competitor found only in
  lists may have no domain (`[]`).
- Merge: one competitor per business. If a list entry and a domain are the same firm, put
  both on one competitor.

Judge only from the to-do file. Do not use outside knowledge to add businesses that are not
in it.
