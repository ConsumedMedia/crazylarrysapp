"use client";

import { useFormState, useFormStatus } from "react-dom";
import { formatYardDateTime } from "@/lib/time/yard";
import {
  reviewLines,
  type CallRetentionSettings,
  type RetentionChange,
  type RetentionState,
} from "@/lib/call-log/retention-settings-shared";
import { MAX_TRANSCRIPT_RETENTION_DAYS, MIN_TRANSCRIPT_RETENTION_DAYS } from "@/lib/call-log/retention-shared";
import { callRetentionAction } from "../actions";

const init: RetentionState = { stage: "edit" };
const label = "flex flex-col gap-1 text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3";
const input = "w-32 border-2 border-line bg-bg px-2.5 py-2 text-[14px] text-ink";
const primary = "self-start bg-teal px-3.5 py-2 text-left text-[12px] font-extrabold text-white hover:bg-teal-700 disabled:opacity-60";
const secondary = "self-start border-2 border-line-strong px-3.5 py-1.5 text-left text-[12px] font-extrabold text-ink disabled:opacity-60";

function Submit({ children, className }: { children: string; className: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className={className}>
      {pending ? "…" : children}
    </button>
  );
}

function who(name: string | null, outsideApp: boolean): string {
  if (outsideApp) return "outside the app";
  return name ?? "an owner";
}

/** From the change history (updated_at alone is also set when the row is created). */
function lastChange(s: CallRetentionSettings): string {
  if (s.changes === null) {
    return s.updated_by_name && s.updated_at
      ? `Last changed ${formatYardDateTime(s.updated_at)} by ${s.updated_by_name}. The list of changes couldn't be read just now.`
      : "The list of changes couldn't be read just now.";
  }
  const c = s.changes[0];
  if (!c) return "Not changed since it was set up (180 days).";
  return `Last changed ${formatYardDateTime(c.changed_at)} by ${who(c.changed_by_name, c.outside_app)}, from ${c.old_days} to ${c.new_days} days.`;
}

function ChangeLine({ c }: { c: RetentionChange }) {
  return (
    <li>
      <span className="cl-nums">{formatYardDateTime(c.changed_at)}</span> · {who(c.changed_by_name, c.outside_app)}: {c.old_days} →{" "}
      {c.new_days} days{" "}
      <span className="text-ink-3">
        ({c.transcripts_due === 1 ? "1 call" : `${c.transcripts_due} calls`} past the new limit then)
      </span>
    </li>
  );
}

/**
 * Settings → Call transcripts. Owners change how long transcript text is
 * kept, through an in-page review step that shows how many calls' text is
 * past the new number; staff see it read-only. `settings` null = it couldn't
 * be read. `removalOn` is CL_CALL_TRANSCRIPT_PURGE_ENABLED as this server
 * sees it (shown only, never changed here). `nextRun` is the next daily run
 * in Eastern time, worked out on the server.
 */
export function CallRetentionPanel({
  settings,
  canEdit,
  removalOn,
  nextRun,
}: {
  settings: CallRetentionSettings | null;
  canEdit: boolean;
  removalOn: boolean;
  nextRun: string;
}) {
  const [state, action] = useFormState(callRetentionAction, init);

  return (
    <section className="border-2 border-line-strong bg-surface" data-testid="call-retention-panel">
      <div className="flex flex-wrap items-center gap-2 border-b-2 border-line-strong px-4 py-3">
        <span className="text-[15px] font-extrabold">Call transcripts</span>
        <span
          className={`px-2 py-0.5 text-[11px] font-extrabold uppercase ${
            removalOn ? "bg-teal-tint text-teal-tint-ink" : "bg-tint text-ink-2"
          }`}
        >
          {removalOn ? "Removal on" : "Removal off"}
        </span>
      </div>

      <div className="flex flex-col gap-3 p-4">
        {!settings ? (
          <p className="border-l-4 border-orange bg-orange-tint px-3 py-2 text-[12px] font-semibold text-orange-tint-ink">
            How long transcripts are kept couldn&apos;t be read just now. Until it can, the database uses 180 days.
          </p>
        ) : (
          <>
            <p className="text-[13px] font-semibold">
              Transcripts are kept {settings.days} days, counted from the call.
            </p>
            <div className="text-[13px] text-ink-2">
              <p>
                After that, the transcript text and voicemail transcripts are removed. The call itself stays in the
                call log: its time, number, length, customer, summary and next steps. Recordings stay at Quo, but the
                call log no longer plays calls older than this.
              </p>
            </div>
            <p className="text-[13px] text-ink-2">
              {removalOn
                ? `Automatic removal is on. It runs every day at 12:00 UTC; the next run is ${nextRun}.`
                : `Automatic removal is off: nothing is removed until it is switched on. When it is on, it runs every day at 12:00 UTC (next: ${nextRun}). Changing the number here doesn't switch it on.`}
            </p>
            <p className="text-[12px] text-ink-3">{lastChange(settings)}</p>
            {settings.changes !== null && settings.changes.length > 0 && (
              <div className="text-[12px] text-ink-2">
                <span className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3">Recent changes</span>
                <ul className="list-disc pl-5">
                  {settings.changes.map((c, i) => (
                    <ChangeLine key={`${c.changed_at}-${i}`} c={c} />
                  ))}
                </ul>
              </div>
            )}

            {!canEdit ? (
              <p className="text-[12px] text-ink-3">Read-only — only an owner can change it.</p>
            ) : state.stage === "review" ? (
              <div className="flex flex-col gap-3 border-l-4 border-orange bg-orange-tint px-3 py-3" data-testid="call-retention-review">
                {reviewLines({ from: state.expected, to: state.days, due: state.due, removalOn, nextRun }).map((l) => (
                  <p key={l} className="text-[13px] font-semibold text-orange-tint-ink">
                    {l}
                  </p>
                ))}
                <div className="flex flex-wrap gap-2">
                  <form action={action}>
                    <input type="hidden" name="intent" value="confirm" />
                    <input type="hidden" name="days" value={state.days} />
                    <input type="hidden" name="expected" value={state.expected} />
                    <Submit className={primary}>{`Confirm: keep ${state.days} days`}</Submit>
                  </form>
                  <form action={action}>
                    <input type="hidden" name="intent" value="back" />
                    <Submit className={secondary}>Back</Submit>
                  </form>
                </div>
              </div>
            ) : (
              <form action={action} className="flex flex-col gap-3" key={settings.days}>
                <input type="hidden" name="intent" value="review" />
                <input type="hidden" name="expected" value={settings.days} />
                <label className={label}>
                  Keep transcripts for (days)
                  <input
                    type="number"
                    name="days"
                    min={MIN_TRANSCRIPT_RETENTION_DAYS}
                    max={MAX_TRANSCRIPT_RETENTION_DAYS}
                    step={1}
                    required
                    defaultValue={settings.days}
                    className={input}
                  />
                </label>
                <p className="text-[11px] text-ink-3">
                  {MIN_TRANSCRIPT_RETENTION_DAYS} to {MAX_TRANSCRIPT_RETENTION_DAYS} days. Shortening it removes older
                  transcripts at the next run while removal is on. You&apos;ll see how many before anything is saved.
                </p>
                {state.error && <p className="text-[12px] font-semibold text-orange-tint-ink">{state.error}</p>}
                {state.message && <p className="text-[12px] font-semibold text-teal-tint-ink">{state.message}</p>}
                <Submit className={primary}>Review change</Submit>
              </form>
            )}
          </>
        )}
      </div>
    </section>
  );
}
