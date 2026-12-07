-- =============================================================================
-- Crazy Larry's Dumpsters - contractor directory
-- =============================================================================
-- Lets staff find a contractor's people when booking:
--   public.contractor_companies   one row per company (name, aliases, default
--                                 delivery address, notes)
--   customers.contractor_company_id / contractor_role
--                                 each contact is an ordinary customers row,
--                                 linked to its company
--
-- Roles: confirmed_default (at most one per company), backup_only,
-- confirm_before_use, or NULL (no preference: staff pick per job). A role
-- needs a company.
--
-- Deleting a company unlinks its contacts (company and role both cleared);
-- the contacts themselves and their bookings stay. The role is cleared by a
-- BEFORE DELETE trigger, because ON DELETE SET NULL only clears the company
-- column and the "role needs a company" check would then refuse the delete.
--
-- Staff only: RLS with is_staff(), like customers. anon gets nothing.
-- Customers and drivers get no policy on contractor_companies, so they read
-- no rows from it.
--
-- Additive and nullable: no existing column, function, policy or grant
-- changes, no existing row is updated. Nothing is backfilled here (the
-- directory is loaded by scripts/import-contractors.mjs). No trigger sends
-- anything.
-- =============================================================================

create table public.contractor_companies (
  id               uuid primary key default gen_random_uuid(),
  name             text not null
                   constraint contractor_companies_name_check check (btrim(name) <> ''),
  aliases          text[] not null default '{}'
                   constraint contractor_companies_aliases_check
                   check (array_position(aliases, null) is null and not ('' = any (aliases))),
  -- "street, city, ST zip", the form bookings.delivery_address uses.
  default_address  text
                   constraint contractor_companies_default_address_check
                   check (default_address is null or btrim(default_address) <> ''),
  notes            text[] not null default '{}'
                   constraint contractor_companies_notes_check
                   check (array_position(notes, null) is null and not ('' = any (notes))),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

comment on table public.contractor_companies is
  'Contractor directory: one row per company. Contacts are customers rows with contractor_company_id set. Staff only.';
comment on column public.contractor_companies.default_address is
  'Usual delivery address, "street, city, ST zip" (the bookings.delivery_address form); suggested first when booking one of its contacts.';

create unique index contractor_companies_name_key
  on public.contractor_companies (lower(btrim(name)));

create trigger contractor_companies_set_updated_at
  before update on public.contractor_companies
  for each row execute function public.set_updated_at();

alter table public.contractor_companies enable row level security;
revoke all on public.contractor_companies from public, anon, authenticated;
grant select, insert, update, delete on public.contractor_companies to authenticated;
create policy "contractor_companies: staff full access" on public.contractor_companies
  for all to authenticated using (public.is_staff()) with check (public.is_staff());

-- -----------------------------------------------------------------------------
-- customers: link a contact to its company
-- -----------------------------------------------------------------------------
alter table public.customers
  add column contractor_company_id uuid
    references public.contractor_companies (id) on delete set null,
  add column contractor_role text
    constraint customers_contractor_role_check
    check (contractor_role in ('confirmed_default', 'backup_only', 'confirm_before_use')),
  add constraint customers_contractor_role_needs_company_check
    check (contractor_role is null or contractor_company_id is not null);

comment on column public.customers.contractor_company_id is
  'The contractor company this contact belongs to (contractor_companies). NULL for ordinary customers.';
comment on column public.customers.contractor_role is
  'confirmed_default (at most one per company) | backup_only | confirm_before_use | NULL (staff pick per job). Needs a company.';

create index customers_contractor_company_id_idx
  on public.customers (contractor_company_id);

create unique index customers_one_confirmed_default_per_company
  on public.customers (contractor_company_id)
  where contractor_role = 'confirmed_default';

-- Clears the role on a company's contacts just before the company is deleted
-- (the foreign key then clears the company). INVOKER: staff deleting a
-- company already update customers through "customers: staff full access".
create function public._clear_contractor_roles()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  update public.customers
     set contractor_role = null
   where contractor_company_id = old.id
     and contractor_role is not null;
  return old;
end;
$$;

comment on function public._clear_contractor_roles() is
  'BEFORE DELETE trigger on contractor_companies: clears contractor_role on its contacts so ON DELETE SET NULL can unlink them. Not callable.';

revoke all on function public._clear_contractor_roles() from public, anon, authenticated, service_role;

create trigger contractor_companies_clear_roles
  before delete on public.contractor_companies
  for each row execute function public._clear_contractor_roles();
