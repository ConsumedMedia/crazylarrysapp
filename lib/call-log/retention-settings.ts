import "server-only";
import { createClient } from "@/lib/supabase/server";
import { assertOwner, assertStaff } from "@/lib/auth/requireStaff";
import { isValidRetentionDays } from "./retention-shared";
import { RANGE_ERROR, SAME_ERROR, type CallRetentionSettings, type RetentionChange } from "./retention-settings-shared";

export * from "./retention-settings-shared";

/**
 * Settings → Call transcripts (cl_call_log_settings and its change history,
 * migration 20261211000000), read and written on the signed-in person's own
 * session, never service_role: staff read through RLS, only owners can update,
 * and only transcript_retention_days. Who and when are stamped, and the
 * history written, by the database. Nothing here runs the purge or reads or
 * changes CL_CALL_TRANSCRIPT_PURGE_ENABLED.
 */

/** The setting changed between the review and the confirm; nothing was saved. */
export class StaleRetentionError extends Error {
  constructor(readonly current: number) {
    super(`Someone changed it to ${current} days since you reviewed this. Nothing was saved; review again.`);
    this.name = "StaleRetentionError";
  }
}

const OWNER_ONLY = "Only an owner can change how long transcripts are kept.";

/** The setting with its last 5 changes, or null when it can't be read (the panel says so). */
export async function getCallRetentionSettings(): Promise<CallRetentionSettings | null> {
  await assertStaff();
  const sb = createClient();
  const { data, error } = await sb
    .from("cl_call_log_settings")
    .select("transcript_retention_days, updated_at, updated_by")
    .eq("id", true)
    .maybeSingle();
  if (error || !data) return null;
  const s = data as Record<string, unknown>;
  if (!isValidRetentionDays(s.transcript_retention_days)) return null;

  const hist = await sb
    .from("cl_call_log_settings_changes")
    .select("old_days, new_days, transcripts_due, changed_by, changed_at")
    .order("changed_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(5);
  const rows = hist.error ? null : ((hist.data ?? []) as Array<Record<string, unknown>>);

  // Names of the people involved, as this staff member may see them (hidden
  // and protected accounts are not visible to everyone, so a name can be missing).
  const ids = Array.from(
    new Set([s.updated_by, ...(rows ?? []).map((r) => r.changed_by)].filter((v): v is string => typeof v === "string")),
  );
  const names = new Map<string, string>();
  if (ids.length) {
    const p = await sb.from("profiles").select("id, full_name").in("id", ids);
    for (const r of (p.data ?? []) as Array<{ id: string; full_name: string | null }>) {
      if (r.full_name) names.set(r.id, r.full_name);
    }
  }
  const nameOf = (id: unknown) => (typeof id === "string" ? names.get(id) ?? null : null);

  return {
    days: s.transcript_retention_days,
    updated_at: (s.updated_at as string | null) ?? null,
    updated_by_name: nameOf(s.updated_by),
    changes:
      rows === null
        ? null
        : rows.map(
            (r): RetentionChange => ({
              old_days: Number(r.old_days),
              new_days: Number(r.new_days),
              transcripts_due: Number(r.transcripts_due),
              changed_by_name: nameOf(r.changed_by),
              outside_app: r.changed_by == null,
              changed_at: String(r.changed_at),
            }),
          ),
  };
}

/** How many calls have transcript text older than `days` right now (call_transcript_retention_preview). Owners only. */
export async function previewCallRetention(days: number): Promise<number> {
  await assertOwner();
  if (!isValidRetentionDays(days)) throw new Error(RANGE_ERROR);
  const { data, error } = await createClient().rpc("call_transcript_retention_preview", { p_days: days });
  if (error) {
    if (error.code === "42501") throw new Error(OWNER_ONLY);
    if (error.code === "22023") throw new Error(RANGE_ERROR);
    throw new Error("The count couldn't be worked out. Try again.");
  }
  if (typeof data !== "number" || !Number.isInteger(data) || data < 0) throw new Error("The count couldn't be worked out. Try again.");
  return data;
}

/**
 * Change the setting from `expected` (what the owner reviewed) to `days`.
 * The update only matches while the setting still holds `expected`, so a
 * change made by someone else since the review is never overwritten.
 */
export async function saveCallRetention(days: number, expected: number): Promise<void> {
  await assertOwner();
  if (!isValidRetentionDays(days) || !isValidRetentionDays(expected)) throw new Error(RANGE_ERROR);
  if (days === expected) throw new Error(SAME_ERROR);
  const sb = createClient();
  const { data, error } = await sb
    .from("cl_call_log_settings")
    .update({ transcript_retention_days: days })
    .eq("id", true)
    .eq("transcript_retention_days", expected)
    .select("transcript_retention_days");
  if (error) {
    if (error.code === "23514") throw new Error(RANGE_ERROR);
    if (error.code === "42501") throw new Error(OWNER_ONLY);
    throw new Error("The setting couldn't be saved. Try again.");
  }
  if (Array.isArray(data) && data.length === 1) return;

  // Nothing matched: either it changed since the review, or RLS let nothing through.
  const now = await sb.from("cl_call_log_settings").select("transcript_retention_days").eq("id", true).maybeSingle();
  const current = (now.data as { transcript_retention_days?: unknown } | null)?.transcript_retention_days;
  if (!now.error && isValidRetentionDays(current) && current !== expected) {
    throw new StaleRetentionError(current);
  }
  throw new Error(OWNER_ONLY);
}
