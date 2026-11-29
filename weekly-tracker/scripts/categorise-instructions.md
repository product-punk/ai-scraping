# Citation-domain categorisation brief

The same rules as the domain-categorising-agent skill (categorisation only, no scoring).
Headless Claude Code follows this file in GitHub Actions after every scrape, and Claude Code
follows it locally for `/weekly-tracker categorise <slug>`.

## Task

Read the to-do file (`weekly-tracker/exports/<slug>/categories-todo.json`). It has:

- `site_types`: the fixed 16 categories below.
- `client_categories`: this client's own categories, each with the site type it sits under.
- `domains`: `{ domain, titles }` for every domain that needs a category.

Write `weekly-tracker/exports/<slug>/categories-done.json`, one entry per domain in the to-do
file and nothing else:

```json
{ "example.com": { "site_type": "Finance / Crypto / Investing", "category": "Insurance carriers" } }
```

- `site_type`: exactly one of the 16 site types, spelled exactly as listed.
- `category`: exactly one `client_categories` name, spelled exactly. Pick the client category
  that best describes what the site IS. Use the client's "Other" only when none fits honestly.
- The domain's `site_type` does not have to match the site type listed next to its client
  category (e.g. a review platform like bbb.org can be "Business / Startups" while its client
  category is "Comparison & review sites").

## Judge the site, not the page

Use only the domain name and the page titles given. Never assume information that is not there.
The titles come from pages an AI assistant cited while answering questions on one topic, so
many of them share that topic. A shared page topic says nothing about the site: a forum, search
engine, review platform, news outlet, trade publication, government agency or software company
with a page on that topic keeps its own category. Well-known sites are judged by what the site
is (reddit.com = community, google.com = technology, yelp.com = review platform).

## The 16 site types (fixed, never invent new ones)

| Site type | Assign when |
|---|---|
| Technology / SaaS | Software products, dev tools, IT, hardware, apps |
| AI / Machine Learning | AI tools, LLMs, ML engineering, data science |
| Marketing / SEO / Growth | SEO, content marketing, PPC, social, growth, link building |
| Finance / Crypto / Investing | Personal finance, trading, crypto, loans, insurance, fintech |
| Business / Startups | Entrepreneurship, B2B ops, management, founders |
| Health / Fitness / Wellness | Medical, nutrition, fitness, mental health, supplements |
| Travel / Hospitality | Destinations, hotels, flights, tourism, restaurants-as-travel |
| Real Estate / Property | Buying/selling/renting property, mortgages-as-property, construction |
| News / Media / Magazine | General news outlets, online magazines, multi-beat publications |
| Gaming / Entertainment | Video games, movies, TV, music, celebrities, hobbies |
| Education / Learning | Courses, schools, edtech, study resources, how-to learning |
| E-commerce / Shopping | Online stores, product roundups meant to sell, deals/coupons |
| Home / Lifestyle | Home decor, DIY, gardening, parenting, food/recipes, fashion |
| Local Services | Location + service business (rule 5 below) |
| General Blog / Multi-topic | Clearly a blog or community with no dominant niche |
| Other | Signal too weak or ambiguous to place honestly (also government bodies) |

## Decision order

1. Read the domain: brandable niche terms decide first.
2. Refine with the title. The title only narrows; it does not override a clear domain niche.
3. Conflict: the domain wins.
4. Generic platform domains (medium.com, substack.com, wordpress.com, blogspot.com, ghost.io,
   notion.site, sites.google.com, tumblr.com): classify by the title topic alone.
5. Local Services: a service keyword (cleaning, plumbing, roofing, HVAC, landscaping,
   electrician, locksmith, moving, towing, pest control, painting, remodeling, dentist/law-firm
   style local practices) plus a city/region in the domain or title.
6. Nothing fits honestly: Other. Never force a category.

## Boundary calls

- A roundup written to inform goes to the topic's category; one written to sell, on a store
  domain, is E-commerce / Shopping.
- Food: recipes = Home / Lifestyle; destination restaurant guides = Travel / Hospitality;
  nutrition = Health / Fitness / Wellness.
- Crypto deep-dives go to Finance / Crypto / Investing, not Technology.
- A local dentist/chiropractor/law firm site is Local Services.
- A single-beat trade publication goes to its niche category when one exists, otherwise
  News / Media / Magazine.
