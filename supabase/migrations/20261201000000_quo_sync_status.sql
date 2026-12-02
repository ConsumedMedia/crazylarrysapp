-- =============================================================================
-- Crazy Larry's Dumpsters - Quo sync status ("last checked" on /call-log)
-- =============================================================================
-- One row that says when Quo was last heard from, so staff can see when the
-- call log has gone stale:
--   last_webhook_at     a call event from Quo was stored (webhook outcome "stored")
--   last_backfill_at    the 10-minute backfill last ran (only while its flag is on)
--   last_backfill_ok    whether that run succeeded
--   last_backfill_error its error code (lower-case letters, digits, _), or NULL
--
-- Written only through two service_role functions (the webhook route and the
-- quo-backfill cron route). Staff read it through RLS. anon gets nothing.
-- Nobody can insert or delete: the single row is created here.
--
-- Both functions are SECURITY INVOKER, like ingest_quo_call_event: their only
-- caller is service_role, which already holds the table grants.
--
-- No existing table, function, policy or grant changes. Nothing is backfilled.
-- =============================================================================

create table public.quo_sync_status (
  id                   smallint primary key default 1
                       constraint quo_sync_status_one_row check (id = 1),
  last_webhook_at      timestamptz,
  last_backfill_at     timestamptz,
  last_backfill_ok     boolean,
  last_backfill_error  text
                       constraint quo_sync_status_error_check check (last_backfill_error ~ '^[a-z0-9_]{1,64}$'),
  updated_at           timestamptz not null default now(),
  constraint quo_sync_status_backfill_shape_check check (
    (last_backfill_at is null and last_backfill_ok is null and last_backfill_error is null)
    or (last_backfill_at is not null and last_backfill_ok = true and last_backfill_error is null)
    or (last_backfill_at is not null and last_backfill_ok = false and last_backfill_error is not null)
  )
);

comment on table public.quo_sync_status is
  'One row (id 1): when Quo was last heard from. Written by record_quo_webhook_heard / record_quo_backfill_run (service_role), read by staff on /call-log.';

insert into public.quo_sync_status (id) values (1);

alter table public.quo_sync_status enable row level security;
revoke all on public.quo_sync_status from public, anon, authenticated, service_role;
grant select on public.quo_sync_status to authenticated;
grant select, update on public.quo_sync_status to service_role;
create policy "quo_sync_status: staff read" on public.quo_sync_status
  for select to authenticated using (public.is_staff());

-- A stored call event. Never moves the time backwards.
create function public.record_quo_webhook_heard()
returns void
language sql
security invoker
set search_path = ''
as $$
  update public.quo_sync_status
     set last_webhook_at = greatest(coalesce(last_webhook_at, '-infinity'::timestamptz), now()),
         updated_at = now()
   where id = 1;
$$;

comment on function public.record_quo_webhook_heard() is
  'Webhook route, after a call event is stored: last_webhook_at = now() (never backwards). service_role only.';

-- One backfill run. A failed run with no usable code is stored as 'unknown'.
create function public.record_quo_backfill_run(p_ok boolean, p_error text)
returns void
language sql
security invoker
set search_path = ''
as $$
  update public.quo_sync_status
     set last_backfill_at = now(),
         last_backfill_ok = coalesce(p_ok, false),
         last_backfill_error = case
           when coalesce(p_ok, false) then null
           when p_error ~ '^[a-z0-9_]{1,64}$' then p_error
           else 'unknown'
         end,
         updated_at = now()
   where id = 1;
$$;

comment on function public.record_quo_backfill_run(boolean, text) is
  'quo-backfill cron route, after each run while its flag is on: time, ok, error code. service_role only.';

-- service_role is revoked too (it gets EXECUTE by default), so the two grants
-- below are the only way in.
revoke all on function public.record_quo_webhook_heard() from public, anon, authenticated, service_role;
revoke all on function public.record_quo_backfill_run(boolean, text) from public, anon, authenticated, service_role;
grant execute on function public.record_quo_webhook_heard() to service_role;
grant execute on function public.record_quo_backfill_run(boolean, text) to service_role;
