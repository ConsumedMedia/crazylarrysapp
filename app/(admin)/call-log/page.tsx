import Link from "next/link";
import { requireStaff } from "@/lib/auth/requireStaff";
import { getCallRetentionDays, listCallTranscripts, type CallTranscriptRow } from "@/lib/call-log/queries";
import { readCallLogStage2Flags } from "@/lib/call-log/config";
import { callLabel, isMissedCall, retentionLine, summaryLines, transcriptRemovedText } from "@/lib/call-log/display";
import { prettyPhone } from "@/lib/notifications/phone";
import { formatYardDateTime } from "@/lib/time/yard";
import { BRAND_BADGE_CLASS } from "@/lib/design/tokens";
import { ListenToCall } from "./_components/ListenToCall";
import { QuoSyncStatusLine, QuoSyncStatusView } from "./_sync/QuoSyncStatusLine";
import { quoSyncLine } from "@/lib/call-log/sync-status";

export const dynamic = "force-dynamic";
export const metadata = { title: "Call log · Crazy Larry's" };

function fmtDuration(sec: number | null) {
  if (sec === null) return "—";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

// Quo's start is stored as sent (may be fractional); shown to the whole second.
function fmtOffset(start: number | null) {
  if (start === null || start === undefined) return "";
  const sec = Math.floor(start);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

function Caller({ c }: { c: CallTranscriptRow }) {
  const number = c.caller_number ? prettyPhone(c.caller_number) : null;
  if (c.customer_id) {
    return (
      <span className="flex-1 truncate">
        <Link href={`/customers/${c.customer_id}`} className="font-extrabold underline-offset-2 hover:underline">
          {c.customer_name ?? "Customer"}
        </Link>
        {number && <span className="cl-nums text-ink-2"> · {number}</span>}
      </span>
    );
  }
  return (
    <span className="flex-1 truncate">
      <span className="cl-nums font-extrabold">{number ?? "Unknown caller"}</span>
      {c.matched_customers.length > 0 && (
        <span className="text-ink-2">
          {" "}
          · {c.matched_customers.length} customers share this number:{" "}
          {c.matched_customers.map((m, i) => (
            <span key={m.id}>
              {i > 0 && ", "}
              <Link href={`/customers/${m.id}`} className="underline-offset-2 hover:underline">
                {m.full_name}
              </Link>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/**
 * The "last checked" line is a convenience: anything it throws costs only the
 * line (shown as "status unavailable"), never the call list.
 */
async function syncStatusLine() {
  try {
    return await QuoSyncStatusLine();
  } catch {
    return <QuoSyncStatusView line={quoSyncLine(null, Date.now(), false)} />;
  }
}

/** The retention line is a convenience too: a failed read costs only the number. */
async function retentionDaysOrNull(): Promise<number | null> {
  try {
    return await getCallRetentionDays();
  } catch {
    return null;
  }
}

export default async function CallLogPage() {
  await requireStaff();
  const [calls, syncLine, retentionDays] = await Promise.all([listCallTranscripts(), syncStatusLine(), retentionDaysOrNull()]);
  const missed = calls.filter((c) => isMissedCall(c.direction, c.call_status)).length;

  return (
    <div className="flex flex-col gap-4 p-4 md:p-7">
      <div>
        <h1 className="text-[21px] font-extrabold leading-tight tracking-[-0.02em] md:text-[30px]">
          Call log
        </h1>
        <p className="text-[12px] text-ink-2">
          Calls on the yard&apos;s Quo line. {calls.length} on file
          {missed > 0 && <>, {missed} missed</>}.
        </p>
        <div className="mt-1.5">{syncLine}</div>
        <p className="mt-1 text-[12px] text-ink-3" data-testid="retention-line">
          {retentionLine(retentionDays, readCallLogStage2Flags().purge)}
        </p>
      </div>

      <section className="border-2 border-line-strong bg-surface">
        {calls.length === 0 ? (
          <div className="flex flex-col items-center gap-2 p-10 text-center">
            <p className="text-[14px] font-bold text-ink">No calls logged yet.</p>
            <p className="max-w-md text-[12px] text-ink-2">
              Calls appear here automatically once Quo&apos;s webhook is switched on for
              this line. Summaries and transcripts follow a few seconds after each
              recorded call.
            </p>
          </div>
        ) : (
          <ul className="flex flex-col">
            {calls.map((c) => {
              const isMissed = isMissedCall(c.direction, c.call_status);
              const lines = summaryLines(c.summary);
              const hasTranscript = c.transcript_dialogue.length > 0 || !!c.transcript;
              const transcriptRemoved = !hasTranscript && !c.voicemail_transcript && c.transcript_purged_at !== null;
              return (
                <li
                  key={c.id}
                  className={`border-b border-line px-4 py-3 text-[13px] last:border-b-0 ${
                    isMissed ? "border-l-4 border-l-orange bg-orange-tint" : ""
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="cl-nums w-32 flex-none font-extrabold">
                      {formatYardDateTime(c.call_started_at ?? c.received_at)}
                    </span>
                    <span
                      className={`px-2 py-0.5 text-[10px] font-extrabold uppercase ${
                        BRAND_BADGE_CLASS[isMissed ? "orange" : c.direction === "outgoing" ? "purple" : "teal"]
                      }`}
                    >
                      {callLabel(c.direction, c.call_status, c.has_voicemail)}
                    </span>
                    <Caller c={c} />
                    <span className="cl-nums text-ink-2">{fmtDuration(c.duration_seconds)}</span>
                    {!isMissed && !c.past_retention && (c.duration_seconds ?? 0) > 0 && (
                      <ListenToCall
                        callId={c.id}
                        title={`${c.customer_name ?? (c.caller_number ? prettyPhone(c.caller_number) : "Unknown caller")} · ${formatYardDateTime(
                          c.call_started_at ?? c.received_at,
                        )}`}
                      />
                    )}
                  </div>

                  {lines.length > 0 && (
                    <ul className="mt-1.5 list-disc pl-5 text-ink-2">
                      {lines.map((l, i) => (
                        <li key={i}>{l}</li>
                      ))}
                    </ul>
                  )}

                  {c.next_steps.length > 0 && (
                    <div className="mt-1.5">
                      <span className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3">
                        Next steps
                      </span>
                      <ul className="list-disc pl-5 text-ink-2">
                        {c.next_steps.map((s, i) => (
                          <li key={i}>{s}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {c.voicemail_transcript && (
                    <p className="mt-1.5 text-ink-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3">
                        Voicemail{" "}
                      </span>
                      {c.voicemail_transcript}
                    </p>
                  )}

                  {transcriptRemoved && (
                    <p className="mt-2 text-[12px] italic text-ink-3">{transcriptRemovedText(c.transcript_purged_at as string)}</p>
                  )}

                  {hasTranscript && (
                    <details className="mt-2">
                      <summary className="cursor-pointer text-[12px] font-extrabold text-ink-2 hover:text-ink">
                        Transcript
                      </summary>
                      {c.transcript_dialogue.length > 0 ? (
                        <ol className="mt-2 flex flex-col gap-1 border-l-2 border-line pl-3">
                          {c.transcript_dialogue.map((d, i) =>
                            d.speaker === "divider" ? (
                              <li key={i} className="py-1 text-[11px] italic text-ink-3" data-divider="">
                                — {d.content} —
                              </li>
                            ) : (
                              <li key={i} className="flex gap-2">
                                <span className="cl-nums w-10 flex-none text-ink-3">{fmtOffset(d.start)}</span>
                                <span
                                  className={`w-14 flex-none text-[11px] font-extrabold uppercase ${
                                    d.speaker === "staff" ? "text-teal-tint-ink" : d.speaker === "unknown" ? "text-ink-3" : "text-ink-2"
                                  }`}
                                >
                                  {d.speaker === "staff" ? "Staff" : d.speaker === "unknown" ? "Unknown" : "Caller"}
                                </span>
                                <span className="min-w-0 break-words">{d.content}</span>
                              </li>
                            ),
                          )}
                        </ol>
                      ) : (
                        <p className="mt-2 whitespace-pre-wrap text-ink-2">{c.transcript}</p>
                      )}
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
