-- Driver calendar: every driver's jobs in a date range, for the driver app.
--
-- Client decision (2026-12-08): a driver sees other drivers' jobs, but never
-- the customer's name; a driver with admin privileges sees everything. Nathan
-- added: on other drivers' jobs also hide the company name, phone, email,
-- payment, booking status and every free-text field (notes, debris type),
-- because those often carry names. Shown on every row: job type, job status,
-- date, stop order, size, delivery address, unit number, job tags and the
-- assigned driver's name.
--
-- Who gets what:
--   no session                      -> 42501
--   is_staff() (profiles.role staff or owner = "admin privileges")
--                                   -> full detail on every row
--   active drivers row (plain driver)
--                                   -> full detail on own jobs, limited on the rest
--   anyone else (inactive plain driver, customer, removed account)
--                                   -> 42501, nothing returned
--   anon                            -> no EXECUTE at all
--
-- The limited columns are NULLed here, in SQL, so they never leave the
-- database for a plain driver. Cancelled jobs and jobs on cancelled bookings
-- are never returned. The range is at most 42 days (the month grid).
--
-- SECURITY DEFINER because a plain driver's RLS ("jobs: driver reads assigned
-- jobs") only shows their own rows; that policy is NOT changed or widened.
-- All the privacy filtering for other drivers' jobs lives in this function.
--
-- Private by default: revoked from PUBLIC, anon and service_role (default
-- privileges would hand service_role EXECUTE); granted to authenticated only.
--
-- Rolled-back probe:            scripts/probe-driver-calendar.mjs
-- SQL mutation proofs:          scripts/mutate-driver-calendar-sql.mjs
-- Read-only post-apply check:   scripts/check-driver-calendar-applied.mjs

create function public.driver_calendar_jobs(p_from date, p_to date)
returns table (
  job_id           uuid,
  job_type         public.job_type,
  job_status       public.job_status,
  scheduled_date   date,
  route_order      integer,
  driver_id        uuid,
  driver_name      text,
  is_mine          boolean,
  full_detail      boolean,
  size             public.dumpster_size,
  delivery_address text,
  unit_number      text,
  job_tags         text[],
  -- full detail only: NULL on other drivers' jobs for a plain driver
  booking_id       uuid,
  booking_status   public.booking_status,
  payment_status   public.payment_status,
  customer_name    text,
  customer_company text,
  customer_phone   text,
  customer_email   text,
  placement_notes  text,
  debris_type      text
)
language plpgsql
stable
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_admin  boolean;
  v_driver uuid;
begin
  if auth.uid() is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;

  v_admin := public.is_staff();

  select d.id into v_driver
  from public.drivers d
  where d.profile_id = auth.uid()
    and d.active;

  if not v_admin and v_driver is null then
    raise exception 'Active driver or staff access required' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_from > p_to then
    raise exception 'Bad date range' using errcode = '22023';
  end if;
  if p_to - p_from > 41 then
    raise exception 'Date range too long (at most 42 days)' using errcode = '22023';
  end if;

  return query
  select
    j.id,
    j.type,
    j.status,
    j.scheduled_date,
    j.route_order,
    j.driver_id,
    dr.full_name,
    f.is_mine,
    f.full_detail,
    b.size_requested,
    b.delivery_address,
    du.unit_number,
    b.job_tags,
    case when f.full_detail then b.id end,
    case when f.full_detail then b.status end,
    case when f.full_detail then b.payment_status end,
    case when f.full_detail then c.full_name end,
    case when f.full_detail then c.company_name end,
    case when f.full_detail then c.phone end,
    case when f.full_detail then c.email end,
    case when f.full_detail then b.placement_notes end,
    case when f.full_detail then b.debris_type end
  from public.jobs j
  join public.bookings b on b.id = j.booking_id
  join public.customers c on c.id = b.customer_id
  left join public.drivers dr on dr.id = j.driver_id
  left join public.dumpsters du on du.id = b.dumpster_id
  cross join lateral (
    select
      coalesce(j.driver_id = v_driver, false) as is_mine,
      v_admin or coalesce(j.driver_id = v_driver, false) as full_detail
  ) f
  where j.scheduled_date between p_from and p_to
    and j.status <> 'cancelled'
    and b.status <> 'cancelled'
  order by j.scheduled_date, j.route_order nulls last, j.type, j.id;
end;
$$;

comment on function public.driver_calendar_jobs(date, date) is
  'Driver app calendar. Staff/owner: every row in full. Active driver: own jobs in full, other drivers'' jobs without customer name, company, phone, email, notes, debris type, payment or booking status. Anyone else: 42501. Max 42 days; cancelled jobs and bookings left out.';

revoke all on function public.driver_calendar_jobs(date, date) from public, anon, authenticated, service_role;
grant execute on function public.driver_calendar_jobs(date, date) to authenticated;
