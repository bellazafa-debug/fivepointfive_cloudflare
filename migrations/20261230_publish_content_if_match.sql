-- Additive migration: optimistic concurrency for site content publishes.
-- Does not change existing rows or the current publish_content(p_password, p_data) function.
-- Apply this in the Supabase SQL editor (or supabase db) before relying on the
-- atomic version check. Do not run it from an automated agent against production
-- without a human reviewing it.
--
-- site_content.updated_at already exists and is bumped by publish_content.
-- This adds publish_content_if_match, which refuses the write when the editor's
-- loaded updated_at is not the stored value.

create or replace function public.publish_content_if_match(
  p_password text,
  p_data jsonb,
  p_expected_updated_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  ok boolean;
  current_updated timestamptz;
  new_updated timestamptz;
begin
  if p_expected_updated_at is null then
    return jsonb_build_object('ok', false, 'error', 'missing_version');
  end if;

  select (password = p_password) into ok from public.admin_config where id = 1;
  if not coalesce(ok, false) then
    return jsonb_build_object('ok', false, 'error', 'unauthorized');
  end if;

  -- Compare-and-swap in one UPDATE so two editors cannot both succeed.
  update public.site_content
     set data = p_data,
         updated_at = now()
   where id = 1
     and updated_at = p_expected_updated_at
  returning updated_at into new_updated;

  if new_updated is null then
    select updated_at into current_updated from public.site_content where id = 1;
    return jsonb_build_object(
      'ok', false,
      'error', 'conflict',
      'updated_at', current_updated
    );
  end if;

  return jsonb_build_object('ok', true, 'updated_at', new_updated);
end;
$$;

revoke all on function public.publish_content_if_match(text, jsonb, timestamptz) from public;
grant execute on function public.publish_content_if_match(text, jsonb, timestamptz) to anon, authenticated, service_role;
