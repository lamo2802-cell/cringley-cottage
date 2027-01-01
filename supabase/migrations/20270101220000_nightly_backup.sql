-- Nightly backup of the booking data. See supabase/BACKUPS.md.
--
-- The Supabase free plan takes no backups, so the "backup" edge function
-- saves the whole public schema to a private storage bucket every night. A
-- small script in the owner's Google account copies the files to Google Drive.
--
-- Deploy the "backup" edge function before running this, or the first
-- scheduled run has nothing to call. Safe to run more than once.

-- 1. A private bucket. It has no access policies, so only the edge function
--    (service role) can reach the files.
insert into storage.buckets (id, name, public)
values ('backups', 'backups', false)
on conflict (id) do update set public = false;

-- 2. A line for every backup taken and every copy collected for Google
--    Drive, so the admin page can show whether both are working.
create table if not exists public.backup_runs (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  kind text not null check (kind in ('nightly', 'drive')),
  ok boolean not null,
  file_name text,
  size_bytes integer,
  error text
);
alter table public.backup_runs enable row level security;
drop policy if exists owner_read_backup_runs on public.backup_runs;
create policy owner_read_backup_runs on public.backup_runs for select to authenticated
  using ((select public.is_verified_owner()));
revoke all on public.backup_runs from anon, authenticated;
grant select on public.backup_runs to authenticated;

-- 3. Everything in one consistent read. It goes through whatever tables
--    exist, so a table added later is backed up without changing this.
--    Left out: two-factor backup codes, rate-limit counters, and the backup
--    log itself. Account passwords are never included, only who the accounts
--    belong to. Returned as text so that no number is rounded on the way.
--    p_with_register = false leaves out the guest register, which the law and
--    the privacy notice say is deleted 12 months after the stay.
create or replace function public.backup_snapshot(p_with_register boolean default true)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  t record;
  v_rows jsonb;
  v_tables jsonb := '{}'::jsonb;
  v_counts jsonb := '{}'::jsonb;
begin
  for t in
    select c.relname
    from pg_catalog.pg_class c
    where c.relnamespace = 'public'::regnamespace
      and c.relkind = 'r'
      and c.relname not in ('mfa_backup_codes', 'rate_limit_hits', 'backup_runs')
      and (p_with_register or c.relname <> 'guest_register')
    order by c.relname
  loop
    execute format('select coalesce(jsonb_agg(to_jsonb(x)), ''[]''::jsonb) from public.%I x', t.relname) into v_rows;
    v_tables := v_tables || jsonb_build_object(t.relname, v_rows);
    v_counts := v_counts || jsonb_build_object(t.relname, jsonb_array_length(v_rows));
  end loop;

  return jsonb_build_object(
    'format', 1,
    'taken_at', now(),
    'includes_guest_register', p_with_register,
    'counts', v_counts,
    'booking_ref_seq', (select last_value from public.booking_ref_seq),
    'accounts', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', u.id, 'email', u.email, 'role', u.raw_app_meta_data->>'role',
        'display_name', u.raw_user_meta_data->>'display_name')), '[]'::jsonb) from auth.users u),
    'tables', v_tables
  )::text;
end;
$$;
revoke all on function public.backup_snapshot(boolean) from public, anon, authenticated;
grant execute on function public.backup_snapshot(boolean) to service_role;

-- 4. The key the Google Drive script uses to collect copies. Made here at
--    random and kept in the vault; the admin page fills it into the script.
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'backup_copy_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'backup_copy_key', 'Lets the Google Drive script collect backups');
  end if;
end;
$$;
create or replace function public.backup_copy_key()
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'backup_copy_key';
$$;
revoke all on function public.backup_copy_key() from public, anon, authenticated;
grant execute on function public.backup_copy_key() to service_role;

-- 5. Every night at 02:50 UTC.
select cron.unschedule('nightly-backup')
  where exists (select 1 from cron.job where jobname = 'nightly-backup');
select cron.schedule('nightly-backup', '50 2 * * *', $$
  select net.http_post(
    url := 'https://yfeyswuxhgezkpcjhznp.supabase.co/functions/v1/backup',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-sync-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'sync_secret')
    ),
    body := '{"action":"nightly"}'::jsonb,
    timeout_milliseconds := 60000
  );
$$);

-- 6. Take the first one now.
select net.http_post(
  url := 'https://yfeyswuxhgezkpcjhznp.supabase.co/functions/v1/backup',
  headers := jsonb_build_object(
    'Content-Type', 'application/json',
    'x-sync-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'sync_secret')
  ),
  body := '{"action":"nightly"}'::jsonb,
  timeout_milliseconds := 60000
);
