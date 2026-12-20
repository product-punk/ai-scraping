-- Google AI Overview (AIO), tracked per keyword.
--
-- People search Google with keywords, not prompts, so AIO has its own keyword list per client
-- (aio_keywords) instead of reusing clients.prompts. Each AIO scrape is its own batch
-- (batches.kind = 'aio') with one run per keyword (runs.provider = 'google-aio'; runs.prompt
-- holds the keyword), so ChatGPT and AIO keep separate "latest scrape" views on the dashboard.
--
-- * runs.aio_shown: did Google show an AI Overview for the keyword ("Triggers AI Overview"
--   column on the dashboard keyword report and the admin keyword list).
-- * runs.organic_rank / organic_url: the client's best position in the normal results (top 10),
--   from the same SERP call. search_results holds that page's organic results for AIO runs.
-- * citations.kind: 'inline' (a link inside the AI Overview text) or 'reference' (a source card);
--   null for ChatGPT / OpenAI runs.
-- * clients.aio_active: this client's Monday AIO switch. Off for every client by default. The
--   Monday AIO scrape also needs the global weekly switch (settings.weekly_scrape_enabled).
-- * run_requests.kind: an admin "Run now" for ChatGPT ('chat') or AIO ('aio').

-- ---------- Tables ----------

create table public.aio_keywords (
	id uuid primary key default gen_random_uuid(),
	client_id uuid not null references public.clients (id) on delete cascade,
	keyword text not null check (length(keyword) between 1 and 200),
	archived boolean not null default false,
	position integer not null default 0,
	created_by text,
	created_at timestamptz not null default now(),
	archived_at timestamptz
);
create unique index aio_keywords_client_keyword on public.aio_keywords (client_id, lower(keyword));
create index on public.aio_keywords (client_id, archived, position);
alter table public.aio_keywords enable row level security;
revoke all on public.aio_keywords from anon, authenticated;

alter table public.clients add column if not exists aio_active boolean not null default false;
alter table public.batches add column if not exists kind text not null default 'chat' check (kind in ('chat', 'aio'));
alter table public.runs
	add column if not exists aio_shown boolean,
	add column if not exists organic_rank integer,
	add column if not exists organic_url text;
alter table public.citations add column if not exists kind text check (kind in ('inline', 'reference'));
alter table public.run_requests add column if not exists kind text not null default 'chat' check (kind in ('chat', 'aio'));

-- ---------- Starting GitHub runs: pass kind = aio to the workflow ----------

-- As in 20261203000000_admin_runs.sql, plus the 'kind' workflow input for AIO runs. ChatGPT runs
-- send no 'kind' so they keep working with a workflow file that predates it.
create or replace function public.dispatch_run_request(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
	r run_requests%rowtype;
	c clients%rowtype;
	cfg jsonb;
	tok text;
	inputs jsonb;
begin
	select * into r from run_requests where id = p_id and status = 'queued' for update;
	if not found then return; end if;
	select * into c from clients where id = r.client_id;
	select value into cfg from settings where key = 'github_dispatch';
	begin
		select decrypted_secret into tok from vault.decrypted_secrets where name = 'github_dispatch_token' limit 1;
	exception when others then
		tok := null;
	end;
	if tok is null or cfg is null then
		update run_requests set status = 'failed', finished_at = now(),
			message = 'GitHub token not set up. Run: node scripts/client.ts runner token'
		where id = p_id;
		return;
	end if;
	inputs := jsonb_build_object('client', c.slug, 'request_id', r.id::text);
	if r.kind = 'aio' then inputs := inputs || jsonb_build_object('kind', 'aio'); end if;
	update run_requests set status = 'dispatched', dispatched_at = now(), net_request_id = net.http_post(
		url := format('https://api.github.com/repos/%s/actions/workflows/%s/dispatches', cfg ->> 'repo', cfg ->> 'workflow'),
		body := jsonb_build_object('ref', coalesce(cfg ->> 'ref', 'main'), 'inputs', inputs),
		headers := jsonb_build_object(
			'Authorization', 'Bearer ' || tok,
			'Accept', 'application/vnd.github+json',
			'X-GitHub-Api-Version', '2022-11-28',
			'User-Agent', 'ai-visibility-tracker',
			'Content-Type', 'application/json'),
		timeout_milliseconds := 10000)
	where id = p_id;
end;
$$;
revoke all on function public.dispatch_run_request(uuid) from public, anon, authenticated;

-- ---------- Admin: keywords, AIO switch, AIO "Run now" ----------

-- AIO keywords: p_action add | archive | restore | forget (same meaning as admin_prompts).
create or replace function public.admin_keywords(p_session text, p_slug text, p_action text, p_keywords text[])
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	cid uuid;
	items text[];
	k text;
	row_id uuid;
	was_archived boolean;
	next_pos int;
	added text[] := '{}';
	restored text[] := '{}';
	moved text[] := '{}';
	skipped text[] := '{}';
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	if p_action not in ('add', 'archive', 'restore', 'forget') then return '{"error":"action"}'::jsonb; end if;
	select id into cid from clients where slug = p_slug for update;
	if cid is null then return '{"error":"client"}'::jsonb; end if;

	-- Trim, collapse spaces, drop blanks and repeats (case-insensitive), keep order.
	select coalesce(array_agg(t order by first_pos), '{}') into items from (
		select (array_agg(trim(regexp_replace(x, '\s+', ' ', 'g')) order by ord))[1] as t, min(ord) as first_pos
		from unnest(coalesce(p_keywords, '{}')) with ordinality u(x, ord)
		where trim(coalesce(x, '')) <> ''
		group by lower(trim(regexp_replace(x, '\s+', ' ', 'g')))
	) d;
	if cardinality(items) = 0 then return '{"error":"empty"}'::jsonb; end if;

	if p_action = 'add' then
		if exists (select 1 from unnest(items) t where length(t) > 200) then return '{"error":"kw_too_long"}'::jsonb; end if;
		select coalesce(max(position), 0) into next_pos from aio_keywords where client_id = cid;
		foreach k in array items loop
			select id, archived into row_id, was_archived from aio_keywords where client_id = cid and lower(keyword) = lower(k);
			if row_id is null then
				next_pos := next_pos + 1;
				insert into aio_keywords (client_id, keyword, position, created_by) values (cid, k, next_pos, 'admin:' || who);
				added := added || k;
			elsif was_archived then
				update aio_keywords set archived = false, archived_at = null where id = row_id;
				restored := restored || k;
			else
				skipped := skipped || k;
			end if;
		end loop;
		if (select count(*) from aio_keywords where client_id = cid and not archived) > 500 then
			raise exception 'too_many' using errcode = 'P0001';
		end if;
	elsif p_action = 'archive' then
		foreach k in array items loop
			update aio_keywords set archived = true, archived_at = now() where client_id = cid and keyword = k and not archived returning id into row_id;
			if row_id is null then skipped := skipped || k; else moved := moved || k; end if;
			row_id := null;
		end loop;
	elsif p_action = 'restore' then
		foreach k in array items loop
			update aio_keywords set archived = false, archived_at = null where client_id = cid and keyword = k and archived returning id into row_id;
			if row_id is null then skipped := skipped || k; else moved := moved || k; end if;
			row_id := null;
		end loop;
	else -- forget: only removed keywords; their stored runs stay on the dashboard
		foreach k in array items loop
			delete from aio_keywords where client_id = cid and keyword = k and archived returning id into row_id;
			if row_id is null then skipped := skipped || k; else moved := moved || k; end if;
			row_id := null;
		end loop;
	end if;

	if cardinality(added) + cardinality(restored) + cardinality(moved) > 0 then
		insert into admin_log (admin, client_id, action, detail)
		values (who, cid, 'keywords.' || p_action, jsonb_build_object('keywords', to_jsonb(added || restored || moved)));
	end if;
	return jsonb_build_object('added', to_jsonb(added), 'restored', to_jsonb(restored), 'changed', to_jsonb(moved),
		'skipped', to_jsonb(skipped), 'keywords', (select count(*) from aio_keywords where client_id = cid and not archived));
exception when raise_exception then
	if sqlerrm = 'too_many' then return '{"error":"kw_too_many"}'::jsonb; end if;
	raise;
end;
$$;

-- This client's Monday AIO switch (off by default).
create or replace function public.admin_set_client_aio(p_session text, p_slug text, p_enabled boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	cid uuid;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	update clients set aio_active = coalesce(p_enabled, false), updated_at = now() where slug = p_slug returning id into cid;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	insert into admin_log (admin, client_id, action, detail) values (who, cid, 'aio.weekly', jsonb_build_object('enabled', coalesce(p_enabled, false)));
	return jsonb_build_object('slug', p_slug, 'enabled', coalesce(p_enabled, false));
end;
$$;

-- "Run now" for ChatGPT (p_kind 'chat', the default) or Google AI Overview ('aio').
-- Ignores both weekly switches; one active run per client.
drop function if exists public.admin_request_run(text, text);
create or replace function public.admin_request_run(p_session text, p_slug text, p_kind text default 'chat')
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	c clients%rowtype;
	k text := coalesce(nullif(p_kind, ''), 'chat');
	rid uuid;
	st text;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	if k not in ('chat', 'aio') then return '{"error":"action"}'::jsonb; end if;
	select * into c from clients where slug = p_slug;
	if not found then return '{"error":"client"}'::jsonb; end if;
	if k = 'chat' and cardinality(c.prompts) = 0 then return '{"error":"no_prompts"}'::jsonb; end if;
	if k = 'aio' and not exists (select 1 from aio_keywords where client_id = c.id and not archived) then return '{"error":"no_keywords"}'::jsonb; end if;
	perform check_run_requests();
	select status into st from run_requests where client_id = c.id and status in ('queued', 'dispatched', 'running') limit 1;
	if st is not null then return jsonb_build_object('error', 'busy', 'status', st); end if;
	insert into run_requests (client_id, source, requested_by, kind) values (c.id, 'manual', 'admin:' || who, k) returning id into rid;
	insert into admin_log (admin, client_id, action, detail) values (who, c.id, 'run.manual', jsonb_build_object('request_id', rid, 'kind', k));
	perform dispatch_run_request(rid);
	return (select jsonb_build_object('id', id, 'status', status, 'message', message, 'kind', kind) from run_requests where id = rid);
end;
$$;

-- As in 20261203000000_admin_runs.sql, plus the AIO switch and keywords, and each request's kind.
create or replace function public.admin_client(p_session text, p_slug text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	c clients%rowtype;
begin
	if admin_session_user(p_session) is null then return '{"error":"session"}'::jsonb; end if;
	select * into c from clients where slug = p_slug;
	if not found then return '{"error":"client"}'::jsonb; end if;
	perform check_run_requests();
	return jsonb_build_object(
		'client', jsonb_build_object('slug', c.slug, 'name', c.name, 'domain', c.domain, 'active', c.active,
			'aliases', to_jsonb(c.aliases), 'location_code', c.location_code, 'language_code', c.language_code,
			'competitors', (select coalesce(jsonb_agg(e), '[]'::jsonb) from jsonb_array_elements(c.competitors) e where coalesce((e ->> 'declared')::boolean, true)),
			'found_competitors', (select count(*) from jsonb_array_elements(c.competitors) e where (e ->> 'declared') = 'false'),
			'profile', jsonb_strip_nulls(jsonb_build_object('business_type', c.profile -> 'business_type', 'offerings', c.profile -> 'offerings',
				'notes', c.profile -> 'notes', 'legacy_names', c.profile -> 'legacy_names', 'sentiment_labels', c.profile -> 'sentiment_labels',
				'client_categories', c.profile -> 'client_categories', 'competitor_categories', c.profile -> 'competitor_categories',
				'branding', c.profile -> 'branding')),
			'prompt_tags', c.prompt_tags,
			'include_openai', c.include_openai, 'prompts', to_jsonb(c.prompts), 'archived_prompts', to_jsonb(c.archived_prompts),
			'keywords', coalesce((select jsonb_object_agg(k, v -> 'keyword') from jsonb_each(c.prompt_tags) t(k, v) where v ? 'keyword'), '{}'::jsonb),
			'aio_active', c.aio_active,
			-- Each active keyword with whether its latest AIO run showed an AI Overview (null = not checked yet).
			'aio_keywords', coalesce((select jsonb_agg(jsonb_build_object('keyword', k.keyword, 'aio_shown', lr.aio_shown, 'checked_at', lr.created_at)
				order by k.position, k.created_at)
				from aio_keywords k
				left join lateral (select r.aio_shown, r.created_at from runs r
					where r.client_id = c.id and r.provider = 'google-aio' and lower(r.prompt) = lower(k.keyword)
					order by r.created_at desc limit 1) lr on true
				where k.client_id = c.id and not k.archived), '[]'::jsonb),
			'archived_aio_keywords', coalesce((select jsonb_agg(keyword order by archived_at desc nulls last) from aio_keywords where client_id = c.id and archived), '[]'::jsonb)),
		'global', coalesce((select (value)::text::boolean from settings where key = 'weekly_scrape_enabled'), false),
		'schedules', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'run_at', s.run_at, 'note', s.note,
			'created_by', s.created_by, 'created_at', s.created_at) order by s.run_at)
			from run_schedules s where s.client_id = c.id and s.pending), '[]'::jsonb),
		'requests', coalesce((select jsonb_agg(x order by x.created_at desc) from (
			select r.id, r.source, r.kind, r.requested_by, r.status, r.message, r.gh_run_url, r.batch_id,
				r.created_at, r.dispatched_at, r.started_at, r.finished_at,
				(select count(*) from runs where batch_id = r.batch_id) as runs_saved,
				(select runs_expected from batches where id = r.batch_id) as runs_expected
			from run_requests r where r.client_id = c.id order by r.created_at desc limit 20) x), '[]'::jsonb),
		'log', coalesce((select jsonb_agg(x order by x.created_at desc) from (
			select created_at, admin, action, detail from admin_log where client_id = c.id order by created_at desc limit 20) x), '[]'::jsonb)
	);
end;
$$;

-- As in 20261203000000_admin_runs.sql, plus each client's AIO switch, keyword count and last AIO scrape.
create or replace function public.admin_overview(p_session text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
	if admin_session_user(p_session) is null then
		return '{"error":"session"}'::jsonb;
	end if;
	return jsonb_build_object(
		'admin', admin_session_user(p_session),
		'global', (
			select jsonb_build_object('enabled', coalesce((value)::text::boolean, false), 'updated_at', updated_at, 'updated_by', updated_by)
			from settings where key = 'weekly_scrape_enabled'
		),
		'clients', coalesce((
			select jsonb_agg(jsonb_build_object(
				'id', c.id,
				'slug', c.slug,
				'name', c.name,
				'domain', c.domain,
				'active', c.active,
				'aio_active', c.aio_active,
				'include_openai', c.include_openai,
				'location_code', c.location_code,
				'created_at', c.created_at,
				'prompts', coalesce(array_length(c.prompts, 1), 0),
				'archived', coalesce(array_length(c.archived_prompts, 1), 0),
				'aio_keywords', (select count(*) from aio_keywords k where k.client_id = c.id and not k.archived),
				'competitors', jsonb_array_length(c.competitors),
				'batches', (select count(*) from batches b where b.client_id = c.id),
				'last_batch', (
					select jsonb_build_object('id', b.id, 'started_at', b.started_at, 'finished_at', b.finished_at,
						'runs_expected', b.runs_expected, 'runs_failed', b.runs_failed, 'trigger', b.trigger,
						'runs_saved', (select count(*) from runs r where r.batch_id = b.id))
					from batches b where b.client_id = c.id and b.kind = 'chat' order by b.started_at desc limit 1
				),
				'last_aio_batch', (
					select jsonb_build_object('id', b.id, 'started_at', b.started_at, 'finished_at', b.finished_at,
						'runs_expected', b.runs_expected, 'runs_failed', b.runs_failed, 'trigger', b.trigger,
						'runs_saved', (select count(*) from runs r where r.batch_id = b.id))
					from batches b where b.client_id = c.id and b.kind = 'aio' order by b.started_at desc limit 1
				),
				'next_once', (select min(s.run_at) from run_schedules s where s.client_id = c.id and s.pending),
				'run', (
					select jsonb_build_object('status', r.status, 'source', r.source, 'kind', r.kind, 'created_at', r.created_at, 'message', r.message)
					from run_requests r where r.client_id = c.id order by r.created_at desc limit 1
				),
				'sources', coalesce((select jsonb_agg(distinct r.provider) from runs r where r.client_id = c.id), '[]'::jsonb),
				'users', coalesce((
					select jsonb_agg(jsonb_build_object('username', u.username, 'last_login_at', u.last_login_at,
						'locked_until', u.locked_until, 'disabled', u.disabled, 'created_at', u.created_at) order by u.username)
					from dashboard_users u where u.client_id = c.id
				), '[]'::jsonb),
				'last_toggle', (
					select jsonb_build_object('username', l.username, 'enabled', l.enabled, 'created_at', l.created_at)
					from weekly_toggle_log l where l.client_id = c.id order by l.created_at desc limit 1
				)
			) order by c.name)
			from clients c
		), '[]'::jsonb),
		'toggles', coalesce((
			select jsonb_agg(t order by t.created_at desc) from (
				select l.created_at, l.username, l.enabled, c.slug, c.name
				from weekly_toggle_log l join clients c on c.id = l.client_id
				order by l.created_at desc limit 15
			) t
		), '[]'::jsonb)
	);
end;
$$;

revoke all on function public.admin_keywords(text, text, text, text[]), public.admin_set_client_aio(text, text, boolean),
	public.admin_request_run(text, text, text), public.admin_client(text, text), public.admin_overview(text) from public;
grant execute on function public.admin_keywords(text, text, text, text[]), public.admin_set_client_aio(text, text, boolean),
	public.admin_request_run(text, text, text), public.admin_client(text, text), public.admin_overview(text) to anon, authenticated;

-- ---------- Client dashboard ----------

-- As in 20261129010000_site_types.sql, plus the AIO keyword list, each batch's kind, the AIO
-- fields on runs and each citation's kind.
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
		-- The last 52 scrapes of each kind, so weekly AIO runs don't crowd out ChatGPT history.
		select id, trigger, started_at, runs_expected, runs_failed, kind from (
			select id, trigger, started_at, runs_expected, runs_failed, kind,
				row_number() over (partition by kind order by started_at desc) as n
			from batches
			where client_id = (select id from c)
		) x where n <= 52
	),
	r as (
		select * from runs where batch_id in (select id from b)
	)
	select case when not exists (select 1 from c) then '{"error":"session"}'::jsonb else jsonb_build_object(
		'client', (select jsonb_build_object(
			'name', name, 'domain', domain, 'competitors', competitors,
			'location_code', location_code, 'prompts', prompts,
			'aio_keywords', coalesce((select jsonb_agg(k.keyword order by k.position, k.created_at) from aio_keywords k where k.client_id = c.id and not k.archived), '[]'::jsonb),
			'offerings', coalesce(profile -> 'offerings', '[]'::jsonb),
			'branding', coalesce(profile -> 'branding', '{}'::jsonb),
			'domain_categories', coalesce(profile -> 'domain_categories', '{}'::jsonb),
			'category_order', coalesce(profile -> 'category_order', '[]'::jsonb),
			'domain_site_types', coalesce(profile -> 'domain_site_types', '{}'::jsonb),
			'prompt_tags', prompt_tags,
			'weekly', jsonb_build_object('enabled', active, 'global', weekly_scrape_global())
		) from c),
		'batches', coalesce((select jsonb_agg(to_jsonb(b) order by b.started_at) from b), '[]'::jsonb),
		'runs', coalesce((select jsonb_agg(jsonb_build_object(
			'id', r.id, 'batch_id', r.batch_id, 'prompt', r.prompt, 'provider', r.provider,
			'model_version', r.model_version, 'brand_mentioned', r.brand_mentioned,
			'brand_cited', r.brand_cited, 'competitors_mentioned', r.competitors_mentioned,
			'competitors_cited', r.competitors_cited, 'created_at', r.created_at,
			'aio_shown', r.aio_shown, 'organic_rank', r.organic_rank, 'organic_url', r.organic_url
		)) from r), '[]'::jsonb),
		'citations', coalesce((select jsonb_agg(jsonb_build_object(
			'run_id', x.run_id, 'position', x.position, 'domain', x.domain, 'url', x.url, 'title', x.title, 'kind', x.kind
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
revoke all on function public.client_dashboard(text) from public;
grant execute on function public.client_dashboard(text) to anon, authenticated;
