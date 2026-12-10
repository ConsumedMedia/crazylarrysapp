-- =============================================================================
-- Crazy Larry's Dumpsters — staff move a booking (new delivery date)
-- =============================================================================
-- Staff move a confirmed, not-yet-delivered booking to a new delivery date.
-- The pickup date moves with it: the booking keeps its rental length
-- (pickup_date - delivery_date, 5 or 7 days). Price, tax, total, invoices,
-- QuickBooks and pay links are not touched.
--
-- 1. notification_type gains 'booking_moved' (the app sends the "booking
--    moved" message after the move commits; nothing here sends anything).
--
-- 2. booking_moves — the audit trail: who, when, old and new dates, the
--    staff-only reason, whether staff asked to notify the customer, the
--    change request it approved, the driver removed and the unit released.
--    request_key is unique: a second click returns the first move.
--    Staff read it through RLS. No API role can write it: only
--    staff_move_booking does.
--
-- 3. _size_availability_excluding — the live size_availability body (prosrc
--    md5 cdc1125bcbaf286e2e5d3c59848872bb, yard_today floor, read 2026-12-10;
--    comments dropped), with one change: it
--    leaves one booking out of the count, so a booking being moved does not
--    block itself. INVOKER, no API role. size_availability is NOT changed.
--
-- 4. booking_move_availability(booking, from, to) — the calendar for the
--    Move panel: the booking's own size and rental length, the booking itself
--    left out, plus too_far for days past the 180-day limit. Staff only.
--
-- 5. staff_move_booking(...) — one transaction:
--      * staff only (42501), every argument required, reason 1-500 chars;
--      * the per-size advisory lock _create_booking_core takes, then the open
--        jobs, then the booking row (jobs before booking, as assign_job and
--        complete_job do);
--      * a repeat of the same request_key returns the first move, unchanged;
--      * refuses: the delivery date is not the one the staff member saw
--        (someone else just changed it); the booking is not 'confirmed'; the
--        delivery job is completed, or there is not exactly one open delivery
--        job; the same date; delivery today or earlier with a driver on the
--        delivery job ("A driver is assigned to this job. Unassign it in
--        Dispatch first."); a new date before tomorrow (yard day) or more than
--        180 days out; a fully blocked day; no free unit of that size with the
--        booking itself left out; a change request that is not pending, not
--        this booking's, or for another date;
--      * the order cutoff is NOT applied (same as staff phone bookings);
--      * booking: new delivery and pickup dates; a reserved unit is released
--        (unit back to available, dumpster_id null) as clear_unit does;
--      * delivery job (and any open pickup job): new date, no driver,
--        unassigned, no route order, a status_log row with a note;
--      * the change request (if given) is approved in the same transaction,
--        with an optional note for the customer (never the reason);
--      * returns the old and new dates, what was cleared, and whether a pay
--        link is live (for the staff result message).
--
-- No order cutoff, no price, no invoice, no pay-link change. The
-- bookings_end_pay_links trigger fires only on status/payment_status, so a
-- live link stays live; the pay page and reminders read the dates fresh.
--
-- Grants: EXECUTE on the two staff functions for authenticated only; nothing
-- for anon, service_role or PUBLIC. booking_moves: SELECT for authenticated
-- through a staff-only policy; nothing else for any API role.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. notification type
-- -----------------------------------------------------------------------------
alter type public.notification_type add value if not exists 'booking_moved';

-- -----------------------------------------------------------------------------
-- 2. booking_moves
-- -----------------------------------------------------------------------------
create table public.booking_moves (
  id                   uuid primary key default gen_random_uuid(),
  booking_id           uuid not null references public.bookings (id) on delete restrict,
  request_key          uuid not null,
  old_delivery_date    date not null,
  old_pickup_date      date not null,
  new_delivery_date    date not null,
  new_pickup_date      date not null,
  reason               text not null,
  notify_customer      boolean not null,
  change_request_id    uuid references public.booking_change_requests (id) on delete set null,
  cleared_driver_id    uuid references public.drivers (id) on delete set null,
  released_dumpster_id uuid references public.dumpsters (id) on delete set null,
  moved_by             uuid references public.profiles (id) on delete set null,
  moved_at             timestamptz not null default now(),
  constraint booking_moves_request_key_key unique (request_key),
  constraint booking_moves_reason_check
    check (reason = btrim(reason) and char_length(reason) between 1 and 500),
  constraint booking_moves_date_changed_check
    check (new_delivery_date <> old_delivery_date),
  constraint booking_moves_length_kept_check
    check (new_pickup_date - new_delivery_date = old_pickup_date - old_delivery_date)
);

comment on table public.booking_moves is
  'Audit trail of staff booking moves (new delivery date, pickup moved with it, rental length kept). Written only by staff_move_booking. reason is staff-only: never shown to the customer.';

create index booking_moves_booking_idx on public.booking_moves (booking_id, moved_at desc);

alter table public.booking_moves enable row level security;

create policy "booking_moves: staff read"
  on public.booking_moves for select
  to authenticated
  using (public.is_staff());

revoke all on table public.booking_moves from public, anon, authenticated, service_role;
grant select on table public.booking_moves to authenticated;

-- -----------------------------------------------------------------------------
-- 3. _size_availability_excluding
-- -----------------------------------------------------------------------------
create function public._size_availability_excluding(
  p_size            public.dumpster_size,
  p_from            date,
  p_to              date,
  p_rental_days     integer,
  p_exclude_booking uuid
)
returns table (
  day       date,
  total     integer,
  committed integer,
  blocked   boolean,
  is_past   boolean
)
language sql
stable
security invoker
set search_path = public
as $$
  with fleet as (
    select count(*)::int as total
    from public.dumpsters
    where size = p_size
      and status <> 'out_of_service'
  ),
  days as (
    select d::date as day
    from generate_series(p_from, p_to, interval '1 day') as d
  )
  select
    days.day,
    fleet.total,
    (
      select count(*)::int
      from public.bookings b
      where b.size_requested = p_size
        and b.status not in ('cancelled', 'returned')
        and b.id is distinct from p_exclude_booking
        and daterange(b.delivery_date, b.pickup_date, '[]')
          && daterange(days.day, days.day + p_rental_days, '[]')
    ) as committed,
    exists (
      select 1
      from public.calendar_blocks cb
      where (cb.size = p_size or cb.size is null)
        and cb.start_time is null
        and (
          daterange(cb.start_date, cb.end_date, '[]') @> days.day
          or daterange(cb.start_date, cb.end_date, '[]') @> (days.day + p_rental_days)
        )
    ) as blocked,
    (days.day < public.yard_today() + 1) as is_past
  from days
  cross join fleet
  order by days.day;
$$;

comment on function public._size_availability_excluding(public.dumpster_size, date, date, integer, uuid) is
  'size_availability (live yard_today version) with one booking left out of the committed count. Called only by booking_move_availability and staff_move_booking (DEFINER). No API role may call it.';

revoke all on function public._size_availability_excluding(public.dumpster_size, date, date, integer, uuid)
  from public, anon, authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. booking_move_availability
-- -----------------------------------------------------------------------------
create function public.booking_move_availability(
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

  v_limit := public.yard_today() + 180;

  return query
    select a.day, a.total, a.committed, a.blocked, a.is_past, (a.day > v_limit) as too_far
    from public._size_availability_excluding(
      v_b.size_requested, p_from, p_to, v_b.pickup_date - v_b.delivery_date, v_b.id
    ) a
    order by a.day;
end;
$$;

comment on function public.booking_move_availability(uuid, date, date) is
  'Staff only. Move-calendar availability for one booking: its size and rental length, the booking itself left out of the count. too_far = more than 180 days after the yard''s today. Max 62 days per call.';

revoke all on function public.booking_move_availability(uuid, date, date)
  from public, anon, authenticated, service_role;
grant execute on function public.booking_move_availability(uuid, date, date) to authenticated;

-- -----------------------------------------------------------------------------
-- 5. staff_move_booking
-- -----------------------------------------------------------------------------
create function public.staff_move_booking(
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

  if p_new_delivery_date < v_today + 1 then
    raise exception 'The new delivery date must be tomorrow or later.'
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
  'Staff only. Moves a confirmed, undelivered booking to a new delivery date (tomorrow..today+180, yard day; no order cutoff), pickup moved with it (rental length kept), the booking itself left out of the capacity check. Clears the driver and route order, releases a reserved unit, optionally approves the matching change request, writes booking_moves. Same request_key twice returns the first move. Price, invoices and pay links untouched.';

revoke all on function public.staff_move_booking(uuid, date, date, text, boolean, uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.staff_move_booking(uuid, date, date, text, boolean, uuid, uuid, text) to authenticated;
