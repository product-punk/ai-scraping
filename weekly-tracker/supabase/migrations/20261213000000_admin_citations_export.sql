-- CSV export on /admin: every cited source and search result for one client, with the run it
-- came from, plus the client's domain categories and every tracked competitor (declared and found) so the page can filter by category.
-- p_scope: 'latest' (the newest batch) or 'all' (every batch). Read-only, admins only.

create or replace function public.admin_citations(p_session text, p_slug text, p_scope text default 'latest')
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
	cid uuid;
	prof jsonb;
	comps jsonb;
	bid uuid;
begin
	if admin_session_user(p_session) is null then return '{"error":"session"}'::jsonb; end if;
	select id, coalesce(profile, '{}'::jsonb), coalesce(competitors, '[]'::jsonb) into cid, prof, comps from clients where slug = p_slug;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	if coalesce(p_scope, 'latest') <> 'all' then
		select id into bid from batches where client_id = cid order by started_at desc limit 1;
	end if;
	return jsonb_build_object(
		'categories', coalesce(prof -> 'domain_categories', '{}'::jsonb),
		'site_types', coalesce(prof -> 'domain_site_types', '{}'::jsonb),
		'competitors', coalesce((select jsonb_agg(jsonb_build_object('name', e ->> 'name', 'domains', coalesce(e -> 'domains', '[]'::jsonb))) from jsonb_array_elements(comps) e), '[]'::jsonb),
		'rows', coalesce((select jsonb_agg(x order by x ->> 'run_date' desc, x ->> 'prompt', x ->> 'source', (x ->> 'position')::int)
			from (
				select jsonb_build_object('run_date', b.started_at, 'provider', r.provider, 'prompt', r.prompt, 'source', 'cited',
					'position', c.position, 'url', c.url, 'domain', c.domain, 'title', c.title) as x
				from citations c join runs r on r.id = c.run_id join batches b on b.id = r.batch_id
				where r.client_id = cid and (bid is null or r.batch_id = bid)
				union all
				select jsonb_build_object('run_date', b.started_at, 'provider', r.provider, 'prompt', r.prompt, 'source', 'search',
					'position', s.position, 'url', s.url, 'domain', s.domain, 'title', s.title)
				from search_results s join runs r on r.id = s.run_id join batches b on b.id = r.batch_id
				where r.client_id = cid and (bid is null or r.batch_id = bid) and s.domain is not null
			) q), '[]'::jsonb));
end;
$$;

revoke all on function public.admin_citations(text, text, text) from public;
grant execute on function public.admin_citations(text, text, text) to anon, authenticated;
