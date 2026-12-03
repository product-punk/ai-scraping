-- Admin control of prompts and runs.
--
-- * Prompts: admins add, remove (archive) and restore a client's prompts from /admin.
--   Removed prompts move to clients.archived_prompts: they stop being scraped but their
--   stored answers stay on the dashboard. Prompt text is the join key, so editing a
--   prompt's wording means removing it and adding the new wording.
-- * Extra runs on a client's request, on top of the standard Monday scrape (which stays a
--   cron in the GitHub workflow, with both switches, unchanged): "Run now" and one-off
--   scheduled runs create run_requests rows. Supabase starts the GitHub Actions workflow for
--   one client (workflow_dispatch via pg_net, token kept in Vault); the workflow marks the
--   request running / done / failed (scripts/run-request.ts). These ignore both switches.
-- * One-off runs: run_schedules rows with a run_at time. pg_cron calls dispatch_runs()
--   every 5 minutes to start the due ones.
-- * Clients: admins add a client (with its first dashboard login) or edit its details.
-- * admin_log: who changed what.
--
-- One-time setup after this migration: store a GitHub token (fine-grained, this repo only,
-- Actions: read and write) with `node scripts/client.ts runner token`.

create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron with schema pg_catalog;

-- ---------- Tables ----------

alter table public.clients add column if not exists archived_prompts text[] not null default '{}';

-- One-off scheduled runs. pending = waiting for run_at; fired = handed to run_requests.
create table public.run_schedules (
	id uuid primary key default gen_random_uuid(),
	client_id uuid not null references public.clients (id) on delete cascade,
	run_at timestamptz not null,
	note text,                      -- e.g. why the client asked
	pending boolean not null default true,
	fired_at timestamptz,
	created_by text not null,
	created_at timestamptz not null default now()
);
create index on public.run_schedules (run_at) where pending;
create index on public.run_schedules (client_id);

create table public.run_requests (
	id uuid primary key default gen_random_uuid(),
	client_id uuid not null references public.clients (id) on delete cascade,
	source text not null check (source in ('manual', 'once')),
	schedule_id uuid references public.run_schedules (id) on delete set null,
	requested_by text not null,
	status text not null default 'queued' check (status in ('queued', 'dispatched', 'running', 'done', 'failed', 'skipped')),
	message text,
	net_request_id bigint,   -- pg_net request id of the GitHub call
	gh_run_url text,
	batch_id uuid references public.batches (id) on delete set null,
	created_at timestamptz not null default now(),
	dispatched_at timestamptz,
	started_at timestamptz,
	finished_at timestamptz
);
create index on public.run_requests (client_id, created_at desc);
-- One active run per client.
create unique index run_requests_one_active on public.run_requests (client_id) where status in ('queued', 'dispatched', 'running');

create table public.admin_log (
	id bigserial primary key,
	created_at timestamptz not null default now(),
	admin text not null,
	client_id uuid references public.clients (id) on delete cascade,
	action text not null,
	detail jsonb not null default '{}'
);
create index on public.admin_log (client_id, created_at desc);

alter table public.run_schedules enable row level security;
alter table public.run_requests enable row level security;
alter table public.admin_log enable row level security;
revoke all on public.run_schedules, public.run_requests, public.admin_log from anon, authenticated;

-- Where workflow_dispatch goes. The token itself is in Vault (name github_dispatch_token).
insert into public.settings (key, value, updated_by)
values ('github_dispatch', '{"repo":"product-punk/ai-scraping","workflow":"weekly-ai-visibility.yml","ref":"main"}', 'migration')
on conflict (key) do nothing;

-- ---------- Starting GitHub runs ----------

-- Send one queued request to GitHub (workflow_dispatch). pg_net sends it after commit;
-- check_run_requests() reads GitHub's answer later.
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
	update run_requests set status = 'dispatched', dispatched_at = now(), net_request_id = net.http_post(
		url := format('https://api.github.com/repos/%s/actions/workflows/%s/dispatches', cfg ->> 'repo', cfg ->> 'workflow'),
		body := jsonb_build_object('ref', coalesce(cfg ->> 'ref', 'main'), 'inputs', jsonb_build_object(
			'client', c.slug,
			'request_id', r.id::text)),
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

-- Turn GitHub's answers and stuck requests into a status.
create or replace function public.check_run_requests()
returns void
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
begin
	-- GitHub answers 204 when it accepts a workflow_dispatch.
	update run_requests r set status = 'failed', finished_at = now(),
		message = case
			when h.status_code is null then 'Could not reach GitHub: ' || coalesce(h.error_msg, 'no response')
			when h.status_code in (401, 403) then 'GitHub refused the token (HTTP ' || h.status_code || '). Set a new one: node scripts/client.ts runner token'
			else 'GitHub refused the run (HTTP ' || h.status_code || '): ' || left(coalesce(h.content, ''), 300)
		end
	from net._http_response h
	where r.status = 'dispatched' and h.id = r.net_request_id
		and (h.status_code is null or h.status_code >= 300 or h.timed_out);

	update run_requests set status = 'failed', finished_at = now(),
		message = 'GitHub accepted the run but it never started (check the Actions tab).'
	where status = 'dispatched' and dispatched_at < now() - interval '30 minutes';

	update run_requests set status = 'failed', finished_at = now(),
		message = 'No result after 4 hours; the GitHub run probably stopped. Check its log.'
	where status = 'running' and started_at < now() - interval '4 hours';
end;
$$;

-- Called by pg_cron every 5 minutes: queue due one-off runs, send queued requests, check answers.
create or replace function public.dispatch_runs()
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
	s run_schedules%rowtype;
	queued int := 0;
	skipped int := 0;
	q record;
begin
	for s in select * from run_schedules where pending and run_at <= now() for update skip locked loop
		if exists (select 1 from run_requests where client_id = s.client_id and status in ('queued', 'dispatched', 'running')) then
			insert into run_requests (client_id, source, schedule_id, requested_by, status, message, finished_at)
			values (s.client_id, 'once', s.id, s.created_by, 'skipped', 'Another run for this client was still in progress.', now());
			skipped := skipped + 1;
		else
			insert into run_requests (client_id, source, schedule_id, requested_by) values (s.client_id, 'once', s.id, s.created_by);
			queued := queued + 1;
		end if;
		update run_schedules set pending = false, fired_at = now() where id = s.id;
	end loop;

	for q in select id from run_requests where status = 'queued' order by created_at loop
		perform dispatch_run_request(q.id);
	end loop;

	perform check_run_requests();
	return jsonb_build_object('queued', queued, 'skipped', skipped);
end;
$$;

revoke all on function public.dispatch_run_request(uuid), public.check_run_requests(), public.dispatch_runs() from public, anon, authenticated;
grant execute on function public.dispatch_runs() to service_role;

select cron.schedule('dispatch-ai-visibility-runs', '*/5 * * * *', 'select public.dispatch_runs()');

-- ---------- Browser-callable admin functions (session-gated) ----------

-- One client's prompts, schedules, recent runs and change log. Volatile: it also reads
-- GitHub's latest answers so the page shows fresh statuses.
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
			'keywords', coalesce((select jsonb_object_agg(k, v -> 'keyword') from jsonb_each(c.prompt_tags) t(k, v) where v ? 'keyword'), '{}'::jsonb)),
		'global', coalesce((select (value)::text::boolean from settings where key = 'weekly_scrape_enabled'), false),
		-- Pending one-off runs, soonest first.
		'schedules', coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'run_at', s.run_at, 'note', s.note,
			'created_by', s.created_by, 'created_at', s.created_at) order by s.run_at)
			from run_schedules s where s.client_id = c.id and s.pending), '[]'::jsonb),
		'requests', coalesce((select jsonb_agg(x order by x.created_at desc) from (
			select r.id, r.source, r.requested_by, r.status, r.message, r.gh_run_url, r.batch_id,
				r.created_at, r.dispatched_at, r.started_at, r.finished_at,
				(select count(*) from runs where batch_id = r.batch_id) as runs_saved,
				(select runs_expected from batches where id = r.batch_id) as runs_expected
			from run_requests r where r.client_id = c.id order by r.created_at desc limit 20) x), '[]'::jsonb),
		'log', coalesce((select jsonb_agg(x order by x.created_at desc) from (
			select created_at, admin, action, detail from admin_log where client_id = c.id order by created_at desc limit 20) x), '[]'::jsonb)
	);
end;
$$;

-- Prompts: p_action add | archive | restore | forget.
--   add:     new prompts are appended (a removed one is restored instead); p_keyword, when
--            given, becomes their primary keyword in prompt_tags.
--   archive: stop scraping; answers stay on the dashboard.
--   restore: back to active.
--   forget:  drop from the removed list (stored answers still stay).
create or replace function public.admin_prompts(p_session text, p_slug text, p_action text, p_prompts text[], p_keyword text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	c clients%rowtype;
	items text[];
	p text;
	hit text;
	added text[] := '{}';
	restored text[] := '{}';
	moved text[] := '{}';
	skipped text[] := '{}';
	kw text := nullif(trim(coalesce(p_keyword, '')), '');
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	if p_action not in ('add', 'archive', 'restore', 'forget') then return '{"error":"action"}'::jsonb; end if;
	select * into c from clients where slug = p_slug for update;
	if not found then return '{"error":"client"}'::jsonb; end if;

	-- Trim, drop blanks and repeats (case-insensitive), keep order.
	select coalesce(array_agg(t order by first_pos), '{}') into items from (
		select (array_agg(trim(regexp_replace(x, '\s+', ' ', 'g')) order by ord))[1] as t, min(ord) as first_pos
		from unnest(coalesce(p_prompts, '{}')) with ordinality u(x, ord)
		where trim(coalesce(x, '')) <> ''
		group by lower(trim(regexp_replace(x, '\s+', ' ', 'g')))
	) d;
	if cardinality(items) = 0 then return '{"error":"empty"}'::jsonb; end if;

	if p_action = 'add' then
		if exists (select 1 from unnest(items) t where length(t) > 500) then return '{"error":"too_long"}'::jsonb; end if;
		if kw is not null and length(kw) > 120 then return '{"error":"keyword"}'::jsonb; end if;
		foreach p in array items loop
			if exists (select 1 from unnest(c.prompts) a where lower(a) = lower(p)) then
				skipped := skipped || p;
				continue;
			end if;
			select a into hit from unnest(c.archived_prompts) a where lower(a) = lower(p) limit 1;
			if hit is not null then
				c.archived_prompts := array_remove(c.archived_prompts, hit);
				c.prompts := c.prompts || hit;
				restored := restored || hit;
				p := hit;
			else
				c.prompts := c.prompts || p;
				added := added || p;
			end if;
			if kw is not null then
				c.prompt_tags := jsonb_set(c.prompt_tags, array[p],
					coalesce(c.prompt_tags -> p, '{}'::jsonb) || jsonb_build_object('keyword', kw,
						'keywords', (select to_jsonb(array(select distinct e from unnest(
							coalesce(array(select jsonb_array_elements_text(c.prompt_tags -> p -> 'keywords')), '{}') || kw) e)))));
			end if;
		end loop;
		if cardinality(c.prompts) > 500 then return '{"error":"too_many"}'::jsonb; end if;
	elsif p_action = 'archive' then
		foreach p in array items loop
			select a into hit from unnest(c.prompts) a where a = p limit 1;
			if hit is null then skipped := skipped || p; continue; end if;
			c.prompts := array_remove(c.prompts, hit);
			if not hit = any (c.archived_prompts) then c.archived_prompts := c.archived_prompts || hit; end if;
			moved := moved || hit;
		end loop;
		if cardinality(c.prompts) = 0 then return '{"error":"last_prompt"}'::jsonb; end if;
	elsif p_action = 'restore' then
		foreach p in array items loop
			select a into hit from unnest(c.archived_prompts) a where a = p limit 1;
			if hit is null then skipped := skipped || p; continue; end if;
			c.archived_prompts := array_remove(c.archived_prompts, hit);
			if not hit = any (c.prompts) then c.prompts := c.prompts || hit; end if;
			moved := moved || hit;
		end loop;
	else -- forget
		foreach p in array items loop
			if not p = any (c.archived_prompts) then skipped := skipped || p; continue; end if;
			c.archived_prompts := array_remove(c.archived_prompts, p);
			moved := moved || p;
		end loop;
	end if;

	update clients set prompts = c.prompts, archived_prompts = c.archived_prompts, prompt_tags = c.prompt_tags, updated_at = now()
	where id = c.id;
	if cardinality(added) + cardinality(restored) + cardinality(moved) > 0 then
		insert into admin_log (admin, client_id, action, detail) values (who, c.id, 'prompts.' || p_action,
			jsonb_strip_nulls(jsonb_build_object('prompts', to_jsonb(added || restored || moved), 'keyword', kw)));
	end if;
	return jsonb_build_object('added', to_jsonb(added), 'restored', to_jsonb(restored), 'changed', to_jsonb(moved),
		'skipped', to_jsonb(skipped), 'prompts', cardinality(c.prompts));
end;
$$;

-- "Run now": always allowed (ignores both weekly switches), one active run per client.
create or replace function public.admin_request_run(p_session text, p_slug text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	c clients%rowtype;
	rid uuid;
	st text;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	select * into c from clients where slug = p_slug;
	if not found then return '{"error":"client"}'::jsonb; end if;
	if cardinality(c.prompts) = 0 then return '{"error":"no_prompts"}'::jsonb; end if;
	perform check_run_requests();
	select status into st from run_requests where client_id = c.id and status in ('queued', 'dispatched', 'running') limit 1;
	if st is not null then return jsonb_build_object('error', 'busy', 'status', st); end if;
	insert into run_requests (client_id, source, requested_by) values (c.id, 'manual', 'admin:' || who) returning id into rid;
	insert into admin_log (admin, client_id, action, detail) values (who, c.id, 'run.manual', jsonb_build_object('request_id', rid));
	perform dispatch_run_request(rid);
	return (select jsonb_build_object('id', id, 'status', status, 'message', message) from run_requests where id = rid);
end;
$$;

-- Schedule a one-off run (or move a pending one). p_schedule: {id?, run_at (ISO), note?}.
create or replace function public.admin_save_schedule(p_session text, p_slug text, p_schedule jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	cid uuid;
	sid uuid := nullif(p_schedule ->> 'id', '')::uuid;
	at timestamptz;
	nt text := nullif(trim(coalesce(p_schedule ->> 'note', '')), '');
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	select id into cid from clients where slug = p_slug;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	begin
		at := (p_schedule ->> 'run_at')::timestamptz;
	exception when others then
		return '{"error":"run_at"}'::jsonb;
	end;
	if at is null then return '{"error":"run_at"}'::jsonb; end if;
	if at < now() then return '{"error":"past"}'::jsonb; end if;
	if nt is not null and length(nt) > 300 then return '{"error":"note"}'::jsonb; end if;
	if sid is null then
		insert into run_schedules (client_id, run_at, note, created_by) values (cid, at, nt, 'admin:' || who) returning id into sid;
	else
		update run_schedules set run_at = at, note = nt where id = sid and client_id = cid and pending;
		if not found then return '{"error":"schedule"}'::jsonb; end if;
	end if;
	insert into admin_log (admin, client_id, action, detail)
	values (who, cid, 'schedule.save', jsonb_strip_nulls(jsonb_build_object('run_at', at, 'note', nt)));
	return jsonb_build_object('id', sid, 'run_at', at);
end;
$$;

create or replace function public.admin_delete_schedule(p_session text, p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	s run_schedules%rowtype;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	delete from run_schedules where id = p_id and pending returning * into s;
	if s.id is null then return '{"error":"schedule"}'::jsonb; end if;
	insert into admin_log (admin, client_id, action, detail)
	values (who, s.client_id, 'schedule.delete', jsonb_build_object('run_at', s.run_at));
	return jsonb_build_object('deleted', p_id);
end;
$$;

-- Overview: as before, plus each client's next one-off run, removed-prompt count and latest admin run.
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
				'include_openai', c.include_openai,
				'location_code', c.location_code,
				'created_at', c.created_at,
				'prompts', coalesce(array_length(c.prompts, 1), 0),
				'archived', coalesce(array_length(c.archived_prompts, 1), 0),
				'competitors', jsonb_array_length(c.competitors),
				'batches', (select count(*) from batches b where b.client_id = c.id),
				'last_batch', (
					select jsonb_build_object('id', b.id, 'started_at', b.started_at, 'finished_at', b.finished_at,
						'runs_expected', b.runs_expected, 'runs_failed', b.runs_failed, 'trigger', b.trigger,
						'runs_saved', (select count(*) from runs r where r.batch_id = b.id))
					from batches b where b.client_id = c.id order by b.started_at desc limit 1
				),
				'next_once', (select min(s.run_at) from run_schedules s where s.client_id = c.id and s.pending),
				'run', (
					select jsonb_build_object('status', r.status, 'source', r.source, 'created_at', r.created_at, 'message', r.message)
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

revoke all on function public.admin_client(text, text), public.admin_prompts(text, text, text, text[], text),
	public.admin_request_run(text, text), public.admin_save_schedule(text, text, jsonb),
	public.admin_delete_schedule(text, uuid) from public;
grant execute on function public.admin_client(text, text), public.admin_prompts(text, text, text, text[], text),
	public.admin_request_run(text, text), public.admin_save_schedule(text, text, jsonb),
	public.admin_delete_schedule(text, uuid) to anon, authenticated;

-- ---------- Server-only (service_role): runner setup (client.ts runner ...) ----------

create or replace function public.set_github_dispatch_token(p_token text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	sid uuid;
begin
	if p_token is null or length(trim(p_token)) < 20 then raise exception 'token looks too short'; end if;
	select id into sid from vault.secrets where name = 'github_dispatch_token';
	if sid is null then
		perform vault.create_secret(trim(p_token), 'github_dispatch_token', 'GitHub token for workflow_dispatch (Actions: read and write, tracker repo only)');
	else
		perform vault.update_secret(sid, trim(p_token));
	end if;
	return '{"saved":true}'::jsonb;
end;
$$;

create or replace function public.runner_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
	has_token boolean := false;
	job jsonb;
begin
	begin
		select exists (select 1 from vault.decrypted_secrets where name = 'github_dispatch_token') into has_token;
	exception when others then has_token := false;
	end;
	begin
		select jsonb_build_object('schedule', schedule, 'active', active) into job from cron.job where jobname = 'dispatch-ai-visibility-runs';
	exception when others then job := null;
	end;
	return jsonb_build_object(
		'token_set', has_token,
		'dispatch', (select value from settings where key = 'github_dispatch'),
		'cron', job,
		'recent', coalesce((select jsonb_agg(x order by x.created_at desc) from (
			select c.slug, r.source, r.status, r.message, r.created_at from run_requests r join clients c on c.id = r.client_id
			order by r.created_at desc limit 10) x), '[]'::jsonb));
end;
$$;

revoke all on function public.set_github_dispatch_token(text), public.runner_status() from public, anon, authenticated;
grant execute on function public.set_github_dispatch_token(text), public.runner_status() to service_role;

-- ---------- Add or edit a client from /admin ----------

-- Random 16-character password (same alphabet and rejection sampling as admin_reset_password).
create or replace function public.random_password()
returns text
language plpgsql
volatile
set search_path = public, extensions
as $$
declare
	alphabet constant text := 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
	pw text := '';
	b bytea;
	i int;
begin
	while length(pw) < 16 loop
		b := gen_random_bytes(32);
		for i in 0..31 loop
			if get_byte(b, i) < 220 and length(pw) < 16 then
				pw := pw || substr(alphabet, (get_byte(b, i) % 55) + 1, 1);
			end if;
		end loop;
	end loop;
	return pw;
end;
$$;
revoke all on function public.random_password() from public, anon, authenticated;

-- The fixed site types a client category can sit under (scripts/categorise-instructions.md).
create or replace function public.site_types()
returns text[]
language sql
immutable
as $$
	select array['Technology / SaaS', 'AI / Machine Learning', 'Marketing / SEO / Growth', 'Finance / Crypto / Investing',
		'Business / Startups', 'Health / Fitness / Wellness', 'Travel / Hospitality', 'Real Estate / Property',
		'News / Media / Magazine', 'Gaming / Entertainment', 'Education / Learning', 'E-commerce / Shopping',
		'Home / Lifestyle', 'Local Services', 'General Blog / Multi-topic', 'Other'];
$$;

-- p_mode 'create' | 'update'. p_client (same fields as clients/<slug>.json for scripts/client.ts):
--   slug, name, domain, aliases[], location_code, language_code, include_openai,
--   competitors: [{name, domains[], aliases[]}]  (the client-declared list)
--   prompts[] (create only; afterwards prompts are managed with admin_prompts)
--   prompt_tags: {"<exact prompt>": {id, keyword, keywords[], offering, intent, location, product,
--                 topic, audience, stage, prompt_type, constraint}}  (merged per prompt)
--   profile: {business_type, offerings: [{name, keywords[]}], notes, legacy_names[],
--             sentiment_labels[], client_categories: [{name, site_type}], competitor_categories[],
--             branding: {primary, accent}}  (merged into the stored profile; omitted keys kept)
--   username (create only, default = slug), active (create only, default false)
-- Found competitors (declared=false) and spellings/sites added to declared ones are kept.
-- Create returns the first dashboard login's password once.
create or replace function public.admin_save_client(p_session text, p_mode text, p_client jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
	who text := admin_session_user(p_session);
	v_slug text := lower(trim(coalesce(p_client ->> 'slug', '')));
	v_name text := trim(coalesce(p_client ->> 'name', ''));
	v_domain text := lower(regexp_replace(regexp_replace(regexp_replace(trim(coalesce(p_client ->> 'domain', '')), '^https?://', '', 'i'), '^www\.', '', 'i'), '/.*$', ''));
	v_aliases text[];
	v_prompts text[];
	v_loc int;
	v_lang text := lower(coalesce(nullif(trim(p_client ->> 'language_code'), ''), 'en'));
	v_openai boolean := coalesce((p_client ->> 'include_openai')::boolean, true);
	v_comps jsonb := '[]'::jsonb;
	v_tags jsonb := '{}'::jsonb;
	v_prof jsonb := '{}'::jsonb;
	in_prof jsonb := coalesce(p_client -> 'profile', '{}'::jsonb);
	c clients%rowtype;
	comp jsonb;
	old jsonb;
	k text;
	v jsonb;
	cats text[];
	cid uuid;
	uname text;
	pw text;
	tag_keys constant text[] := array['id', 'keyword', 'keywords', 'offering', 'intent', 'location', 'product', 'topic', 'audience', 'stage', 'prompt_type', 'constraint'];
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	if p_mode not in ('create', 'update') then return '{"error":"action"}'::jsonb; end if;
	if v_slug !~ '^[a-z0-9][a-z0-9-]{1,48}$' then return '{"error":"slug"}'::jsonb; end if;
	if v_name = '' or length(v_name) > 120 then return '{"error":"name"}'::jsonb; end if;
	if v_domain !~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$' then return '{"error":"domain"}'::jsonb; end if;
	begin
		v_loc := coalesce((p_client ->> 'location_code')::int, 2840);
	exception when others then return '{"error":"location"}'::jsonb;
	end;
	if v_loc < 1000 or v_loc > 9999999 then return '{"error":"location"}'::jsonb; end if;
	if v_lang !~ '^[a-z]{2}$' then return '{"error":"language"}'::jsonb; end if;
	v_aliases := array(select distinct trim(a) from jsonb_array_elements_text(coalesce(p_client -> 'aliases', '[]')) a where trim(a) <> '');

	select * into c from clients where slug = v_slug;
	if p_mode = 'create' and c.id is not null then return '{"error":"exists"}'::jsonb; end if;
	if p_mode = 'update' and c.id is null then return '{"error":"client"}'::jsonb; end if;

	-- Declared competitors from the form, merged with what's stored (as in client.ts mergeCompetitors).
	for comp in select * from jsonb_array_elements(coalesce(p_client -> 'competitors', '[]')) loop
		if trim(coalesce(comp ->> 'name', '')) = '' then continue; end if;
		if length(regexp_replace(comp ->> 'name', '[^A-Za-z0-9]', '', 'g')) < 3 then return jsonb_build_object('error', 'competitor', 'name', comp ->> 'name'); end if;
		if exists (select 1 from jsonb_array_elements(v_comps) d where lower(d ->> 'name') = lower(trim(comp ->> 'name'))) then continue; end if;
		select e into old from jsonb_array_elements(coalesce(c.competitors, '[]')) e
		where coalesce((e ->> 'declared')::boolean, true) and lower(trim(e ->> 'name')) = lower(trim(comp ->> 'name')) limit 1;
		v_comps := v_comps || jsonb_build_array(jsonb_build_object(
			'name', trim(comp ->> 'name'),
			'domains', to_jsonb(array(select distinct lower(regexp_replace(regexp_replace(trim(d), '^https?://(www\.)?', '', 'i'), '/.*$', ''))
				from jsonb_array_elements_text(coalesce(comp -> 'domains', '[]') || coalesce(old -> 'domains', '[]')) d where trim(d) <> '')),
			'aliases', to_jsonb(array(select distinct trim(a) from jsonb_array_elements_text(coalesce(comp -> 'aliases', '[]') || coalesce(old -> 'aliases', '[]')) a where trim(a) <> '')),
			'declared', true));
	end loop;
	v_comps := v_comps || coalesce((select jsonb_agg(e) from jsonb_array_elements(coalesce(c.competitors, '[]')) e
		where (e ->> 'declared') = 'false'
		and not exists (select 1 from jsonb_array_elements(v_comps) d where lower(d ->> 'name') = lower(e ->> 'name'))), '[]'::jsonb);

	-- Profile: only known keys, checked; merged over what's stored.
	if in_prof ? 'business_type' then v_prof := v_prof || jsonb_build_object('business_type', left(trim(in_prof ->> 'business_type'), 60)); end if;
	if in_prof ? 'notes' then v_prof := v_prof || jsonb_build_object('notes', left(coalesce(in_prof ->> 'notes', ''), 5000)); end if;
	foreach k in array array['legacy_names', 'sentiment_labels', 'competitor_categories'] loop
		if in_prof ? k then
			v_prof := v_prof || jsonb_build_object(k, to_jsonb(array(select distinct trim(x) from jsonb_array_elements_text(coalesce(in_prof -> k, '[]')) x where trim(x) <> '')));
		end if;
	end loop;
	if in_prof ? 'offerings' then
		v_prof := v_prof || jsonb_build_object('offerings', coalesce((select jsonb_agg(jsonb_build_object('name', trim(o ->> 'name'),
			'keywords', to_jsonb(array(select distinct lower(trim(x)) from jsonb_array_elements_text(coalesce(o -> 'keywords', '[]')) x where trim(x) <> ''))))
			from jsonb_array_elements(in_prof -> 'offerings') o where trim(coalesce(o ->> 'name', '')) <> ''), '[]'::jsonb));
	end if;
	if in_prof ? 'client_categories' then
		if exists (select 1 from jsonb_array_elements(in_prof -> 'client_categories') x where not ((x ->> 'site_type') = any (site_types()))) then
			return '{"error":"site_type"}'::jsonb;
		end if;
		v_prof := v_prof || jsonb_build_object('client_categories', coalesce((select jsonb_agg(jsonb_build_object('name', trim(x ->> 'name'), 'site_type', x ->> 'site_type'))
			from jsonb_array_elements(in_prof -> 'client_categories') x where trim(coalesce(x ->> 'name', '')) <> '' and trim(x ->> 'name') <> 'Other'), '[]'::jsonb)
			|| '[{"name":"Other","site_type":"Other"}]'::jsonb);
	end if;
	cats := array(select x ->> 'name' from jsonb_array_elements(coalesce(v_prof -> 'client_categories', c.profile -> 'client_categories', '[]')) x);
	if v_prof ? 'competitor_categories' and exists (select 1 from jsonb_array_elements_text(v_prof -> 'competitor_categories') x where not x = any (cats)) then
		return '{"error":"competitor_categories"}'::jsonb;
	end if;
	if in_prof ? 'branding' then
		if coalesce(in_prof -> 'branding' ->> 'primary', '#000000') !~ '^#[0-9a-fA-F]{6}$' or coalesce(in_prof -> 'branding' ->> 'accent', '#000000') !~ '^#[0-9a-fA-F]{6}$' then
			return '{"error":"colour"}'::jsonb;
		end if;
		-- Keep the icon and anything else brand.ts stored.
		v_prof := v_prof || jsonb_build_object('branding', coalesce(c.profile -> 'branding', '{}'::jsonb) || jsonb_strip_nulls(jsonb_build_object(
			'primary', in_prof -> 'branding' ->> 'primary', 'accent', in_prof -> 'branding' ->> 'accent')));
	end if;

	if p_mode = 'create' then
		v_prompts := array(select t from (
			select (array_agg(trim(regexp_replace(x, '\s+', ' ', 'g')) order by ord))[1] t, min(ord) o
			from jsonb_array_elements_text(coalesce(p_client -> 'prompts', '[]')) with ordinality u(x, ord)
			where trim(x) <> '' group by lower(trim(regexp_replace(x, '\s+', ' ', 'g')))) d order by o);
		if cardinality(v_prompts) = 0 then return '{"error":"empty"}'::jsonb; end if;
		if exists (select 1 from unnest(v_prompts) t where length(t) > 500) then return '{"error":"too_long"}'::jsonb; end if;
		if cardinality(v_prompts) > 500 then return '{"error":"too_many"}'::jsonb; end if;
	else
		v_prompts := c.prompts || c.archived_prompts;
	end if;

	-- Prompt tags for prompts this client has, known keys only, merged per prompt.
	for k, v in select key, value from jsonb_each(coalesce(p_client -> 'prompt_tags', '{}'::jsonb)) loop
		if not k = any (v_prompts) or jsonb_typeof(v) <> 'object' then continue; end if;
		v_tags := v_tags || jsonb_build_object(k, coalesce(c.prompt_tags -> k, '{}'::jsonb) || jsonb_strip_nulls(coalesce(
			(select jsonb_object_agg(t.key, t.value) from jsonb_each(v) t where t.key = any (tag_keys) and t.value not in ('""'::jsonb, '[]'::jsonb)), '{}'::jsonb)));
	end loop;

	if p_mode = 'create' then
		uname := lower(trim(coalesce(nullif(p_client ->> 'username', ''), v_slug)));
		if uname !~ '^[a-z0-9][a-z0-9._-]{2,63}$' then return '{"error":"username"}'::jsonb; end if;
		if exists (select 1 from dashboard_users where username = uname) then return '{"error":"username_taken"}'::jsonb; end if;
		insert into clients (slug, name, domain, aliases, competitors, prompts, prompt_tags, profile, location_code, language_code, include_openai, active)
		values (v_slug, v_name, v_domain, v_aliases, v_comps, v_prompts, v_tags, v_prof, v_loc, v_lang, v_openai, coalesce((p_client ->> 'active')::boolean, false))
		returning id into cid;
		pw := random_password();
		insert into dashboard_users (client_id, username, password_hash) values (cid, uname, crypt(pw, gen_salt('bf', 10)));
		insert into admin_log (admin, client_id, action, detail) values (who, cid, 'client.create',
			jsonb_build_object('prompts', cardinality(v_prompts), 'competitors', jsonb_array_length(v_comps), 'username', uname));
		return jsonb_build_object('slug', v_slug, 'username', uname, 'password', pw);
	end if;

	update clients set name = v_name, domain = v_domain, aliases = v_aliases, competitors = v_comps,
		location_code = v_loc, language_code = v_lang, include_openai = v_openai,
		prompt_tags = prompt_tags || v_tags, profile = profile || v_prof, updated_at = now()
	where id = c.id;
	insert into admin_log (admin, client_id, action, detail) values (who, c.id, 'client.update',
		jsonb_build_object('competitors', jsonb_array_length(v_comps), 'tagged_prompts', (select count(*) from jsonb_object_keys(v_tags))));
	return jsonb_build_object('slug', v_slug);
end;
$$;
revoke all on function public.admin_save_client(text, text, jsonb) from public;
grant execute on function public.admin_save_client(text, text, jsonb) to anon, authenticated;
