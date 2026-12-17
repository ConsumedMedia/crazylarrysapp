-- =============================================================================
-- Crazy Larry's Dumpsters — staff may move a booking to TODAY
-- =============================================================================
-- Follows 20261210000000_booking_moves.sql (applied). Moves only: staff may
-- now move a confirmed, undelivered booking to the yard's today
-- (America/New_York, public.yard_today(); never the UTC current_date) when a
-- unit of that size is free and the day is not blocked. A day before today is
-- still refused; the 180-day limit is unchanged.
--
-- Changed, with CREATE OR REPLACE (same signatures, return types, SECURITY
-- DEFINER, search_path=public, owner):
--
--   booking_move_availability — is_past is now "before the yard's today"
--     instead of the helper's "today or earlier", so the Move calendar can
--     offer today. Counts, blocked days, too_far and the self-exclusion are
--     unchanged.
--
--   staff_move_booking — the floor is now "today or later" (hint past_date,
--     message "The new delivery date must be today or later."). Nothing else:
--     confirmed and undelivered only, the per-size lock, repeat-request
--     replay, the stale-date check, the driver rule on the CURRENT delivery
--     date (today or earlier with a driver: refused), blocked-day and capacity
--     checks with the booking left out, rental length kept, driver and route
--     order cleared (the job is Unassigned: staff assign a driver in
--     Dispatch), reserved unit released, change-request approval, the audit
--     row, no order cutoff.
--
-- NOT changed: _size_availability_excluding (it stays the live
-- size_availability body plus the one exclusion line; staff_move_booking never
-- read its is_past), size_availability, create_booking, staff_create_booking,
-- staff_create_pay_link_booking, _create_booking_core, the order cutoff, the
-- booking_moves table.
--
-- Grants are restated after each CREATE OR REPLACE: EXECUTE for authenticated
-- only; nothing for anon, service_role or PUBLIC.
--
-- Probe (always rolled back): scripts/probe-booking-moves-same-day.mjs.
-- Mutation proofs: scripts/mutate-booking-moves-same-day-sql.mjs.
-- After apply (read only): scripts/check-booking-moves-same-day-applied.mjs.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. booking_move_availability
-- -----------------------------------------------------------------------------
create or replace function public.booking_move_availability(
  p_booking_id uuid,
  p_from       date,
  p_to         date
)
returns table (
  day       date,
  total     integer,
  committed integer,
  blocked   boolean,
  is_past   boolean,
  too_far   boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_b     public.bookings;
  v_today date;
  v_limit date;
begin
  if auth.uid() is null or not public.is_staff() then
    raise exception 'Only staff can move bookings' using errcode = '42501';
  end if;
  if p_booking_id is null or p_from is null or p_to is null or p_from > p_to then
    raise exception 'booking, from and to are required, from on or before to' using errcode = '22023';
  end if;
  if p_to - p_from > 61 then
    raise exception 'range too large (max 62 days)' using errcode = '22023';
  end if;

  select * into v_b from public.bookings where id = p_booking_id;
  if not found then
    raise exception 'Booking % not found', p_booking_id using errcode = 'P0002';
  end if;
  if v_b.pickup_date is null then
    raise exception 'This booking has no pickup date' using errcode = 'P0001', hint = 'not_movable';
  end if;

  v_today := public.yard_today();
  v_limit := v_today + 180;

  return query
    -- The helper (like size_availability) marks today as past: the online and
    -- phone floor. A move may land on today, so only days before it are past.
    select a.day, a.total, a.committed, a.blocked, (a.day < v_today) as is_past, (a.day > v_limit) as too_far
    from public._size_availability_excluding(
      v_b.size_requested, p_from, p_to, v_b.pickup_date - v_b.delivery_date, v_b.id
    ) a
    order by a.day;
end;
$$;

comment on function public.booking_move_availability(uuid, date, date) is
  'Staff only. Move-calendar availability for one booking: its size and rental length, the booking itself left out of the count. is_past = before the yard''s today (today itself can be picked for a move). too_far = more than 180 days after the yard''s today. Max 62 days per call.';

revoke all on function public.booking_move_availability(uuid, date, date)
  from public, anon, authenticated, service_role;
grant execute on function public.booking_move_availability(uuid, date, date) to authenticated;

-- -----------------------------------------------------------------------------
-- 2. staff_move_booking
-- -----------------------------------------------------------------------------
create or replace function public.staff_move_booking(
  p_booking_id             uuid,
  p_new_delivery_date      date,
  p_expected_delivery_date date,
  p_reason                 text,
  p_notify_customer        boolean,
  p_request_key            uuid,
  p_change_request_id      uuid default null,
  p_request_response       text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_uid       uuid := auth.uid();
  v_reason    text := btrim(p_reason);
  v_size      public.dumpster_size;
  v_b         public.bookings;
  v_today     date;
  v_days      integer;
  v_pickup    date;
  v_avail     record;
  v_job       public.jobs;
  v_open      integer;
  v_done      integer;
  v_prev      public.booking_moves;
  v_cr        public.booking_change_requests;
  v_unit      uuid;
  v_dstatus   public.dumpster_status;
  v_move      public.booking_moves;
  j           record;
begin
  if v_uid is null or not public.is_staff() then
    raise exception 'Only staff can move bookings' using errcode = '42501';
  end if;
  if p_booking_id is null or p_new_delivery_date is null or p_expected_delivery_date is null
     or p_request_key is null or p_notify_customer is null then
    raise exception 'booking, new date, expected date, notify choice and request key are required'
      using errcode = '22004';
  end if;
  if v_reason is null or v_reason = '' or char_length(v_reason) > 500 then
    raise exception 'Give a reason for the move (up to 500 characters).'
      using errcode = 'P0001', hint = 'bad_reason';
  end if;

  select size_requested into v_size from public.bookings where id = p_booking_id;
  if not found then
    raise exception 'Booking % not found', p_booking_id using errcode = 'P0002';
  end if;

  -- Same lock as _create_booking_core: a move and a new booking of this size
  -- take turns, so the capacity check below cannot be overtaken.
  perform pg_advisory_xact_lock(hashtext('cl_booking:' || v_size::text));

  -- Jobs before the booking row, the order assign_job and complete_job use.
  perform 1 from public.jobs
   where booking_id = p_booking_id and status in ('unassigned', 'assigned')
   for update;
  select * into v_b from public.bookings where id = p_booking_id for update;

  -- A repeat of the same request (double click, retry) returns the first move.
  select * into v_prev from public.booking_moves where request_key = p_request_key;
  if found then
    if v_prev.booking_id <> p_booking_id or v_prev.new_delivery_date <> p_new_delivery_date then
      raise exception 'That request key was already used for a different move.'
        using errcode = 'P0001', hint = 'request_key_reused';
    end if;
    return jsonb_build_object(
      'move_id', v_prev.id,
      'booking_id', v_prev.booking_id,
      'replayed', true,
      'old_delivery_date', v_prev.old_delivery_date,
      'old_pickup_date', v_prev.old_pickup_date,
      'new_delivery_date', v_prev.new_delivery_date,
      'new_pickup_date', v_prev.new_pickup_date,
      'rental_days', v_prev.new_pickup_date - v_prev.new_delivery_date,
      'notify_customer', v_prev.notify_customer,
      'change_request_id', v_prev.change_request_id,
      'cleared_driver_id', v_prev.cleared_driver_id,
      'released_dumpster_id', v_prev.released_dumpster_id,
      'live_pay_link', exists (select 1 from public.pay_links l where l.booking_id = v_prev.booking_id and l.status = 'active')
    );
  end if;

  if v_b.delivery_date is distinct from p_expected_delivery_date then
    raise exception 'This booking was just changed by someone else. Reload the page and try again.'
      using errcode = 'P0001', hint = 'booking_changed';
  end if;
  if v_b.status <> 'confirmed' then
    raise exception 'Only a confirmed booking that has not been delivered can be moved.'
      using errcode = 'P0001', hint = 'not_movable';
  end if;
  if v_b.pickup_date is null then
    raise exception 'This booking has no pickup date.' using errcode = 'P0001', hint = 'not_movable';
  end if;

  select count(*) filter (where status = 'completed'),
         count(*) filter (where status in ('unassigned', 'assigned'))
    into v_done, v_open
    from public.jobs
   where booking_id = p_booking_id and type = 'delivery';
  if v_done > 0 then
    raise exception 'This booking has already been delivered.' using errcode = 'P0001', hint = 'delivered';
  end if;
  if v_open <> 1 then
    raise exception 'This booking''s delivery job needs a look in Dispatch before it can be moved.'
      using errcode = 'P0001', hint = 'jobs_unexpected';
  end if;
  select * into v_job from public.jobs
   where booking_id = p_booking_id and type = 'delivery' and status in ('unassigned', 'assigned');

  if p_new_delivery_date = v_b.delivery_date then
    raise exception 'That is already the delivery date.' using errcode = 'P0001', hint = 'same_date';
  end if;

  v_today := public.yard_today();

  -- Delivery due today or already past: the driver may be on the way.
  if v_b.delivery_date <= v_today and (v_job.driver_id is not null or v_job.status = 'assigned') then
    raise exception 'A driver is assigned to this job. Unassign it in Dispatch first.'
      using errcode = 'P0001', hint = 'driver_assigned';
  end if;

  -- Today (yard day) is allowed for a move; only a day before today is refused.
  if p_new_delivery_date < v_today then
    raise exception 'The new delivery date must be today or later.'
      using errcode = 'P0001', hint = 'past_date';
  end if;
  if p_new_delivery_date > v_today + 180 then
    raise exception 'The new delivery date can be at most 180 days from today.'
      using errcode = 'P0001', hint = 'too_far';
  end if;

  v_days := v_b.pickup_date - v_b.delivery_date;
  v_pickup := p_new_delivery_date + v_days;

  select * into v_avail
    from public._size_availability_excluding(v_b.size_requested, p_new_delivery_date, p_new_delivery_date, v_days, v_b.id)
   limit 1;
  if v_avail.blocked then
    raise exception 'Delivery on % is blocked for %.', p_new_delivery_date, v_b.size_requested
      using errcode = 'P0001', hint = 'blocked';
  end if;
  if (v_avail.total - v_avail.committed) <= 0 then
    raise exception 'No % units are free for delivery on %.', v_b.size_requested, p_new_delivery_date
      using errcode = 'P0001', hint = 'unavailable';
  end if;

  if p_change_request_id is not null then
    select * into v_cr from public.booking_change_requests where id = p_change_request_id for update;
    if not found or v_cr.booking_id <> p_booking_id then
      raise exception 'That change request is not for this booking.'
        using errcode = 'P0001', hint = 'request_mismatch';
    end if;
    if v_cr.status <> 'pending' then
      raise exception 'That request was already resolved.'
        using errcode = 'P0001', hint = 'request_resolved';
    end if;
    if v_cr.requested_delivery_date is distinct from p_new_delivery_date then
      raise exception 'The new date is not the delivery date the customer asked for.'
        using errcode = 'P0001', hint = 'request_mismatch';
    end if;
  end if;

  -- Release a reserved unit, as clear_unit does. A unit that is out on a job
  -- cannot belong to a booking that has not been delivered; refuse rather
  -- than guess.
  if v_b.dumpster_id is not null then
    select status into v_dstatus from public.dumpsters where id = v_b.dumpster_id;
    if v_dstatus in ('deployed', 'overdue') then
      raise exception 'The unit on this booking is out on a job. Sort it out in Dispatch first.'
        using errcode = 'P0001', hint = 'not_movable';
    end if;
    if v_dstatus = 'reserved' then
      perform public._apply_dumpster_status(v_b.dumpster_id, 'available', v_uid);
    end if;
    v_unit := v_b.dumpster_id;
  end if;

  update public.bookings
     set delivery_date = p_new_delivery_date,
         pickup_date   = v_pickup,
         dumpster_id   = null
   where id = p_booking_id;

  update public.jobs
     set scheduled_date = p_new_delivery_date,
         driver_id      = null,
         status         = 'unassigned',
         route_order    = null
   where id = v_job.id;
  insert into public.status_log (entity_type, entity_id, old_status, new_status, changed_by, note)
  values ('job', v_job.id, v_job.status::text, 'unassigned', v_uid,
          'booking moved: ' || v_job.scheduled_date || ' -> ' || p_new_delivery_date
          || case when v_job.driver_id is not null then ' (driver removed)' else '' end);

  -- A confirmed booking has no pickup job yet; move one if it somehow exists.
  for j in
    select * from public.jobs
     where booking_id = p_booking_id and type = 'pickup' and status in ('unassigned', 'assigned')
     for update
  loop
    update public.jobs
       set scheduled_date = v_pickup, driver_id = null, status = 'unassigned', route_order = null
     where id = j.id;
    insert into public.status_log (entity_type, entity_id, old_status, new_status, changed_by, note)
    values ('job', j.id, j.status::text, 'unassigned', v_uid,
            'booking moved: ' || j.scheduled_date || ' -> ' || v_pickup
            || case when j.driver_id is not null then ' (driver removed)' else '' end);
  end loop;

  if p_change_request_id is not null then
    update public.booking_change_requests
       set status = 'approved',
           staff_response = nullif(btrim(coalesce(p_request_response, '')), ''),
           resolved_by = v_uid,
           resolved_at = now()
     where id = p_change_request_id;
  end if;

  insert into public.booking_moves (
    booking_id, request_key, old_delivery_date, old_pickup_date, new_delivery_date, new_pickup_date,
    reason, notify_customer, change_request_id, cleared_driver_id, released_dumpster_id, moved_by
  ) values (
    p_booking_id, p_request_key, v_b.delivery_date, v_b.pickup_date, p_new_delivery_date, v_pickup,
    v_reason, p_notify_customer, p_change_request_id, v_job.driver_id, v_unit, v_uid
  )
  returning * into v_move;

  return jsonb_build_object(
    'move_id', v_move.id,
    'booking_id', v_move.booking_id,
    'replayed', false,
    'old_delivery_date', v_move.old_delivery_date,
    'old_pickup_date', v_move.old_pickup_date,
    'new_delivery_date', v_move.new_delivery_date,
    'new_pickup_date', v_move.new_pickup_date,
    'rental_days', v_days,
    'notify_customer', v_move.notify_customer,
    'change_request_id', v_move.change_request_id,
    'cleared_driver_id', v_move.cleared_driver_id,
    'released_dumpster_id', v_move.released_dumpster_id,
    'live_pay_link', exists (select 1 from public.pay_links l where l.booking_id = p_booking_id and l.status = 'active')
  );
end;
$$;

comment on function public.staff_move_booking(uuid, date, date, text, boolean, uuid, uuid, text) is
  'Staff only. Moves a confirmed, undelivered booking to a new delivery date (today..today+180, yard day; no order cutoff), pickup moved with it (rental length kept), the booking itself left out of the capacity check. Clears the driver and route order, releases a reserved unit, optionally approves the matching change request, writes booking_moves. Same request_key twice returns the first move. Price, invoices and pay links untouched.';

revoke all on function public.staff_move_booking(uuid, date, date, text, boolean, uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.staff_move_booking(uuid, date, date, text, boolean, uuid, uuid, text) to authenticated;
