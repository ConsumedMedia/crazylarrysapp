/**
 * Schema security guard — asserts the invariants that stop the "anon key can
 * reach it" bug class, against the linked Supabase project's catalogs.
 *
 * Read-only (catalog SELECTs over DATABASE_URL, the same pg connection the
 * QuickBooks token manager uses). Gated like the other DB tests:
 *   CL_RUN_DB_TESTS=1 npx vitest run lib/db/schema-guard.integration.test.ts
 *
 * Background: migrations 20260923000000 (seven service-only SECURITY DEFINER
 * functions were anon-callable), 20260924000000 (functions private by
 * default), 20260924010000 (tables private by default + RLS auto-enable +
 * existing tables locked down). This test catches drift from ANY source —
 * a migration that forgets a revoke, a table made in the dashboard, a
 * disabled event trigger.
 *
 * If it fails because you intentionally added something: grant it
 * deliberately in a migration and, for a new anon-callable SECURITY DEFINER
 * function, add it to ANON_DEFINER_ALLOWLIST with the reason.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Pool } from "pg";

const RUN = process.env.CL_RUN_DB_TESTS === "1";

/**
 * SECURITY DEFINER functions anon may execute, reviewed 2026-09-24. Each is
 * either guarded internally (is_staff/is_owner -> anon is rejected in-body),
 * public by design, an RLS helper returning only a boolean, or a trigger
 * function (not callable via RPC).
 */
const ANON_DEFINER_ALLOWLIST = new Set([
  // public by design
  "booking_quote(dumpster_size)",
  "size_availability(dumpster_size,date,date,integer)",
  "claim_guest_bookings()", // acts only on auth.uid()'s verified email; no-op for anon
  // RLS / role helpers (boolean or caller's own role)
  "is_owner()",
  "is_staff()",
  "current_user_role()",
  "driver_can_see_customer(uuid)",
  "driver_can_see_dumpster(uuid)",
  // trigger functions
  "handle_new_user()",
  "log_dumpster_created()",
  // is_staff()-guarded in body
  "set_dumpster_status(uuid,dumpster_status)",
  "set_booking_status(uuid,booking_status)",
  "check_job_assignment(uuid,uuid)",
  "clear_unit(uuid)",
  "assign_unit(uuid,uuid)",
  "unassign_job(uuid)",
  "assign_job(uuid,uuid,uuid,boolean)",
  "set_route_order(uuid,date,uuid[])",
  "confirm_job_tags(uuid,text[])",
  "complete_job(uuid)",
  "quickbooks_status()",
  "notification_health()",
]);

describe.skipIf(!RUN)("schema security guard (anon-key exposure invariants)", () => {
  let pool: Pool;
  const q = async <T = Record<string, unknown>>(sql: string): Promise<T[]> =>
    (await pool.query(sql)).rows as T[];

  beforeAll(() => {
    if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
      max: 1,
    });
  });
  afterAll(async () => {
    await pool?.end();
  });

  it("every public table has row level security enabled", async () => {
    const rows = await q<{ relname: string }>(
      `select relname from pg_class
       where relnamespace = 'public'::regnamespace and relkind in ('r','p') and not relrowsecurity`,
    );
    expect(rows.map((r) => r.relname)).toEqual([]);
  });

  it("anon has no privileges on any public table, view or sequence", async () => {
    const rows = await q<{ obj: string; privs: string }>(
      `select c.relname as obj, string_agg(a.privilege_type, ',') as privs
       from pg_class c, aclexplode(c.relacl) a
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m','S')
         and a.grantee = 'anon'::regrole
       group by 1 order by 1`,
    );
    expect(rows).toEqual([]);
  });

  it("authenticated has no TRUNCATE / REFERENCES / TRIGGER on public tables", async () => {
    const rows = await q<{ obj: string; priv: string }>(
      `select c.relname as obj, a.privilege_type as priv
       from pg_class c, aclexplode(c.relacl) a
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','p','v','m')
         and a.grantee = 'authenticated'::regrole
         and a.privilege_type in ('TRUNCATE','REFERENCES','TRIGGER')`,
    );
    expect(rows).toEqual([]);
  });

  it("every public view is security_invoker", async () => {
    const rows = await q<{ relname: string }>(
      `select relname from pg_class
       where relnamespace = 'public'::regnamespace and relkind = 'v'
         and not coalesce('security_invoker=true' = any(reloptions) or 'security_invoker=on' = any(reloptions), false)`,
    );
    expect(rows.map((r) => r.relname)).toEqual([]);
  });

  it("default privileges for postgres: nothing auto-granted to PUBLIC/anon/authenticated", async () => {
    const rows = await q<{ scope: string; type: string; acl: string }>(
      `select coalesce(nullif(defaclnamespace, 0)::regnamespace::text, '<global>') as scope,
              defaclobjtype::text as type, defaclacl::text as acl
       from pg_default_acl
       where defaclrole = 'postgres'::regrole and defaclnamespace in (0, 'public'::regnamespace)
       order by 1, 2`,
    );
    console.log("postgres default ACLs:", JSON.stringify(rows));
    const byKey = new Map(rows.map((r) => [`${r.scope}:${r.type}`, r.acl]));
    // functions: the global row must exist (it's what removes PUBLIC)
    expect(byKey.get("<global>:f")).toBeDefined();
    for (const r of rows) {
      expect(r.acl, `${r.scope}:${r.type}`).not.toMatch(/(^\{|,)=/); // PUBLIC entry
      expect(r.acl, `${r.scope}:${r.type}`).not.toMatch(/\banon=/);
      expect(r.acl, `${r.scope}:${r.type}`).not.toMatch(/\bauthenticated=/);
    }
    for (const t of ["f", "r", "S"]) expect(byKey.has(`public:${t}`), `public:${t}`).toBe(true);
  });

  it("rls_auto_enable event trigger exists and is enabled", async () => {
    const rows = await q<{ evtenabled: string; evtevent: string }>(
      `select evtenabled, evtevent from pg_event_trigger where evtname = 'rls_auto_enable'`,
    );
    expect(rows).toEqual([{ evtenabled: "O", evtevent: "ddl_command_end" }]);
  });

  it("call-log functions (webhook writer, purge, redaction and segment helpers) are INVOKER and callable by service_role only", async () => {
    // Matched by NAME, so every overload is covered whatever its arguments
    // (20261110010000 replaced the 3-argument ingest with a 4-argument one).
    const rows = await q<{ fn: string; definer: boolean; anon_x: boolean; auth_x: boolean; svc_x: boolean }>(
      `select p.oid::regprocedure::text as fn, p.prosecdef as definer,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('ingest_quo_call_event', 'purge_call_transcripts', '_redact_card_numbers',
                           '_quo_segment', '_quo_merge_segments')
       order by 1`,
    );
    // Before 20261028000000 is applied there is nothing to check.
    for (const r of rows) {
      expect({ fn: r.fn, definer: r.definer, anon_x: r.anon_x, auth_x: r.auth_x, svc_x: r.svc_x }).toEqual({
        fn: r.fn,
        definer: false,
        anon_x: false,
        auth_x: false,
        svc_x: true,
      });
    }
    // Two overloads would make the webhook's 3-argument call ambiguous.
    expect(rows.filter((r) => r.fn.startsWith("ingest_quo_call_event(")).length).toBeLessThanOrEqual(1);
  });

  it("pay-link tables: staff read through RLS only; the lookup counter has no API access", async () => {
    const rows = await q<{ t: string; rls: boolean; sel: boolean; ins: boolean; upd: boolean; del: boolean }>(
      `select c.relname as t, c.relrowsecurity as rls,
              has_any_column_privilege('authenticated', c.oid, 'SELECT') as sel,
              has_table_privilege('authenticated', c.oid, 'INSERT') as ins,
              has_table_privilege('authenticated', c.oid, 'UPDATE') as upd,
              has_table_privilege('authenticated', c.oid, 'DELETE') as del
       from pg_class c
       where c.relnamespace = 'public'::regnamespace
         and c.relname in ('cl_pay_link_settings','pay_links','pay_link_events','consent_records','pay_link_lookup_attempts')
       order by 1`,
    );
    // Before migration 20261103000000 is applied there is nothing to check.
    if (rows.length === 0) return;
    expect(rows).toEqual([
      { t: "cl_pay_link_settings", rls: true, sel: true, ins: false, upd: true, del: false },
      { t: "consent_records", rls: true, sel: true, ins: false, upd: false, del: false },
      { t: "pay_link_events", rls: true, sel: true, ins: false, upd: false, del: false },
      { t: "pay_link_lookup_attempts", rls: true, sel: false, ins: false, upd: false, del: false },
      { t: "pay_links", rls: true, sel: true, ins: false, upd: false, del: false },
    ]);
  });

  it("order cutoff: settings readable by staff, the two setting columns writable through RLS only, nothing for anon; the floor and create_booking for service_role only; the clock and assert for no API role", async () => {
    const tbl = await q<{ rls: boolean; anon_sel: boolean; sel: boolean; ins: boolean; del: boolean; upd_on: boolean; upd_time: boolean; upd_other: boolean }>(
      `select c.relrowsecurity as rls,
              has_table_privilege('anon', c.oid, 'SELECT') as anon_sel,
              has_table_privilege('authenticated', c.oid, 'SELECT') as sel,
              has_table_privilege('authenticated', c.oid, 'INSERT') as ins,
              has_table_privilege('authenticated', c.oid, 'DELETE') as del,
              has_column_privilege('authenticated', c.oid, 'cutoff_enabled', 'UPDATE') as upd_on,
              has_column_privilege('authenticated', c.oid, 'cutoff_time', 'UPDATE') as upd_time,
              (has_column_privilege('authenticated', c.oid, 'updated_by', 'UPDATE')
               or has_column_privilege('authenticated', c.oid, 'id', 'UPDATE')) as upd_other
       from pg_class c where c.oid = to_regclass('public.cl_booking_settings')`,
    );
    // Before migration 20261111000000 is applied there is nothing to check.
    for (const r of tbl) {
      expect(r).toEqual({ rls: true, anon_sel: false, sel: true, ins: false, del: false, upd_on: true, upd_time: true, upd_other: false });
    }
    const fns = await q<{ fn: string; anon_x: boolean; auth_x: boolean; svc_x: boolean }>(
      `select p.oid::regprocedure::text as fn,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('booking_delivery_floor', '_booking_clock', '_assert_online_delivery_floor', '_stamp_booking_settings', 'create_booking')
       order by 1`,
    );
    const ownerOnly = new Set(["_booking_clock", "_assert_online_delivery_floor", "_stamp_booking_settings"]);
    for (const r of fns) {
      expect({ ...r }).toEqual({ fn: r.fn, anon_x: false, auth_x: false, svc_x: !ownerOnly.has(r.fn.split("(")[0]) });
    }
  });

  it("pay_links.token_encrypted (once it exists) is readable by service_role only", async () => {
    const rows = await q<{ auth_x: boolean; anon_x: boolean; svc_x: boolean }>(
      `select has_column_privilege('authenticated', 'public.pay_links', 'token_encrypted', 'SELECT') as auth_x,
              has_column_privilege('anon', 'public.pay_links', 'token_encrypted', 'SELECT') as anon_x,
              has_column_privilege('service_role', 'public.pay_links', 'token_encrypted', 'SELECT') as svc_x
       from information_schema.columns
       where table_schema = 'public' and table_name = 'pay_links' and column_name = 'token_encrypted'`,
    );
    // Before migration 20261103010000 is applied there is nothing to check.
    for (const r of rows) expect(r).toEqual({ auth_x: false, anon_x: false, svc_x: true });
  });

  it("notifications_log.redirected_via (once it exists): staff can read it, anon can't, and it is checked against the three test variables", async () => {
    const rows = await q<{ auth_sel: boolean; anon_sel: boolean; svc_ins: boolean; checked: boolean }>(
      `select has_column_privilege('authenticated', 'public.notifications_log', 'redirected_via', 'SELECT') as auth_sel,
              has_column_privilege('anon', 'public.notifications_log', 'redirected_via', 'SELECT') as anon_sel,
              has_column_privilege('service_role', 'public.notifications_log', 'redirected_via', 'INSERT') as svc_ins,
              exists (select 1 from pg_constraint
                      where conrelid = 'public.notifications_log'::regclass
                        and conname = 'notifications_log_redirected_via_check' and convalidated) as checked
       from information_schema.columns
       where table_schema = 'public' and table_name = 'notifications_log' and column_name = 'redirected_via'`,
    );
    // Before migration 20261112000000 is applied there is nothing to check.
    for (const r of rows) expect(r).toEqual({ auth_sel: true, anon_sel: false, svc_ins: true, checked: true });
  });

  it("SMS opt-outs (once they exist): staff read the two tables through RLS only; record/block/purge for service_role, resolve for staff, helpers for nobody", async () => {
    const tables = await q<{ t: string; rls: boolean; a_sel: boolean; a_write: boolean; anon_any: boolean }>(
      `select c.relname as t, c.relrowsecurity as rls,
              has_table_privilege('authenticated', c.oid, 'SELECT') as a_sel,
              has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') as a_write,
              has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE') as anon_any
       from pg_class c
       where c.relnamespace = 'public'::regnamespace and c.relname in ('sms_opt_outs', 'sms_inbound_events')
       order by 1`,
    );
    // Before migration 20261113000000 is applied there is nothing to check.
    for (const r of tables) expect(r).toEqual({ t: r.t, rls: true, a_sel: true, a_write: false, anon_any: false });

    const fns = await q<{ fn: string; definer: boolean; anon_x: boolean; auth_x: boolean; svc_x: boolean }>(
      `select p.proname as fn, p.prosecdef as definer,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('_sms_phone_key', '_apply_sms_opt_out', 'record_sms_inbound', 'sms_block_status', 'resolve_sms_review', 'purge_sms_review_text')
       order by 1`,
    );
    const want: Record<string, { definer: boolean; auth_x: boolean; svc_x: boolean }> = {
      _apply_sms_opt_out: { definer: false, auth_x: false, svc_x: false },
      _sms_phone_key: { definer: false, auth_x: false, svc_x: false },
      purge_sms_review_text: { definer: false, auth_x: false, svc_x: true },
      record_sms_inbound: { definer: true, auth_x: false, svc_x: true },
      resolve_sms_review: { definer: true, auth_x: true, svc_x: false },
      sms_block_status: { definer: true, auth_x: false, svc_x: true },
    };
    for (const r of fns) expect(r).toEqual({ fn: r.fn, anon_x: false, ...want[r.fn] });
  });

  it("Quo sync status (once it exists): staff read through RLS, service_role select+update only, the two writers INVOKER and service_role only, nothing for anon", async () => {
    const t = await q<{ rls: boolean; anon_any: boolean; a_sel: boolean; a_write: boolean; s_sel: boolean; s_upd: boolean; s_ins_del: boolean }>(
      `select c.relrowsecurity as rls,
              has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
              has_table_privilege('authenticated', c.oid, 'SELECT') as a_sel,
              has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE') as a_write,
              has_table_privilege('service_role', c.oid, 'SELECT') as s_sel,
              has_table_privilege('service_role', c.oid, 'UPDATE') as s_upd,
              has_table_privilege('service_role', c.oid, 'INSERT,DELETE,TRUNCATE') as s_ins_del
       from pg_class c
       where c.relnamespace = 'public'::regnamespace and c.relname = 'quo_sync_status'`,
    );
    // Before migration 20261201000000 is applied there is nothing to check.
    if (t.length === 0) return;
    expect(t).toEqual([{ rls: true, anon_any: false, a_sel: true, a_write: false, s_sel: true, s_upd: true, s_ins_del: false }]);

    const fns = await q<{ fn: string; definer: boolean; anon_x: boolean; auth_x: boolean; svc_x: boolean }>(
      `select p.proname as fn, p.prosecdef as definer,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('record_quo_webhook_heard', 'record_quo_backfill_run')
       order by 1`,
    );
    expect(fns).toEqual([
      { fn: "record_quo_backfill_run", definer: false, anon_x: false, auth_x: false, svc_x: true },
      { fn: "record_quo_webhook_heard", definer: false, anon_x: false, auth_x: false, svc_x: true },
    ]);
  });

  it("contractor directory (once it exists): staff-only table through RLS, nothing for anon, role checks on customers, the role-clearing trigger callable by no API role", async () => {
    const t = await q<{ rls: boolean; anon_any: boolean; a_crud: boolean; a_extra: boolean; policies: string }>(
      `select c.relrowsecurity as rls,
              has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
              (has_table_privilege('authenticated', c.oid, 'SELECT') and has_table_privilege('authenticated', c.oid, 'INSERT')
               and has_table_privilege('authenticated', c.oid, 'UPDATE') and has_table_privilege('authenticated', c.oid, 'DELETE')) as a_crud,
              has_table_privilege('authenticated', c.oid, 'TRUNCATE,REFERENCES,TRIGGER') as a_extra,
              (select string_agg(policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, ''), '; ' order by policyname)
                 from pg_policies where schemaname = 'public' and tablename = 'contractor_companies') as policies
       from pg_class c
       where c.relnamespace = 'public'::regnamespace and c.relname = 'contractor_companies'`,
    );
    // Before migration 20261207000000 is applied there is nothing to check.
    if (t.length === 0) return;
    expect(t).toEqual([
      {
        rls: true,
        anon_any: false,
        a_crud: true,
        a_extra: false,
        policies: "contractor_companies: staff full access ALL {authenticated} is_staff() is_staff()",
      },
    ]);

    const cons = await q<{ conname: string }>(
      `select conname from pg_constraint
       where conrelid = 'public.customers'::regclass and convalidated
         and conname in ('customers_contractor_role_check', 'customers_contractor_role_needs_company_check', 'customers_contractor_company_id_fkey')
       order by 1`,
    );
    expect(cons.map((r) => r.conname)).toEqual([
      "customers_contractor_company_id_fkey",
      "customers_contractor_role_check",
      "customers_contractor_role_needs_company_check",
    ]);
    const idx = await q<{ indexname: string }>(
      `select indexname from pg_indexes where schemaname = 'public'
         and indexname in ('contractor_companies_name_key', 'customers_one_confirmed_default_per_company')
         and indexdef like 'CREATE UNIQUE INDEX%' order by 1`,
    );
    expect(idx.map((r) => r.indexname)).toEqual(["contractor_companies_name_key", "customers_one_confirmed_default_per_company"]);

    const fns = await q<{ fn: string; definer: boolean; anon_x: boolean; auth_x: boolean; svc_x: boolean }>(
      `select p.proname as fn, p.prosecdef as definer,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.proname = '_clear_contractor_roles'`,
    );
    expect(fns).toEqual([{ fn: "_clear_contractor_roles", definer: false, anon_x: false, auth_x: false, svc_x: false }]);
  });

  it("pay-link functions: staff RPCs for authenticated, the public page's RPCs for service_role only", async () => {
    const rows = await q<{ fn: string; auth_x: boolean; svc_x: boolean }>(
      `select p.oid::regprocedure::text as fn,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and (p.proname like '%pay_link%' or p.proname = 'resolve_payment_attempt')
       order by 1`,
    );
    if (rows.length === 0) return;
    const STAFF = new Set(["issue_pay_link", "staff_create_pay_link_booking", "resolve_payment_attempt", "pay_link_live_counts"]);
    for (const r of rows) {
      const name = r.fn.split("(")[0];
      expect(r.auth_x, r.fn).toBe(STAFF.has(name));
      if (!name.startsWith("_") && !["end_pay_links_on_booking_change", "validate_pay_link_settings", "clear_pay_link_token"].includes(name)) {
        expect(r.svc_x, r.fn).toBe(true);
      }
    }
  });

  it("driver access requires drivers.active (every policy and helper that matches a driver by auth.uid())", async () => {
    // Before migration 20261109010000 is applied there is nothing to check.
    const [applied] = await q<{ n: number }>(
      `select count(*)::int as n from supabase_migrations.schema_migrations where version = '20261109010000'`,
    );
    if (applied.n === 0) return;
    // Any policy outside the drivers table that joins drivers on the caller
    // must also require d.active. "drivers: driver reads own record" is left
    // without it on purpose (the inactive banner needs that row).
    const policies = await q<{ name: string; expr: string }>(
      `select schemaname || '.' || tablename || ': ' || policyname as name, coalesce(qual, '') || ' ' || coalesce(with_check, '') as expr
       from pg_policies
       where not (schemaname = 'public' and tablename = 'drivers')
         and (coalesce(qual, '') || coalesce(with_check, '')) ~ 'drivers d'
       order by 1`,
    );
    expect(policies.length).toBeGreaterThanOrEqual(7);
    for (const p of policies) expect(p.expr, p.name).toContain("(d.profile_id = auth.uid()) AND d.active");
    // Helpers and RPCs that let a driver through on d.profile_id = auth.uid().
    const fns = await q<{ fn: string; src: string }>(
      `select p.oid::regprocedure::text as fn, p.prosrc as src from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.prosrc ~ 'd\\.profile_id = auth\\.uid\\(\\)'
       order by 1`,
    );
    expect(fns.map((f) => f.fn)).toEqual(
      expect.arrayContaining(["complete_job(uuid)", "driver_can_see_customer(uuid)", "driver_can_see_dumpster(uuid)"]),
    );
    for (const f of fns) expect(f.src, f.fn).toMatch(/d\.profile_id = auth\.uid\(\)\s+and d\.active/);
  });

  it("driver calendar (once it exists): DEFINER with search_path=public, EXECUTE for authenticated only, active-driver check in the body", async () => {
    const rows = await q<{
      definer: boolean;
      config: string | null;
      lang: string;
      volatility: string;
      owner: string;
      anon_x: boolean;
      auth_x: boolean;
      svc_x: boolean;
      public_x: boolean;
      src: string;
    }>(
      `select p.prosecdef as definer, p.proconfig::text as config, l.lanname as lang, p.provolatile as volatility,
              pg_get_userbyid(p.proowner) as owner,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x,
              p.prosrc as src
       from pg_proc p join pg_language l on l.oid = p.prolang
       where p.oid = to_regprocedure('public.driver_calendar_jobs(date,date)')`,
    );
    // Before migration 20261208000000 is applied there is nothing to check.
    if (rows.length === 0) return;
    const { src, ...meta } = rows[0];
    expect(meta).toEqual({
      definer: true,
      config: "{search_path=public}",
      lang: "plpgsql",
      volatility: "s",
      owner: "postgres",
      anon_x: false,
      auth_x: true,
      svc_x: false,
      public_x: false,
    });
    // Refuses anyone who is neither staff nor an ACTIVE driver, and NULLs the
    // hidden columns unless the row is the caller's own (or the caller is staff).
    expect(src).toMatch(/d\.profile_id = auth\.uid\(\)\s+and d\.active/);
    expect(src).toContain("v_admin := public.is_staff();");
    for (const col of ["b.id", "b.status", "b.payment_status", "c.full_name", "c.company_name", "c.phone", "c.email", "b.placement_notes", "b.debris_type"]) {
      expect(src).toContain(`case when f.full_detail then ${col} end`);
    }
  });

  it("booking moves (once they exist): staff read the audit table through RLS only; the two staff RPCs DEFINER for authenticated only; the availability helper for no API role", async () => {
    const t = await q<{ rls: boolean; anon_any: boolean; svc_any: boolean; a_select: boolean; a_write: boolean; policies: string }>(
      `select c.relrowsecurity as rls,
              has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
              has_table_privilege('service_role', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as svc_any,
              has_table_privilege('authenticated', c.oid, 'SELECT') as a_select,
              has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as a_write,
              (select string_agg(policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, ''), '; ' order by policyname)
                 from pg_policies where schemaname = 'public' and tablename = 'booking_moves') as policies
       from pg_class c
       where c.relnamespace = 'public'::regnamespace and c.relname = 'booking_moves'`,
    );
    // Before migration 20261210000000 is applied there is nothing to check.
    if (t.length === 0) return;
    expect(t).toEqual([
      {
        rls: true,
        anon_any: false,
        svc_any: false,
        a_select: true,
        a_write: false,
        policies: "booking_moves: staff read SELECT {authenticated} is_staff() ",
      },
    ]);

    const fns = await q<{ fn: string; definer: boolean; config: string | null; anon_x: boolean; auth_x: boolean; svc_x: boolean; public_x: boolean; staff_check: boolean }>(
      `select p.oid::regprocedure::text as fn, p.prosecdef as definer, p.proconfig::text as config,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x,
              p.prosrc ~ 'is null or not public\\.is_staff\\(\\) then' as staff_check
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('staff_move_booking', 'booking_move_availability', '_size_availability_excluding')
       order by 1`,
    );
    const base = { config: "{search_path=public}", anon_x: false, svc_x: false, public_x: false };
    expect(fns).toEqual([
      { fn: "_size_availability_excluding(dumpster_size,date,date,integer,uuid)", ...base, definer: false, auth_x: false, staff_check: false },
      { fn: "booking_move_availability(uuid,date,date)", ...base, definer: true, auth_x: true, staff_check: true },
      { fn: "staff_move_booking(uuid,date,date,text,boolean,uuid,uuid,text)", ...base, definer: true, auth_x: true, staff_check: true },
    ]);
  });

  it("booking moves to today (once 20261217000000 is applied): exact ACLs (authenticated only on the two staff functions, nothing on the helper), the yard's today and never the UTC day, today allowed for moves only", async () => {
    const fns = await q<{ fn: string; acl: string | null; definer: boolean; config: string | null; same_day: boolean; yard: boolean; utc: boolean }>(
      `select p.oid::regprocedure::text as fn, p.proacl::text as acl, p.prosecdef as definer, p.proconfig::text as config,
              (p.prosrc like '%must be today or later%' or p.prosrc like '%(a.day < v_today) as is_past%') as same_day,
              p.prosrc like '%public.yard_today()%' as yard,
              p.prosrc ~* 'current_date|now\\(\\)::date|localtimestamp' as utc
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('staff_move_booking', 'booking_move_availability', '_size_availability_excluding', 'size_availability')
       order by 1`,
    );
    // Before migration 20261217000000 is applied there is nothing to check.
    if (!fns.some((f) => f.fn.startsWith("staff_move_booking(") && f.same_day)) return;
    const staffFn = { acl: "{postgres=X/postgres,authenticated=X/postgres}", definer: true, config: "{search_path=public}", same_day: true, yard: true, utc: false };
    expect(fns).toEqual([
      // The helper and the public calendar keep "today is past": the online and phone floor.
      { fn: "_size_availability_excluding(dumpster_size,date,date,integer,uuid)", acl: "{postgres=X/postgres}", definer: false, config: "{search_path=public}", same_day: false, yard: true, utc: false },
      { fn: "booking_move_availability(uuid,date,date)", ...staffFn },
      { fn: "size_availability(dumpster_size,date,date,integer)", acl: expect.any(String), definer: true, config: "{search_path=public}", same_day: false, yard: true, utc: false },
      { fn: "staff_move_booking(uuid,date,date,text,boolean,uuid,uuid,text)", ...staffFn },
    ]);
  });

  it("call transcript retention (once it exists): staff read both tables through RLS, owners update one column, history written by trigger only; the rule INVOKER for authenticated + service_role, preview for authenticated, batch purge for service_role, triggers for no API role; nothing for anon", async () => {
    const t = await q<{ t: string; rls: boolean; anon_any: boolean; a_select: boolean; a_write: boolean; s_select: boolean; s_write: boolean; policies: string }>(
      `select c.relname as t, c.relrowsecurity as rls,
              has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_any,
              has_table_privilege('authenticated', c.oid, 'SELECT') as a_select,
              has_table_privilege('authenticated', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as a_write,
              has_table_privilege('service_role', c.oid, 'SELECT') as s_select,
              has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as s_write,
              (select string_agg(policyname || ' ' || cmd || ' ' || roles::text || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, ''), '; ' order by policyname)
                 from pg_policies where schemaname = 'public' and tablename = c.relname) as policies
       from pg_class c
       where c.relnamespace = 'public'::regnamespace and c.relname in ('cl_call_log_settings', 'cl_call_log_settings_changes')
       order by 1`,
    );
    // Before migration 20261211000000 is applied there is nothing to check.
    if (t.length === 0) return;
    expect(t).toEqual([
      {
        t: "cl_call_log_settings",
        rls: true,
        anon_any: false,
        a_select: true,
        a_write: false,
        s_select: true,
        s_write: false,
        policies:
          "cl_call_log_settings: owner update UPDATE {authenticated} is_owner() is_owner(); cl_call_log_settings: staff read SELECT {authenticated} is_staff() ",
      },
      {
        t: "cl_call_log_settings_changes",
        rls: true,
        anon_any: false,
        a_select: true,
        a_write: false,
        s_select: false,
        s_write: false,
        policies: "cl_call_log_settings_changes: staff read SELECT {authenticated} is_staff() ",
      },
    ]);

    const cols = await q<{ col: string }>(
      `select a.attname as col from pg_attribute a
       where a.attrelid = 'public.cl_call_log_settings'::regclass and a.attnum > 0 and not a.attisdropped
         and has_column_privilege('authenticated', a.attrelid, a.attname, 'UPDATE')`,
    );
    expect(cols).toEqual([{ col: "transcript_retention_days" }]);

    const fns = await q<{ fn: string; definer: boolean; config: string | null; anon_x: boolean; auth_x: boolean; svc_x: boolean; public_x: boolean }>(
      `select p.oid::regprocedure::text as fn, p.prosecdef as definer, p.proconfig::text as config,
              has_function_privilege('anon', p.oid, 'execute') as anon_x,
              has_function_privilege('authenticated', p.oid, 'execute') as auth_x,
              has_function_privilege('service_role', p.oid, 'execute') as svc_x,
              exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0) as public_x
       from pg_proc p
       where p.pronamespace = 'public'::regnamespace
         and p.proname in ('call_transcript_retention_days', 'call_older_than_days', 'call_transcript_due', 'call_past_retention',
                           'call_transcript_retention_preview', 'purge_call_transcripts_due', '_stamp_call_log_settings', '_log_call_log_settings_change')
       order by 1`,
    );
    const f = (fn: string, definer: boolean, auth_x: boolean, svc_x: boolean) => ({
      fn,
      definer,
      config: "{search_path=public}",
      anon_x: false,
      auth_x,
      svc_x,
      public_x: false,
    });
    expect(fns).toEqual([
      f("_log_call_log_settings_change()", true, false, false),
      f("_stamp_call_log_settings()", false, false, false),
      f("call_older_than_days(timestamp with time zone,timestamp with time zone,integer)", false, true, true),
      f("call_past_retention(call_transcripts)", false, true, true),
      f("call_transcript_due(call_transcripts,integer)", false, true, true),
      f("call_transcript_retention_days()", false, true, true),
      f("call_transcript_retention_preview(integer)", false, true, false),
      f("purge_call_transcripts_due(integer)", false, false, true),
    ]);
  });

  it("no un-reviewed SECURITY DEFINER function is executable by anon", async () => {
    const rows = await q<{ fn: string }>(
      `select p.oid::regprocedure::text as fn from pg_proc p
       where p.pronamespace = 'public'::regnamespace and p.prosecdef
         and has_function_privilege('anon', p.oid, 'execute')
       order by 1`,
    );
    const unreviewed = rows.map((r) => r.fn).filter((fn) => !ANON_DEFINER_ALLOWLIST.has(fn));
    expect(unreviewed).toEqual([]);
  });
});
