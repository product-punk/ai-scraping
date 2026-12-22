-- Uploads in /admin: a client's logo, and prompts from a sheet with their own keywords and tags.
--
-- * Logo: the browser holds only the public key, so an admin session first gets a one-time
--   ticket (admin_logo_ticket: a random path in client-assets, valid 10 minutes). Storage accepts
--   an anonymous upload only at a ticket's exact path, and admin_set_logo then puts it in
--   profile.branding.icon_url, where the dashboard reads it. Every upload has a new path, so a
--   replaced logo shows at once; the old file stays in the bucket (SQL can't delete objects).
-- * admin_prompts gets p_tags {"<prompt>": {keyword, keywords[], offering, ...}} for "add".

create table public.logo_uploads (
	path text primary key,
	client_id uuid not null references public.clients (id) on delete cascade,
	admin text not null,
	created_at timestamptz not null default now(),
	used_at timestamptz
);
alter table public.logo_uploads enable row level security;
revoke all on public.logo_uploads from anon, authenticated;

create or replace function public.admin_logo_ticket(p_session text, p_slug text, p_type text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	cid uuid;
	ext text := case p_type when 'image/png' then 'png' when 'image/jpeg' then 'jpg' when 'image/webp' then 'webp'
		when 'image/svg+xml' then 'svg' when 'image/gif' then 'gif' when 'image/x-icon' then 'ico' end;
	v_path text;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	if ext is null then return '{"error":"logo_type"}'::jsonb; end if;
	select id into cid from clients where slug = p_slug;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	v_path := cid || '/logo-' || gen_random_uuid() || '.' || ext;
	insert into logo_uploads (path, client_id, admin) values (v_path, cid, who);
	return jsonb_build_object('path', v_path);
end;
$$;

-- For the storage policy only: is there an open ticket for exactly this path?
create or replace function public.logo_upload_open(p_path text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
	select exists (select 1 from logo_uploads where path = p_path and used_at is null and created_at > now() - interval '10 minutes');
$$;
revoke all on function public.logo_upload_open(text) from public;
grant execute on function public.logo_upload_open(text) to anon, authenticated;

create policy "Admin logo upload with a ticket" on storage.objects
	for insert to anon, authenticated
	with check (bucket_id = 'client-assets' and public.logo_upload_open(name));

-- Use an uploaded logo (p_path from the ticket, p_url its public address), or remove it (both null).
create or replace function public.admin_set_logo(p_session text, p_slug text, p_path text, p_url text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	c clients%rowtype;
	brand jsonb;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	select * into c from clients where slug = p_slug for update;
	if c.id is null then return '{"error":"client"}'::jsonb; end if;
	brand := coalesce(c.profile -> 'branding', '{}'::jsonb);
	if p_path is null then
		brand := brand - 'icon_url' - 'icon_source';
	else
		if not exists (select 1 from logo_uploads where path = p_path and client_id = c.id and used_at is null)
			or not exists (select 1 from storage.objects where bucket_id = 'client-assets' and name = p_path) then
			return '{"error":"logo_missing"}'::jsonb;
		end if;
		if coalesce(p_url, '') !~ '^https://[a-z0-9-]+\.supabase\.co/storage/v1/object/public/client-assets/'
			or split_part(p_url, '/client-assets/', 2) <> p_path then
			return '{"error":"logo_url"}'::jsonb;
		end if;
		update logo_uploads set used_at = now() where path = p_path;
		brand := brand || jsonb_build_object('icon_url', p_url, 'icon_source', 'admin');
	end if;
	update clients set profile = coalesce(profile, '{}'::jsonb) || jsonb_build_object('branding', brand), updated_at = now() where id = c.id;
	insert into admin_log (admin, client_id, action, detail) values (who, c.id, 'client.logo', jsonb_build_object('removed', p_path is null));
	return jsonb_build_object('icon_url', p_url);
end;
$$;

revoke all on function public.admin_logo_ticket(text, text, text), public.admin_set_logo(text, text, text, text) from public;
grant execute on function public.admin_logo_ticket(text, text, text), public.admin_set_logo(text, text, text, text) to anon, authenticated;

-- As in 20261203000000_admin_runs.sql, plus p_tags.
drop function public.admin_prompts(text, text, text, text[], text);
create or replace function public.admin_prompts(p_session text, p_slug text, p_action text, p_prompts text[], p_keyword text default null, p_tags jsonb default null)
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
	k text;
	v jsonb;
	tag_keys constant text[] := array['id', 'keyword', 'keywords', 'offering', 'intent', 'location', 'product', 'topic', 'audience', 'stage', 'prompt_type', 'constraint'];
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
		-- Each prompt's own tags, stored under the wording this client already has for it.
		for k, v in select key, value from jsonb_each(case when jsonb_typeof(p_tags) = 'object' then p_tags else '{}'::jsonb end) loop
			select a into hit from unnest(c.prompts) a where lower(a) = lower(k) limit 1;
			if hit is null or jsonb_typeof(v) <> 'object' then continue; end if;
			c.prompt_tags := c.prompt_tags || jsonb_build_object(hit, coalesce(c.prompt_tags -> hit, '{}'::jsonb) || coalesce(
				(select jsonb_object_agg(t.key, t.value) from jsonb_each(v) t where t.key = any (tag_keys) and t.value not in ('""'::jsonb, '[]'::jsonb, 'null'::jsonb)), '{}'::jsonb));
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
revoke all on function public.admin_prompts(text, text, text, text[], text, jsonb) from public;
grant execute on function public.admin_prompts(text, text, text, text[], text, jsonb) to anon, authenticated;
