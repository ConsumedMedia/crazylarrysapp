"use client";

import { useState } from "react";
import { useFormState, useFormStatus } from "react-dom";
import { resolveRequestAction, type RequestActionState } from "../actions";
import { approveAndMoveAction, type MoveState } from "@/app/(admin)/bookings/[id]/move-actions";
import { MoveOutcome, MoveReviewList } from "@/app/(admin)/bookings/_components/MoveOutcome";
import { moveDate, moveDateLabel } from "@/lib/bookings/move-shared";

const init: RequestActionState = { ok: false };
const moveInit: MoveState = { ok: false };

/** What "Approve and move" needs. Without it (or a requested delivery date) only Approve / Decline show. */
export interface RequestMoveContext {
  currentDeliveryDate: string;
  currentPickupDate: string | null;
  requestedDeliveryDate: string | null;
  /** The yard's today. A requested date of today can be approved and moved; an earlier one can't. */
  today: string;
  /** Why the booking can't be moved now (booking page only; the database checks again). */
  blockedReason?: string | null;
  livePayLink?: boolean;
  invoiceId?: string | null;
}

function Pending({ children }: { children: (p: boolean) => React.ReactNode }) {
  const { pending } = useFormStatus();
  return <>{children(pending)}</>;
}

export function ResolveRequestForm({ id, bookingId, move }: { id: string; bookingId: string; move?: RequestMoveContext }) {
  const [state, formAction] = useFormState(resolveRequestAction, init);
  const [moveState, moveAction] = useFormState(approveAndMoveAction, moveInit);
  const [note, setNote] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [notify, setNotify] = useState(true);
  const [requestKey, setRequestKey] = useState("");

  if (state.ok) {
    return <p className="text-[12px] font-semibold text-teal-tint-ink">{state.message}</p>;
  }
  if (moveState.ok && moveState.result) {
    return <MoveOutcome result={moveState.result} notice={moveState.notice} today={move?.today} />;
  }

  const canOfferMove = !!move && !!move.requestedDeliveryDate && !!move.currentPickupDate;
  const passed = canOfferMove && move!.requestedDeliveryDate! < move!.today;
  const blocked = canOfferMove
    ? move!.blockedReason ?? (passed ? `the customer asked for ${moveDate(move!.requestedDeliveryDate!)}, which has already passed.` : null)
    : null;

  if (reviewing && canOfferMove && !blocked) {
    return (
      <form action={moveAction} className="flex flex-col gap-2" data-testid="approve-move-review">
        <input type="hidden" name="requestId" value={id} />
        <input type="hidden" name="bookingId" value={bookingId} />
        <input type="hidden" name="newDeliveryDate" value={move!.requestedDeliveryDate!} />
        <input type="hidden" name="expectedDeliveryDate" value={move!.currentDeliveryDate} />
        <input type="hidden" name="staffResponse" value={note} />
        <input type="hidden" name="requestKey" value={requestKey} />
        <p className="text-[12px] font-extrabold">Approve and move — check before you confirm:</p>
        <MoveReviewList
          deliveryDate={move!.currentDeliveryDate}
          pickupDate={move!.currentPickupDate!}
          newDeliveryDate={move!.requestedDeliveryDate!}
          today={move!.today}
          // Any driver on the delivery job is removed by the move; the
          // booking page names them, the requests list can't.
          hasDriver={false}
          driverName={null}
          unitNumber={null}
          notify={notify}
          livePayLink={!!move!.livePayLink}
          invoiceId={move!.invoiceId ?? null}
        />
        <p className="text-[12px] text-ink-2">Any driver on the delivery job is removed and any reserved unit is released.</p>
        <label className="flex items-center gap-2 text-[13px] font-bold">
          <input type="checkbox" name="notify" checked={notify} onChange={(e) => setNotify(e.currentTarget.checked)} className="h-4 w-4" />
          Notify the customer
        </label>
        {note.trim() && <p className="text-[12px] text-ink-2">Your note to the customer: {note.trim()}</p>}
        {moveState.error && (
          <p className="text-[12px] font-semibold text-orange-tint-ink" role="alert">
            {moveState.error}
          </p>
        )}
        <div className="flex gap-2">
          <Pending>
            {(p) => (
              <button type="submit" disabled={p} className="bg-teal px-3 py-2 text-[12px] font-extrabold text-white hover:bg-teal-700 disabled:opacity-60">
                {p ? "Moving…" : "Confirm approve and move"}
              </button>
            )}
          </Pending>
          <button type="button" onClick={() => setReviewing(false)} className="border-2 border-line px-3 py-2 text-[12px] font-extrabold hover:bg-tint">
            Back
          </button>
        </div>
      </form>
    );
  }

  return (
    <form action={formAction} className="flex flex-col gap-2">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="bookingId" value={bookingId} />
      <textarea
        name="staffResponse"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Optional note back to the customer"
        rows={2}
        className="border-2 border-line bg-bg px-3 py-2 text-[13px] font-medium text-ink"
      />
      <div className="flex flex-wrap gap-2">
        <Pending>
          {(p) => (
            <>
              {canOfferMove && !blocked && (
                <button
                  type="button"
                  disabled={p}
                  onClick={() => {
                    setRequestKey(crypto.randomUUID());
                    setReviewing(true);
                  }}
                  className="bg-teal px-3 py-2 text-[12px] font-extrabold text-white hover:bg-teal-700 disabled:opacity-60"
                >
                  Approve and move to {moveDateLabel(move!.requestedDeliveryDate!, move!.today)}
                </button>
              )}
              <button
                name="decision"
                value="approved"
                disabled={p}
                className={
                  canOfferMove
                    ? "border-2 border-teal px-3 py-2 text-[12px] font-extrabold text-teal-tint-ink hover:bg-teal-tint disabled:opacity-60"
                    : "bg-teal px-3 py-2 text-[12px] font-extrabold text-white hover:bg-teal-700 disabled:opacity-60"
                }
              >
                {canOfferMove ? "Approve only" : "Approve"}
              </button>
              <button
                name="decision"
                value="declined"
                disabled={p}
                className="border-2 border-ink px-3 py-2 text-[12px] font-extrabold hover:bg-tint disabled:opacity-60"
              >
                Decline
              </button>
            </>
          )}
        </Pending>
      </div>
      {state.error && <p className="text-[12px] font-semibold text-orange-tint-ink">{state.error}</p>}
      {blocked && (
        <p className="text-[12px] font-semibold text-orange-tint-ink" data-testid="approve-move-blocked">
          Can&apos;t move this booking now: {blocked}
        </p>
      )}
      <p className="text-[11px] text-ink-3" data-testid="request-help">
        {canOfferMove
          ? "Approve and move changes the delivery to the date the customer asked for; pickup moves with it and the rental length stays the same. Approve only records your answer and leaves the booking's dates as they are."
          : "Approving records your answer only: it doesn't change the booking's dates."}
      </p>
    </form>
  );
}
