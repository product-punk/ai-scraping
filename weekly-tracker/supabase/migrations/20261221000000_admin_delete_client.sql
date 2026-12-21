-- Admin: delete a client and everything stored for it (prompts, answers, citations, sentiment,
-- insights, outreach, AIO keywords, schedules, dashboard logins). Every client table cascades
-- from clients, so one delete removes it all. Logos in the client-assets bucket are left:
-- Supabase doesn't allow deleting storage objects from SQL.
--
-- p_confirm must repeat the slug, so a stray click or a replayed request can't delete a client.
create or replace function public.admin_delete_client(p_session text, p_slug text, p_confirm text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
	who text := admin_session_user(p_session);
	c clients%rowtype;
	n_runs int;
	n_batches int;
begin
	if who is null then return '{"error":"session"}'::jsonb; end if;
	select * into c from clients where slug = p_slug for update;
	if c.id is null then return '{"error":"client"}'::jsonb; end if;
	if coalesce(p_confirm, '') <> c.slug then return '{"error":"confirm"}'::jsonb; end if;
	if exists (select 1 from run_requests where client_id = c.id and status in ('queued', 'dispatched', 'running')) then
		return '{"error":"busy"}'::jsonb;
	end if;

	select count(*) into n_runs from runs where client_id = c.id;
	select count(*) into n_batches from batches where client_id = c.id;
	-- Logged without client_id: a row pointing at the client would be deleted with it.
	insert into admin_log (admin, client_id, action, detail)
	values (who, null, 'client.delete', jsonb_build_object('slug', c.slug, 'name', c.name, 'client_id', c.id, 'runs', n_runs, 'batches', n_batches));
	delete from clients where id = c.id;
	return jsonb_build_object('slug', c.slug, 'name', c.name, 'runs', n_runs, 'batches', n_batches);
end;
$$;

revoke all on function public.admin_delete_client(text, text, text) from public;
grant execute on function public.admin_delete_client(text, text, text) to anon, authenticated;
