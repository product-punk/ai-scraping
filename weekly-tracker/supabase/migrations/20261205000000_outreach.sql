-- Outreach: one row per site (registrable domain) that a client's answers cite or that
-- ChatGPT's searches surfaced (fan-out). Built by scripts/outreach.ts:
--   * refresh (run by hand, about monthly; no AI): counts, top URLs, first/last seen, auto priority.
--   * review (headless Claude Code, never an API model): what kind of site it is. Only
--     "Content publisher" sites (blogs, niche informational sites, industry guides, smaller
--     publishers) are outreach targets; government sites, big publishers, platforms,
--     directories, business sites, the client's own site and competitors are not.
-- The team manages the plan on /admin (status, priority and relevance overrides, notes).
-- Clients see it on the dashboard's Outreach tab, without notes, reasons or "declined".
--
-- Priority (auto, from counts; admin can override):
--   P1 = cited in 3+ answers, P2 = cited in 1-2 answers, P3 = only surfaced in fan-out.
-- Status: planned -> sent -> in_touch -> published, or declined (team-only).

create table public.outreach_sites (
	client_id uuid not null references public.clients (id) on delete cascade,
	domain text not null,
	-- Claude Code's review. Null = not reviewed yet.
	kind text check (kind in ('Content publisher', 'Big publisher', 'Government / public body', 'Platform / community',
		'Directory / review platform', 'Business or service site', 'Your site', 'Competitor', 'Other')),
	reason text,
	-- Admin override of relevance; null = follow kind (target only when kind = 'Content publisher').
	relevant_override boolean,
	auto_priority smallint check (auto_priority between 1 and 3),
	-- Admin override of priority; null = auto.
	priority_override smallint check (priority_override between 1 and 3),
	cited_answers integer not null default 0,
	fanout_answers integer not null default 0,
	-- Top URLs: [{url, title, cited, surfaced}], most cited first.
	urls jsonb not null default '[]',
	first_seen timestamptz,
	last_seen timestamptz,
	status text not null default 'planned' check (status in ('planned', 'sent', 'in_touch', 'published', 'declined')),
	status_at timestamptz,
	note text,
	updated_by text,
	updated_at timestamptz not null default now(),
	created_at timestamptz not null default now(),
	primary key (client_id, domain)
);
alter table public.outreach_sites enable row level security;
revoke all on public.outreach_sites from anon, authenticated;

create or replace function public.outreach_relevant(s public.outreach_sites)
returns boolean language sql immutable as $$
	select coalesce(s.relevant_override, s.kind = 'Content publisher', false);
$$;

-- ---------- Client dashboard (session-gated) ----------

-- The client's outreach list. Team-only fields (notes, reasons, overrides, who changed it)
-- stay out; a declined site shows no status; non-targets carry no priority or status.
create or replace function public.client_outreach(p_session text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
	cid uuid := session_client(p_session);
begin
	if cid is null then return '{"error":"session"}'::jsonb; end if;
	return jsonb_build_object('sites', coalesce((select jsonb_agg(jsonb_build_object(
			'domain', s.domain, 'kind', s.kind, 'relevant', outreach_relevant(s),
			'priority', case when outreach_relevant(s) then coalesce(s.priority_override, s.auto_priority) end,
			'status', case when outreach_relevant(s) and s.status <> 'declined' then s.status end,
			'status_at', case when outreach_relevant(s) and s.status <> 'declined' and s.status <> 'planned' then s.status_at end,
			'cited', s.cited_answers, 'surfaced', s.fanout_answers, 'urls', s.urls, 'last_seen', s.last_seen)
			order by s.cited_answers desc, s.fanout_answers desc, s.domain)
		from outreach_sites s where s.client_id = cid), '[]'::jsonb));
end;
$$;
revoke all on function public.client_outreach(text) from public;
grant execute on function public.client_outreach(text) to anon, authenticated;

-- ---------- Admin (session-gated) ----------

create or replace function public.admin_outreach(p_session text, p_slug text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
	cid uuid;
	cats jsonb;
begin
	if admin_session_user(p_session) is null then return '{"error":"session"}'::jsonb; end if;
	select id, coalesce(profile -> 'domain_categories', '{}'::jsonb) into cid, cats from clients where slug = p_slug;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	return jsonb_build_object('sites', coalesce((select jsonb_agg(jsonb_build_object(
			'domain', s.domain, 'category', cats ->> s.domain, 'kind', s.kind, 'reason', s.reason, 'relevant', outreach_relevant(s),
			'relevant_override', s.relevant_override, 'auto_priority', s.auto_priority, 'priority_override', s.priority_override,
			'priority', coalesce(s.priority_override, s.auto_priority),
			'cited', s.cited_answers, 'surfaced', s.fanout_answers, 'urls', s.urls,
			'first_seen', s.first_seen, 'last_seen', s.last_seen,
			'status', s.status, 'status_at', s.status_at, 'note', s.note, 'updated_by', s.updated_by, 'updated_at', s.updated_at)
			order by s.cited_answers desc, s.fanout_answers desc, s.domain)
		from outreach_sites s where s.client_id = cid), '[]'::jsonb));
end;
$$;

-- Update one or more sites. p_patch keys (all optional):
--   status:   planned | sent | in_touch | published | declined
--   priority: 1 | 2 | 3 | "auto"
--   relevant: true | false | "auto"
--   note:     text ("" clears it)
create or replace function public.admin_outreach_update(p_session text, p_slug text, p_domains text[], p_patch jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	cid uuid;
	n int;
	st text := p_patch ->> 'status';
	pr text := p_patch ->> 'priority';
	rv text := p_patch ->> 'relevant';
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	select id into cid from clients where slug = p_slug;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	if coalesce(cardinality(p_domains), 0) = 0 then return '{"error":"empty"}'::jsonb; end if;
	if st is not null and st not in ('planned', 'sent', 'in_touch', 'published', 'declined') then return '{"error":"status"}'::jsonb; end if;
	if pr is not null and pr not in ('1', '2', '3', 'auto') then return '{"error":"priority"}'::jsonb; end if;
	if rv is not null and rv not in ('true', 'false', 'auto') then return '{"error":"relevant"}'::jsonb; end if;
	if p_patch ? 'note' and length(coalesce(p_patch ->> 'note', '')) > 1000 then return '{"error":"note"}'::jsonb; end if;

	update outreach_sites s set
		status = coalesce(st, s.status),
		status_at = case when st is not null and st <> s.status then now() else s.status_at end,
		priority_override = case when pr is null then s.priority_override when pr = 'auto' then null else pr::smallint end,
		relevant_override = case when rv is null then s.relevant_override when rv = 'auto' then null else rv::boolean end,
		note = case when p_patch ? 'note' then nullif(trim(p_patch ->> 'note'), '') else s.note end,
		updated_by = who,
		updated_at = now()
	where s.client_id = cid and s.domain = any (p_domains);
	get diagnostics n = row_count;
	if n > 0 then
		insert into admin_log (admin, client_id, action, detail)
		values (who, cid, 'outreach.update', jsonb_build_object('domains', to_jsonb(p_domains[1:20]), 'count', n, 'patch', p_patch));
	end if;
	return jsonb_build_object('updated', n);
end;
$$;

revoke all on function public.admin_outreach(text, text), public.admin_outreach_update(text, text, text[], jsonb) from public;
grant execute on function public.admin_outreach(text, text), public.admin_outreach_update(text, text, text[], jsonb) to anon, authenticated;
