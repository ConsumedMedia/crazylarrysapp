import { readCallLogStage2Flags } from "@/lib/call-log/config";
import { quoSyncLine, type QuoSyncLine } from "@/lib/call-log/sync-status";
import { readQuoSyncStatus } from "@/lib/call-log/sync-status-server";

/** The line itself; the warning, when there is one, sits under it in the missed-call orange. */
export function QuoSyncStatusView({ line }: { line: QuoSyncLine }) {
  return (
    <div className="flex flex-col gap-1" data-testid="quo-sync-status">
      <p className="text-[12px] text-ink-2">{line.text}</p>
      {line.warning && (
        <p
          role="status"
          className="border-l-4 border-orange bg-orange-tint px-2.5 py-1.5 text-[12px] font-semibold text-orange-tint-ink"
          data-testid="quo-sync-warning"
        >
          {line.warning}
        </p>
      )}
    </div>
  );
}

/** Server component for /call-log (staff only: the read calls requireStaff). */
export async function QuoSyncStatusLine({ nowMs = Date.now() }: { nowMs?: number } = {}) {
  const status = await readQuoSyncStatus();
  return <QuoSyncStatusView line={quoSyncLine(status, nowMs, readCallLogStage2Flags().backfill)} />;
}
