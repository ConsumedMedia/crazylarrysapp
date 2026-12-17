"use client";

import type { BookingMovedNotice } from "@/lib/notifications/notify";
import { moveResultLines, moveReview, SAME_DAY_MOVE_MESSAGE, type MoveResult, type MoveReviewInput } from "@/lib/bookings/move-shared";
import { outcomeLine } from "./PayLinkResult";

/** What happened to the customer message after a move. */
export function noticeLines(result: MoveResult, notice: BookingMovedNotice | null | undefined): string[] {
  if (result.replayed) return [];
  if (!result.notifyCustomer) return ["Customer not notified: Notify the customer was off."];
  if (!notice) return [];
  if (notice.sent) {
    if (notice.outcomes.length === 0) return ["Customer message: nothing was sent."];
    return notice.outcomes.map((o) => `Customer message · ${outcomeLine(o)}`);
  }
  if (notice.reason === "booking_changed") return ["Customer message not sent: the booking's dates changed again before it went out. Tell the customer yourself."];
  if (notice.reason === "not_found") return ["Customer message not sent: the booking could not be found."];
  return ["Customer message not sent: something went wrong. Tell the customer yourself."];
}

/** The result shown after a move (booking page and change requests). */
export function MoveOutcome({
  result,
  notice,
  driverName,
  unitNumber,
  today,
}: {
  result: MoveResult;
  notice: BookingMovedNotice | null | undefined;
  driverName?: string | null;
  unitNumber?: string | null;
  /** The yard's today: a move onto it adds the assign-a-driver line. */
  today?: string | null;
}) {
  const lines = [...moveResultLines(result, { driverName, unitNumber }, today), ...noticeLines(result, notice)];
  return (
    <div className="flex flex-col gap-1 border-2 border-line-strong bg-surface p-3" data-testid="move-result" role="status">
      <ul className="flex flex-col gap-0.5 text-[12px]">
        {lines.map((l, i) => (
          <li key={i} className={i === 0 ? "font-extrabold text-teal-tint-ink" : undefined}>
            {l}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The review step's body: what changes, then the warnings. */
export function MoveReviewList(props: MoveReviewInput) {
  const { changes, warnings } = moveReview(props);
  return (
    <div className="flex flex-col gap-2" data-testid="move-review">
      <ul className="flex flex-col gap-0.5 text-[13px]">
        {changes.map((c, i) => (
          <li key={i} className={i < 2 ? "font-extrabold" : undefined}>
            {c}
          </li>
        ))}
      </ul>
      {warnings.map((w, i) =>
        w === SAME_DAY_MOVE_MESSAGE ? (
          <p key={i} className="border-l-4 border-orange bg-orange-tint px-3 py-2 text-[13px] font-extrabold text-orange-tint-ink" data-testid="move-same-day">
            {w}
          </p>
        ) : (
          <p key={i} className="border-l-4 border-orange bg-orange-tint px-3 py-2 text-[12px] font-semibold text-orange-tint-ink" data-testid="move-warning">
            {w}
          </p>
        ),
      )}
    </div>
  );
}
