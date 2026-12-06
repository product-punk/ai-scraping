-- Per-client switch: show the Outreach tab on the client's dashboard or not. Off by default;
-- the team turns it on per client on /admin (client page -> Outreach). When off, the
-- dashboard hides the tab and client_outreach returns no data. The team still manages the
-- list on /admin either way.

alter table public.clients add column if not exists outreach_visible boolean not null default false;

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
	if not coalesce((select outreach_visible from clients where id = cid), false) then
		return '{"hidden":true,"sites":[]}'::jsonb;
	end if;
	return jsonb_build_object('hidden', false, 'sites', coalesce((select jsonb_agg(jsonb_build_object(
			'domain', s.domain, 'kind', s.kind, 'relevant', outreach_relevant(s),
			'priority', case when outreach_relevant(s) then coalesce(s.priority_override, s.auto_priority) end,
			'status', case when outreach_relevant(s) and s.status <> 'declined' then s.status end,
			'status_at', case when outreach_relevant(s) and s.status <> 'declined' and s.status <> 'planned' then s.status_at end,
			'cited', s.cited_answers, 'surfaced', s.fanout_answers, 'urls', s.urls, 'last_seen', s.last_seen)
			order by s.cited_answers desc, s.fanout_answers desc, s.domain)
		from outreach_sites s where s.client_id = cid), '[]'::jsonb));
end;
$$;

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
	vis boolean;
begin
	if admin_session_user(p_session) is null then return '{"error":"session"}'::jsonb; end if;
	select id, coalesce(profile -> 'domain_categories', '{}'::jsonb), outreach_visible into cid, cats, vis from clients where slug = p_slug;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	return jsonb_build_object('visible', vis, 'sites', coalesce((select jsonb_agg(jsonb_build_object(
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

create or replace function public.admin_set_outreach_visible(p_session text, p_slug text, p_visible boolean)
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
	update clients set outreach_visible = coalesce(p_visible, false), updated_at = now() where slug = p_slug returning id into cid;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	insert into admin_log (admin, client_id, action, detail) values (who, cid, 'outreach.visibility', jsonb_build_object('visible', coalesce(p_visible, false)));
	return jsonb_build_object('visible', coalesce(p_visible, false));
end;
$$;

revoke all on function public.admin_set_outreach_visible(text, text, boolean) from public;
grant execute on function public.admin_set_outreach_visible(text, text, boolean) to anon, authenticated;
