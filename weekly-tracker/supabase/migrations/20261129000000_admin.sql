-- Owner-only admin page (/admin): its own username + password login, separate from
-- client dashboard logins. Sees every client, both weekly switches, and can reset a
-- dashboard user's password (the new one is returned once; only a bcrypt hash is kept).
-- Same patterns as dashboard_users: bcrypt hashes, SHA-256 session hashes, 5 wrong
-- passwords lock the username for 15 minutes, sessions last 12 hours.

create table public.admin_users (
	id uuid primary key default gen_random_uuid(),
	username text not null unique check (username = lower(username) and username ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
	password_hash text not null,
	disabled boolean not null default false,
	failed_attempts integer not null default 0,
	locked_until timestamptz,
	last_login_at timestamptz,
	created_at timestamptz not null default now()
);

create table public.admin_sessions (
	token_hash text primary key,
	admin_id uuid not null references public.admin_users (id) on delete cascade,
	expires_at timestamptz not null,
	created_at timestamptz not null default now()
);
create index on public.admin_sessions (expires_at);

alter table public.admin_users enable row level security;
alter table public.admin_sessions enable row level security;
revoke all on public.admin_users, public.admin_sessions from anon, authenticated;

-- ---------- Browser-callable: login / logout ----------

create or replace function public.admin_login(p_username text, p_password text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
	u admin_users%rowtype;
	raw_token text;
begin
	select * into u from admin_users where username = lower(trim(p_username)) for update;

	if not found or u.disabled then
		perform crypt(coalesce(p_password, ''), gen_salt('bf', 10));
		return '{"error":"invalid"}'::jsonb;
	end if;

	if u.locked_until is not null and u.locked_until > now() then
		return jsonb_build_object('error', 'locked', 'until', u.locked_until);
	end if;

	if p_password is null or u.password_hash <> crypt(p_password, u.password_hash) then
		update admin_users
		set failed_attempts = case when failed_attempts + 1 >= 5 then 0 else failed_attempts + 1 end,
			locked_until = case when failed_attempts + 1 >= 5 then now() + interval '15 minutes' else locked_until end
		where id = u.id;
		if u.failed_attempts + 1 >= 5 then
			return jsonb_build_object('error', 'locked', 'until', now() + interval '15 minutes');
		end if;
		return '{"error":"invalid"}'::jsonb;
	end if;

	update admin_users set failed_attempts = 0, locked_until = null, last_login_at = now() where id = u.id;
	delete from admin_sessions where expires_at < now();
	raw_token := encode(gen_random_bytes(32), 'hex');
	insert into admin_sessions (token_hash, admin_id, expires_at)
	values (encode(digest(raw_token, 'sha256'), 'hex'), u.id, now() + interval '12 hours');
	return jsonb_build_object('session', raw_token, 'expires_at', now() + interval '12 hours', 'username', u.username);
end;
$$;

create or replace function public.admin_logout(p_session text)
returns void
language sql
volatile
security definer
set search_path = public, extensions
as $$
	delete from admin_sessions where token_hash = encode(digest(coalesce(p_session, ''), 'sha256'), 'hex');
$$;

-- Admin username for a live session (null when missing/expired/disabled). Internal only.
create or replace function public.admin_session_user(p_session text)
returns text
language sql
stable
security definer
set search_path = public, extensions
as $$
	select u.username
	from admin_sessions s
	join admin_users u on u.id = s.admin_id
	where s.token_hash = encode(digest(coalesce(p_session, ''), 'sha256'), 'hex')
		and s.expires_at > now()
		and not u.disabled;
$$;
revoke all on function public.admin_session_user(text) from public, anon, authenticated;

-- ---------- Browser-callable: data + actions (session-gated) ----------

-- Everything the admin table needs, one call. Never includes password hashes.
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
				'competitors', jsonb_array_length(c.competitors),
				'batches', (select count(*) from batches b where b.client_id = c.id),
				'last_batch', (
					select jsonb_build_object('id', b.id, 'started_at', b.started_at, 'finished_at', b.finished_at,
						'runs_expected', b.runs_expected, 'runs_failed', b.runs_failed, 'trigger', b.trigger,
						'runs_saved', (select count(*) from runs r where r.batch_id = b.id))
					from batches b where b.client_id = c.id order by b.started_at desc limit 1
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

-- Global master switch for the Monday scrape.
create or replace function public.admin_set_global(p_session text, p_enabled boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
	who text := admin_session_user(p_session);
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	insert into settings (key, value, updated_at, updated_by)
	values ('weekly_scrape_enabled', to_jsonb(coalesce(p_enabled, false)), now(), 'admin:' || who)
	on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by;
	return jsonb_build_object('enabled', coalesce(p_enabled, false));
end;
$$;

-- Per-client weekly switch, logged like a client's own flip (username prefixed admin:).
create or replace function public.admin_set_client_weekly(p_session text, p_slug text, p_enabled boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
	who text := admin_session_user(p_session);
	cid uuid;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	update clients set active = coalesce(p_enabled, false), updated_at = now() where slug = p_slug returning id into cid;
	if cid is null then return '{"error":"client"}'::jsonb; end if;
	insert into weekly_toggle_log (client_id, username, enabled) values (cid, 'admin:' || who, coalesce(p_enabled, false));
	return jsonb_build_object('slug', p_slug, 'enabled', coalesce(p_enabled, false));
end;
$$;

-- New random 16-character password for a dashboard user, returned once. Clears any
-- lock and signs that user out everywhere.
create or replace function public.admin_reset_password(p_session text, p_username text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
	who text := admin_session_user(p_session);
	alphabet constant text := 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
	pw text := '';
	b bytea;
	i int;
	uid uuid;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	-- Rejection sampling (bytes < 220 = 4 x 55) keeps every character equally likely.
	while length(pw) < 16 loop
		b := gen_random_bytes(32);
		for i in 0..31 loop
			if get_byte(b, i) < 220 and length(pw) < 16 then
				pw := pw || substr(alphabet, (get_byte(b, i) % 55) + 1, 1);
			end if;
		end loop;
	end loop;
	update dashboard_users
	set password_hash = crypt(pw, gen_salt('bf', 10)), failed_attempts = 0, locked_until = null, disabled = false
	where username = lower(trim(p_username))
	returning id into uid;
	if uid is null then return '{"error":"user"}'::jsonb; end if;
	delete from dashboard_sessions where user_id = uid;
	return jsonb_build_object('username', lower(trim(p_username)), 'password', pw);
end;
$$;

revoke all on function public.admin_login(text, text), public.admin_logout(text), public.admin_overview(text),
	public.admin_set_global(text, boolean), public.admin_set_client_weekly(text, text, boolean),
	public.admin_reset_password(text, text) from public;
grant execute on function public.admin_login(text, text), public.admin_logout(text), public.admin_overview(text),
	public.admin_set_global(text, boolean), public.admin_set_client_weekly(text, text, boolean),
	public.admin_reset_password(text, text) to anon, authenticated;

-- ---------- Server-only (service_role): admin login management (client.ts admin ...) ----------

create or replace function public.upsert_admin_user(p_username text, p_password text)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
	if p_password is null or length(p_password) < 12 then
		raise exception 'admin password must be at least 12 characters';
	end if;
	insert into admin_users (username, password_hash)
	values (lower(trim(p_username)), crypt(p_password, gen_salt('bf', 10)))
	on conflict (username) do update
		set password_hash = excluded.password_hash, failed_attempts = 0, locked_until = null, disabled = false;
	delete from admin_sessions where admin_id = (select id from admin_users where username = lower(trim(p_username)));
	return jsonb_build_object('username', lower(trim(p_username)));
end;
$$;
revoke all on function public.upsert_admin_user(text, text) from public, anon, authenticated;
grant execute on function public.upsert_admin_user(text, text) to service_role;
