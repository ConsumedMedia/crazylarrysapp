// Mutation proofs for supabase/migrations/20261201000000_quo_sync_status.sql.
//
//   node --use-system-ca scripts/mutate-quo-sync-status-sql.mjs     (repo root)
//
// Each mutation writes a broken COPY of the migration to the OS temp folder
// (the real file is never touched) and runs scripts/probe-quo-sync-status.mjs
// against it with PROBE_MIGRATION. The probe must FAIL. Every run is the
// probe's own always-rolled-back transaction, so nothing is left in the
// database. Only meaningful while the migration is NOT applied (the probe then
// probes the live definitions instead); the runner refuses otherwise.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const FILE = "supabase/migrations/20261201000000_quo_sync_status.sql";
const MUTATIONS = [
  ["staff policy lets everyone read", "using (public.is_staff())", "using (true)"],
  ["anon gets select", "grant select on public.quo_sync_status to authenticated;", "grant select on public.quo_sync_status to authenticated, anon;"],
  ["authenticated gets update", "grant select on public.quo_sync_status to authenticated;", "grant select, update on public.quo_sync_status to authenticated;"],
  ["service_role keeps every default grant", "revoke all on public.quo_sync_status from public, anon, authenticated, service_role;", "revoke all on public.quo_sync_status from public, anon, authenticated;"],
  ["service_role gets insert and delete", "grant select, update on public.quo_sync_status to service_role;", "grant all on public.quo_sync_status to service_role;"],
  ["single-row check dropped", "\n                       constraint quo_sync_status_one_row check (id = 1),", ","],
  ["backfill shape check dropped", "  constraint quo_sync_status_backfill_shape_check check (", "  constraint quo_sync_status_backfill_shape_check check (true or "],
  ["row never created", "insert into public.quo_sync_status (id) values (1);", ""],
  ["webhook writer can move time backwards", "greatest(coalesce(last_webhook_at, '-infinity'::timestamptz), now())", "now()"],
  ["webhook writer is DEFINER", "returns void\nlanguage sql\nsecurity invoker\nset search_path = ''\nas $$\n  update public.quo_sync_status\n     set last_webhook_at", "returns void\nlanguage sql\nsecurity definer\nset search_path = ''\nas $$\n  update public.quo_sync_status\n     set last_webhook_at"],
  ["backfill writer is DEFINER", "returns void\nlanguage sql\nsecurity invoker\nset search_path = ''\nas $$\n  update public.quo_sync_status\n     set last_backfill_at", "returns void\nlanguage sql\nsecurity definer\nset search_path = ''\nas $$\n  update public.quo_sync_status\n     set last_backfill_at"],
  ["authenticated may call the webhook writer", "grant execute on function public.record_quo_webhook_heard() to service_role;", "grant execute on function public.record_quo_webhook_heard() to service_role, authenticated;"],
  ["anon may call the backfill writer", "grant execute on function public.record_quo_backfill_run(boolean, text) to service_role;", "grant execute on function public.record_quo_backfill_run(boolean, text) to service_role, anon;"],
  ["service_role can't call the webhook writer", "grant execute on function public.record_quo_webhook_heard() to service_role;", ""],
  ["service_role can't call the backfill writer", "grant execute on function public.record_quo_backfill_run(boolean, text) to service_role;", ""],
  ["any error text stored", "           when p_error ~ '^[a-z0-9_]{1,64}$' then p_error\n           else 'unknown'", "           else coalesce(p_error, 'unknown')"],
  ["missing code not replaced", "           else 'unknown'\n", "           else p_error\n"],
  ["null ok not treated as failed", "         last_backfill_ok = coalesce(p_ok, false),", "         last_backfill_ok = p_ok,"],
  ["error kept on a good run", "           when coalesce(p_ok, false) then null\n", ""],
  ["webhook writer also stamps the backfill", "     set last_webhook_at = greatest(coalesce(last_webhook_at, '-infinity'::timestamptz), now()),", "     set last_webhook_at = greatest(coalesce(last_webhook_at, '-infinity'::timestamptz), now()), last_backfill_at = coalesce(last_backfill_at, now()), last_backfill_ok = coalesce(last_backfill_ok, true),"],
];

const url = fs.readFileSync(".env.local", "utf8").match(/^DATABASE_URL=(.*)$/m)[1].trim().replace(/^["']|["']$/g, "");
const c = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
await c.connect();
const applied = (await c.query(`select to_regclass('public.quo_sync_status') is not null as x`)).rows[0].x;
await c.end();
if (applied) {
  console.log("migration already applied: the probe checks the live definitions, so SQL mutations prove nothing. Stopping.");
  process.exit(2);
}

const original = fs.readFileSync(FILE, "utf8").replace(/\r\n/g, "\n");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quo-sync-mut-"));
const only = process.argv[2];
let caught = 0;
let survived = 0;
for (const [label, from, to] of MUTATIONS) {
  if (only && !label.includes(only)) continue;
  const n = original.split(from).length - 1;
  if (n !== 1) {
    console.log(`BAD       ${label}: snippet matched ${n} times`);
    survived++;
    continue;
  }
  const copy = path.join(dir, "mutant.sql");
  fs.writeFileSync(copy, original.replace(from, () => to));
  const r = spawnSync(process.execPath, ["--use-system-ca", "scripts/probe-quo-sync-status.mjs"], {
    encoding: "utf8",
    env: { ...process.env, PROBE_MIGRATION: copy },
  });
  const failed = r.status !== 0;
  const firstFail = (r.stdout.split("\n").find((l) => l.startsWith("FAIL")) ?? "").slice(0, 110);
  console.log(`${failed ? "CAUGHT  " : "SURVIVED"}  ${label}${failed ? `   <- ${firstFail}` : ""}`);
  if (failed) caught++;
  else survived++;
}
fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${caught} caught, ${survived} survived or bad`);
process.exit(survived ? 1 : 0);
