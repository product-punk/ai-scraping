-- Sentiment per answer: how each named brand (client + tracked competitors) is
-- described, its position when the answer is a ranked list, and the quotes + cited
-- sources behind each judgement. Written by scripts/sentiment.ts (gpt-5-mini).

create table public.run_sentiment (
	run_id uuid primary key references public.runs (id) on delete cascade,
	client_id uuid not null references public.clients (id) on delete cascade,
	batch_id uuid not null references public.batches (id) on delete cascade,
	model text not null,
	-- The answer's main list is a ranking of brands/products/providers.
	is_list boolean not null default false,
	-- That list's entries in order (every entry, tracked or not), as named in the answer.
	list_entries text[] not null default '{}',
	-- [{ "name", "is_client", "rank" (1-based, null = not in the list), "tone" (positive|neutral|negative),
	--    "aspects": [{ "aspect", "tone" }], "labels": [..], "quotes": [{ "text", "tone", "sources": [url] }],
	--    "phrases": [{ "text", "tone" }] }]  -- only brands named in the answer
	brands jsonb not null default '[]',
	created_at timestamptz not null default now()
);
create index on public.run_sentiment (batch_id);
create index on public.run_sentiment (client_id);
alter table public.run_sentiment enable row level security;
revoke all on public.run_sentiment from anon, authenticated;

-- Dashboard payload now also carries sentiment for the runs it returns.
create or replace function public.client_dashboard(p_session text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
	with c as (
		select * from clients where id = session_client(p_session)
	),
	b as (
		select id, trigger, started_at, runs_expected, runs_failed
		from batches
		where client_id = (select id from c)
		order by started_at desc
		limit 52
	),
	r as (
		select * from runs where batch_id in (select id from b)
	)
	select case when not exists (select 1 from c) then '{"error":"session"}'::jsonb else jsonb_build_object(
		'client', (select jsonb_build_object(
			'name', name, 'domain', domain, 'competitors', competitors,
			'location_code', location_code, 'prompts', prompts,
			'offerings', coalesce(profile -> 'offerings', '[]'::jsonb),
			'branding', coalesce(profile -> 'branding', '{}'::jsonb),
			'domain_categories', coalesce(profile -> 'domain_categories', '{}'::jsonb),
			'category_order', coalesce(profile -> 'category_order', '[]'::jsonb),
			'prompt_tags', prompt_tags,
			-- Extra positioning labels for this client's vertical (core set lives in the dashboard).
			'sentiment_labels', coalesce(profile -> 'sentiment_labels', '[]'::jsonb),
			-- Weekly switch for this client, plus whether weekly runs happen at all.
			'weekly', jsonb_build_object('enabled', active, 'global', weekly_scrape_global())
		) from c),
		'batches', coalesce((select jsonb_agg(to_jsonb(b) order by b.started_at) from b), '[]'::jsonb),
		'runs', coalesce((select jsonb_agg(jsonb_build_object(
			'id', r.id, 'batch_id', r.batch_id, 'prompt', r.prompt, 'provider', r.provider,
			'model_version', r.model_version, 'brand_mentioned', r.brand_mentioned,
			'brand_cited', r.brand_cited, 'competitors_mentioned', r.competitors_mentioned,
			'competitors_cited', r.competitors_cited, 'created_at', r.created_at
		)) from r), '[]'::jsonb),
		'citations', coalesce((select jsonb_agg(jsonb_build_object(
			'run_id', x.run_id, 'position', x.position, 'domain', x.domain, 'url', x.url, 'title', x.title
		)) from citations x where x.run_id in (select id from r)), '[]'::jsonb),
		'fanout', coalesce((select jsonb_agg(jsonb_build_object(
			'run_id', s.run_id, 'domain', s.domain, 'url', s.url
		)) from search_results s where s.run_id in (select id from r)), '[]'::jsonb),
		'sentiment', coalesce((select jsonb_agg(jsonb_build_object(
			'run_id', s.run_id, 'is_list', s.is_list, 'list_entries', s.list_entries, 'brands', s.brands
		)) from run_sentiment s where s.run_id in (select id from r)), '[]'::jsonb),
		'insights', coalesce((select jsonb_agg(jsonb_build_object(
			'batch_id', i.batch_id, 'previous_batch_id', i.previous_batch_id, 'headline', i.headline,
			'summary', i.summary, 'content', i.content, 'created_at', i.created_at
		) order by i.created_at desc)
		from insights i where i.batch_id in (select id from b) and i.status = 'published'), '[]'::jsonb)
	) end;
$$;
