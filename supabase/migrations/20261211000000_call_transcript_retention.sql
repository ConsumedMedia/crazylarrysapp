-- =============================================================================
-- Crazy Larry's Dumpsters — call transcript retention, set by owners
-- =============================================================================
-- Until now transcript text was kept for TRANSCRIPT_RETENTION_DAYS (180, a
-- constant in lib/call-log/config.ts) and the daily cron passed that number to
-- purge_call_transcripts. The client wants owners to change it in Settings.
-- The number now lives in the database, and the database reads it itself, so
-- the purge, the "Listen to call" check and the Settings count can never use
-- different numbers or different rules.
--
-- What is removed after the retention period (unchanged from 20261110010000):
-- transcript, transcript_dialogue, transcript_segments and
-- voicemail_transcript, and transcript_purged_at is stamped. What stays: the
-- call row, time, number, direction, status, duration, has_voicemail,
-- summary, next steps and the customer link. Recordings stay at Quo; the app
-- never stores them, and for a call past retention it no longer fetches them
-- (call_past_retention, used by the app).
--
-- The purge job stays behind CL_CALL_TRANSCRIPT_PURGE_ENABLED, which this
-- migration does not touch. Nothing here runs a purge.
--
-- 1. cl_call_log_settings: one row, transcript_retention_days 30..730,
--    default 180. Staff read through RLS; owners update the one column.
--    updated_by / updated_at are stamped by a trigger, only when the number
--    really changes.
-- 2. cl_call_log_settings_changes: one row per change (old, new, how many
--    transcripts were due at the new number at that moment, who, when).
--    Written only by an AFTER UPDATE trigger (SECURITY DEFINER, no API role
--    can run it). Staff read through RLS. No API role can write it.
-- 3. The one rule, in three small INVOKER functions:
--      call_transcript_retention_days()   the setting, or 180 if the row is
--                                         missing or out of range
--      call_older_than_days(start, received, days)
--                                         coalesce(start, received) older
--                                         than now() - days
--      call_transcript_due(row, days)     not purged yet, still holds some
--                                         transcript text, and older than days
--      call_past_retention(row)           older than the current setting; a
--                                         PostgREST computed column, read by
--                                         the call log and the recording route
-- 4. call_transcript_retention_preview(days): how many transcripts are due at
--    that number right now. Staff only (checked in the body), authenticated.
-- 5. purge_call_transcripts_due(limit): blanks at most `limit` due transcripts,
--    oldest first, at the current setting; returns {retention_days, purged,
--    more}. service_role only. The daily cron calls it in batches.
--
-- purge_call_transcripts(integer) and ingest_quo_call_event are not changed.
-- No function here matches a driver by auth.uid(), so the d.active rule
-- (20261109010000) does not apply. Private by default (20260924000000/010000):
-- every grant below is explicit, nothing for anon.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. cl_call_log_settings
-- -----------------------------------------------------------------------------
create table public.cl_call_log_settings (
  id                        boolean primary key default true check (id),
  transcript_retention_days integer not null default 180,
  updated_at                timestamptz not null default now(),
  updated_by                uuid references public.profiles (id) on delete set null,
  constraint cl_call_log_settings_retention_range check (transcript_retention_days between 30 and 730)
);

comment on table public.cl_call_log_settings is
  'Call log settings (one row). Staff read, owners change transcript_retention_days. See migration 20261211000000.';
comment on column public.cl_call_log_settings.transcript_retention_days is
  'Days transcript text and voicemail transcripts are kept, counted from the call. 30 to 730. The purge, the Listen check and the Settings count all read it through call_transcript_retention_days().';

insert into public.cl_call_log_settings (id) values (true);

alter table public.cl_call_log_settings enable row level security;

create policy "cl_call_log_settings: staff read" on public.cl_call_log_settings
  for select to authenticated using (public.is_staff());
create policy "cl_call_log_settings: owner update" on public.cl_call_log_settings
  for update to authenticated using (public.is_owner()) with check (public.is_owner());

revoke all on public.cl_call_log_settings from public, anon, authenticated, service_role;
grant select on public.cl_call_log_settings to authenticated;
grant update (transcript_retention_days) on public.cl_call_log_settings to authenticated;
grant select on public.cl_call_log_settings to service_role;

-- Stamps who and when, only when the number really changes; an update that
-- leaves it the same keeps the previous stamp.
create function public._stamp_call_log_settings()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.transcript_retention_days is distinct from old.transcript_retention_days then
    new.updated_at := now();
    new.updated_by := auth.uid();
  else
    new.updated_at := old.updated_at;
    new.updated_by := old.updated_by;
  end if;
  return new;
end;
$$;

-- A trigger function: nobody calls it. EXECUTE is checked when the trigger is
-- created, not when it fires, so it is revoked from every API role.
revoke all on function public._stamp_call_log_settings() from public, anon, authenticated, service_role;

create trigger cl_call_log_settings_stamp
  before update on public.cl_call_log_settings
  for each row execute function public._stamp_call_log_settings();

-- -----------------------------------------------------------------------------
-- 3. The rule
-- -----------------------------------------------------------------------------

-- The setting, or 180 if the row is missing or out of range. INVOKER: staff
-- and service_role read the row; anyone else gets 180, and they can't read
-- any call row either.
create function public.call_transcript_retention_days()
returns integer
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(
    (select s.transcript_retention_days
       from public.cl_call_log_settings s
      where s.id
        and s.transcript_retention_days between 30 and 730),
    180)
$$;

revoke all on function public.call_transcript_retention_days() from public, anon, authenticated, service_role;
grant execute on function public.call_transcript_retention_days() to authenticated, service_role;

-- Age is counted from the call, or from when the row was first stored if Quo
-- never sent a start time (as purge_call_transcripts always has).
create function public.call_older_than_days(p_started timestamptz, p_received timestamptz, p_days integer)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(p_started, p_received) < now() - make_interval(days => p_days)
$$;

revoke all on function public.call_older_than_days(timestamptz, timestamptz, integer) from public, anon, authenticated, service_role;
grant execute on function public.call_older_than_days(timestamptz, timestamptz, integer) to authenticated, service_role;

-- Due for the purge at p_days: not purged yet, still holds some transcript
-- text, and older than p_days.
create function public.call_transcript_due(t public.call_transcripts, p_days integer)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select t.transcript_purged_at is null
     and (t.transcript is not null
          or t.transcript_dialogue is not null
          or t.transcript_segments is not null
          or t.voicemail_transcript is not null)
     and coalesce(public.call_older_than_days(t.call_started_at, t.received_at, p_days), false)
$$;

revoke all on function public.call_transcript_due(public.call_transcripts, integer) from public, anon, authenticated, service_role;
grant execute on function public.call_transcript_due(public.call_transcripts, integer) to authenticated, service_role;

-- Older than the current setting. A computed column for PostgREST
-- (select=...,call_past_retention): the call log hides "Listen to call" and
-- the recording route refuses before asking Quo when it is true.
create function public.call_past_retention(t public.call_transcripts)
returns boolean
language sql
stable
security invoker
set search_path = public
as $$
  select coalesce(public.call_older_than_days(t.call_started_at, t.received_at, public.call_transcript_retention_days()), true)
$$;

revoke all on function public.call_past_retention(public.call_transcripts) from public, anon, authenticated, service_role;
grant execute on function public.call_past_retention(public.call_transcripts) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. cl_call_log_settings_changes
-- -----------------------------------------------------------------------------
create table public.cl_call_log_settings_changes (
  id              bigint generated always as identity primary key,
  old_days        integer not null,
  new_days        integer not null,
  transcripts_due integer not null check (transcripts_due >= 0),
  changed_by      uuid references public.profiles (id) on delete set null,
  changed_at      timestamptz not null default now()
);

comment on table public.cl_call_log_settings_changes is
  'One row per change of cl_call_log_settings.transcript_retention_days: old, new, how many transcripts were due at the new number when it changed, who (NULL = changed outside the app), when. Written only by trigger.';

create index cl_call_log_settings_changes_changed_at_idx
  on public.cl_call_log_settings_changes (changed_at desc);

alter table public.cl_call_log_settings_changes enable row level security;

create policy "cl_call_log_settings_changes: staff read" on public.cl_call_log_settings_changes
  for select to authenticated using (public.is_staff());

revoke all on public.cl_call_log_settings_changes from public, anon, authenticated, service_role;
grant select on public.cl_call_log_settings_changes to authenticated;

-- DEFINER so it can write the history (no API role can) and count every call
-- row whoever changed the number. Runs only as this trigger.
create function public._log_call_log_settings_change()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.cl_call_log_settings_changes (old_days, new_days, transcripts_due, changed_by)
  values (
    old.transcript_retention_days,
    new.transcript_retention_days,
    (select count(*)::integer
       from public.call_transcripts t
      where public.call_transcript_due(t, new.transcript_retention_days)),
    auth.uid()
  );
  return null;
end;
$$;

revoke all on function public._log_call_log_settings_change() from public, anon, authenticated, service_role;

create trigger cl_call_log_settings_log_change
  after update on public.cl_call_log_settings
  for each row
  when (new.transcript_retention_days is distinct from old.transcript_retention_days)
  execute function public._log_call_log_settings_change();

-- -----------------------------------------------------------------------------
-- 4. call_transcript_retention_preview — the count Settings shows before saving
-- -----------------------------------------------------------------------------
create function public.call_transcript_retention_preview(p_days integer)
returns integer
language plpgsql
stable
security invoker
set search_path = public
as $$
declare
  v_count integer;
begin
  if not public.is_staff() then
    raise exception 'call_transcript_retention_preview: staff only'
      using errcode = '42501';
  end if;
  if p_days is null or p_days < 30 or p_days > 730 then
    raise exception 'call_transcript_retention_preview: days must be 30 to 730 (got %)', coalesce(p_days::text, 'null')
      using errcode = '22023';
  end if;

  select count(*)::integer into v_count
    from public.call_transcripts t
   where public.call_transcript_due(t, p_days);
  return v_count;
end;
$$;

revoke all on function public.call_transcript_retention_preview(integer) from public, anon, authenticated, service_role;
grant execute on function public.call_transcript_retention_preview(integer) to authenticated;

-- -----------------------------------------------------------------------------
-- 5. purge_call_transcripts_due — one batch at the current setting
-- -----------------------------------------------------------------------------
create function public.purge_call_transcripts_due(p_limit integer)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_days  integer := public.call_transcript_retention_days();
  v_count integer;
  v_more  boolean;
begin
  if p_limit is null or p_limit < 1 or p_limit > 1000 then
    raise exception 'purge_call_transcripts_due: limit must be 1 to 1000 (got %)', coalesce(p_limit::text, 'null')
      using errcode = '22023';
  end if;
  if v_days is null or v_days < 30 then
    raise exception 'purge_call_transcripts_due: retention must be at least 30 days (got %)', coalesce(v_days::text, 'null')
      using errcode = '22023';
  end if;

  with picked as (
    select t.id
      from public.call_transcripts t
     where public.call_transcript_due(t, v_days)
     order by coalesce(t.call_started_at, t.received_at), t.id
     limit p_limit
       for update skip locked
  )
  update public.call_transcripts u
     set transcript           = null,
         transcript_dialogue  = null,
         transcript_segments  = null,
         voicemail_transcript = null,
         transcript_purged_at = now()
    from picked
   where u.id = picked.id;

  get diagnostics v_count = row_count;

  select exists (
    select 1 from public.call_transcripts t where public.call_transcript_due(t, v_days)
  ) into v_more;

  return jsonb_build_object('retention_days', v_days, 'purged', v_count, 'more', v_more);
end;
$$;

revoke all on function public.purge_call_transcripts_due(integer) from public, anon, authenticated, service_role;
grant execute on function public.purge_call_transcripts_due(integer) to service_role;
