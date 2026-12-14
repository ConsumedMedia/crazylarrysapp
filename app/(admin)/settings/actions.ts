"use server";

import { revalidatePath } from "next/cache";
import {
  updateSizePricing,
  updatePricingSettings,
} from "@/lib/bookings/pricing";
import { isDumpsterSize } from "@/lib/dumpsters/state-machine";
import { NotAuthorizedError } from "@/lib/auth/requireStaff";
import { parsePayLinkSettingsForm, savePayLinkSettings } from "@/lib/pay-links/settings";
import { parseCutoffSettingsForm, saveBookingCutoffSettings } from "@/lib/bookings/cutoff-settings";
import { formatCutoffTime } from "@/lib/bookings/cutoff-shared";
import {
  parseRetentionForm,
  previewCallRetention,
  saveCallRetention,
  SAME_ERROR,
  StaleRetentionError,
  type RetentionState,
} from "@/lib/call-log/retention-settings";

export interface SettingsState {
  ok: boolean;
  error?: string;
  message?: string;
}

function toState(e: unknown): SettingsState {
  if (e instanceof NotAuthorizedError) return { ok: false, error: e.message };
  const msg = e instanceof Error ? e.message : "Something went wrong.";
  return { ok: false, error: msg };
}

function money(v: FormDataEntryValue | null): number {
  const n = Number(String(v ?? "").replace(/[^0-9.]/g, ""));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : NaN;
}

export async function savePayLinkSettingsAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const parsed = parsePayLinkSettingsForm(formData);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  try {
    await savePayLinkSettings(parsed.value);
    revalidatePath("/settings");
    return {
      ok: true,
      message: parsed.value.enabled ? "Pay links saved — they are ON." : "Pay links saved — they are off.",
    };
  } catch (e) {
    return toState(e);
  }
}

export async function saveBookingCutoffAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const parsed = parseCutoffSettingsForm(formData);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  try {
    await saveBookingCutoffSettings(parsed.value);
    revalidatePath("/settings");
    const t = formatCutoffTime(parsed.value.cutoff_time);
    return {
      ok: true,
      message: parsed.value.cutoff_enabled
        ? `Order cutoff saved — ON at ${t} Eastern.`
        : `Order cutoff saved — off (time set to ${t}).`,
    };
  } catch (e) {
    return toState(e);
  }
}

/**
 * Settings → Call transcripts, one action for the panel's three steps, each
 * from its own form (hidden "intent"): review (owner only: the count of
 * transcripts due at the new number), confirm (owner only: save, only if the
 * setting still holds the value that was reviewed) and back. No confirm()
 * pop-up. Saving never runs the purge or touches its flag.
 */
export async function callRetentionAction(_prev: RetentionState, formData: FormData): Promise<RetentionState> {
  const intent = String(formData.get("intent") ?? "");
  if (intent === "back") return { stage: "edit" };
  if (intent !== "review" && intent !== "confirm") return { stage: "edit", error: "Something went wrong. Reload the page." };
  const parsed = parseRetentionForm(formData);
  if (!parsed.ok) return { stage: "edit", error: parsed.error };
  const { days, expected } = parsed;
  if (days === expected) return { stage: "edit", error: SAME_ERROR };
  try {
    if (intent === "review") {
      const due = await previewCallRetention(days);
      return { stage: "review", days, expected, due };
    }
    await saveCallRetention(days, expected);
    revalidatePath("/settings");
    revalidatePath("/call-log");
    return { stage: "edit", message: `Saved — transcripts are kept ${days} days.` };
  } catch (e) {
    // Show the value someone else saved, so the next review starts from it.
    if (e instanceof StaleRetentionError) revalidatePath("/settings");
    return { stage: "edit", error: toState(e).error };
  }
}

export async function saveSizePricingAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const size = String(formData.get("size") ?? "");
  if (!isDumpsterSize(size)) return { ok: false, error: "Unknown size." };
  const base = money(formData.get("base_price"));
  if (Number.isNaN(base)) return { ok: false, error: "Enter a valid price." };
  const active = formData.get("is_active") === "on";
  if (active && base <= 0) {
    return { ok: false, error: "Set a price above $0 before activating." };
  }
  try {
    await updateSizePricing(size, { base_price: base, is_active: active });
    revalidatePath("/settings");
    return { ok: true, message: `${size.replace("yd", " yd")} saved.` };
  } catch (e) {
    return toState(e);
  }
}

export async function saveGlobalSettingsAction(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const extraDay = money(formData.get("extra_day_rate"));
  const overageTon = money(formData.get("overage_ton_rate"));
  const drivewayFee = money(formData.get("driveway_fee_rate"));
  const ccFeePct = Number(String(formData.get("credit_card_fee_pct") ?? ""));
  const taxPct = Number(String(formData.get("tax_rate_pct") ?? ""));
  if (Number.isNaN(extraDay) || Number.isNaN(overageTon) || Number.isNaN(drivewayFee)) {
    return { ok: false, error: "Enter valid dollar amounts." };
  }
  if (!Number.isFinite(ccFeePct) || ccFeePct < 0 || ccFeePct >= 100) {
    return { ok: false, error: "Credit card fee must be a percentage between 0 and 100." };
  }
  if (!Number.isFinite(taxPct) || taxPct < 0 || taxPct >= 100) {
    return { ok: false, error: "Tax rate must be a percentage between 0 and 100." };
  }
  try {
    await updatePricingSettings({
      extra_day_rate: extraDay,
      overage_ton_rate: overageTon,
      driveway_fee_rate: drivewayFee,
      credit_card_fee_rate: Math.round((ccFeePct / 100) * 10000) / 10000,
      tax_rate: Math.round((taxPct / 100) * 10000) / 10000,
      tax_jurisdiction: String(formData.get("tax_jurisdiction") ?? "").trim() || null,
      tax_verified: formData.get("tax_verified") === "on",
      tax_verified_note:
        String(formData.get("tax_verified_note") ?? "").trim() || null,
    });
    revalidatePath("/settings");
    return { ok: true, message: "Global rates saved." };
  } catch (e) {
    return toState(e);
  }
}
