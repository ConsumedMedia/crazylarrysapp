"use client";

import { useEffect, useMemo, useState } from "react";
import { useFormState, useFormStatus } from "react-dom";
import { DAY_NAMES, MONTH_NAMES, monthGrid, parseYmd } from "@/lib/availability/dates";
import { formatYardDateTime } from "@/lib/time/yard";
import { moveDate, moveDateLabel, movedPickup, newDateProblem, reasonProblem, MOVE_REASON_MAX, type Movability } from "@/lib/bookings/move-shared";
import type { BookingMoveRow, MoveCalendarDay } from "@/lib/bookings/move";
import { moveAvailabilityAction, moveBookingAction, type MoveState } from "../move-actions";
import { MoveOutcome, MoveReviewList } from "../../_components/MoveOutcome";

const init: MoveState = { ok: false };

export interface MoveBookingPanelProps {
  bookingId: string;
  deliveryDate: string;
  pickupDate: string | null;
  /** The yard's today (from the server). */
  today: string;
  movable: Movability;
  hasDriver: boolean;
  driverName: string | null;
  unitNumber: string | null;
  livePayLink: boolean;
  invoiceId: string | null;
  moves: BookingMoveRow[];
}

type Phase = "closed" | "pick" | "review";

function ConfirmButton() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="bg-pink px-3 py-2 text-[12px] font-extrabold text-white hover:bg-pink-700 disabled:opacity-60">
      {pending ? "Moving…" : "Confirm move"}
    </button>
  );
}

export function MoveBookingPanel(p: MoveBookingPanelProps) {
  const [state, formAction] = useFormState(moveBookingAction, init);
  const [phase, setPhase] = useState<Phase>("closed");
  const [picked, setPicked] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [notify, setNotify] = useState(true);
  const [requestKey, setRequestKey] = useState("");
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  const shownResult = state.ok && state.result && state.result.moveId !== dismissed ? state.result : null;

  // A finished move closes the form; its result stays until staff start another.
  useEffect(() => {
    if (state.ok) setPhase("closed");
  }, [state]);

  const dateProblem = picked ? newDateProblem(picked, p.deliveryDate, p.today) : "Pick a new delivery date.";
  const whyNot = reasonProblem(reason);

  function start() {
    if (state.result) setDismissed(state.result.moveId);
    setPicked(null);
    setReason("");
    setNotify(true);
    setTouched(false);
    setPhase("pick");
  }
  function review() {
    setTouched(true);
    if (dateProblem || whyNot) return;
    // One key per review: a double submit, or a retry of the same review,
    // returns the first move instead of moving twice.
    setRequestKey(crypto.randomUUID());
    setPhase("review");
  }

  return (
    <section className="border-2 border-line-strong bg-surface" data-testid="move-panel">
      <div className="border-b-2 border-line-strong px-4 py-2.5 text-[11px] font-extrabold uppercase tracking-[0.16em]">Move booking</div>
      <div className="flex flex-col gap-3 p-4">
        {shownResult && <MoveOutcome result={shownResult} notice={state.notice} driverName={p.driverName} unitNumber={p.unitNumber} today={p.today} />}

        {!p.movable.movable ? (
          <p className="text-[13px] font-semibold text-ink-2" data-testid="move-refused">
            {p.movable.reason}
          </p>
        ) : phase === "closed" ? (
          <div className="flex flex-col gap-1">
            <button type="button" onClick={start} className="self-start border-2 border-ink px-3 py-2 text-[12px] font-extrabold hover:bg-tint">
              Move to another date
            </button>
            <p className="text-[11px] text-ink-3">Pickup moves with it; the rental length stays the same. Price and payment don&apos;t change.</p>
          </div>
        ) : phase === "pick" ? (
          <div className="flex flex-col gap-3">
            <MoveCalendar bookingId={p.bookingId} deliveryDate={p.deliveryDate} pickupDate={p.pickupDate!} today={p.today} picked={picked} onPick={setPicked} />
            <label className="flex flex-col gap-1 text-[12px] font-extrabold">
              Reason (staff only — never shown to the customer)
              <textarea
                name="reason"
                value={reason}
                maxLength={MOVE_REASON_MAX}
                rows={2}
                onChange={(e) => setReason(e.currentTarget.value)}
                className="border-2 border-line bg-bg px-3 py-2 text-[13px] font-medium text-ink"
              />
            </label>
            <label className="flex items-center gap-2 text-[13px] font-bold">
              <input type="checkbox" name="notifyChoice" checked={notify} onChange={(e) => setNotify(e.currentTarget.checked)} className="h-4 w-4" />
              Notify the customer
            </label>
            {touched && (dateProblem || whyNot) && (
              <p className="text-[12px] font-semibold text-orange-tint-ink" data-testid="move-problem">
                {dateProblem ?? whyNot}
              </p>
            )}
            <div className="flex gap-2">
              <button type="button" onClick={review} className="bg-ink px-3 py-2 text-[12px] font-extrabold text-surface hover:bg-ink-2 disabled:opacity-60">
                Review move
              </button>
              <button type="button" onClick={() => setPhase("closed")} className="border-2 border-line px-3 py-2 text-[12px] font-extrabold hover:bg-tint">
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <form action={formAction} className="flex flex-col gap-3">
            <input type="hidden" name="id" value={p.bookingId} />
            <input type="hidden" name="newDeliveryDate" value={picked ?? ""} />
            <input type="hidden" name="expectedDeliveryDate" value={p.deliveryDate} />
            <input type="hidden" name="reason" value={reason} />
            <input type="hidden" name="requestKey" value={requestKey} />
            {notify && <input type="hidden" name="notify" value="on" />}
            <MoveReviewList
              deliveryDate={p.deliveryDate}
              pickupDate={p.pickupDate!}
              newDeliveryDate={picked!}
              today={p.today}
              hasDriver={p.hasDriver}
              driverName={p.driverName}
              unitNumber={p.unitNumber}
              notify={notify}
              livePayLink={p.livePayLink}
              invoiceId={p.invoiceId}
            />
            <p className="text-[12px] text-ink-2">Reason (staff only): {reason.trim()}</p>
            {state.error && (
              <p className="text-[12px] font-semibold text-orange-tint-ink" role="alert">
                {state.error}
              </p>
            )}
            <div className="flex gap-2">
              <ConfirmButton />
              <button type="button" onClick={() => setPhase("pick")} className="border-2 border-line px-3 py-2 text-[12px] font-extrabold hover:bg-tint">
                Back
              </button>
            </div>
          </form>
        )}

        {p.moves.length > 0 && (
          <div className="flex flex-col gap-1 border-t border-line pt-3" data-testid="move-history">
            <div className="text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3">Earlier moves</div>
            <ul className="flex flex-col gap-1.5 text-[12px]">
              {p.moves.map((m) => (
                <li key={m.id}>
                  <span className="cl-nums text-ink-3">{formatYardDateTime(m.movedAt)}</span>
                  {m.movedByName ? ` by ${m.movedByName}` : ""}: delivery {moveDate(m.oldDeliveryDate)} → {moveDate(m.newDeliveryDate)}, pickup {moveDate(m.oldPickupDate)} →{" "}
                  {moveDate(m.newPickupDate)}
                  {m.fromChangeRequest ? " · customer's request" : ""}
                  {m.driverRemoved ? " · driver removed" : ""}
                  {m.unitReleased ? " · unit released" : ""}
                  {m.notifyCustomer ? " · customer notified" : " · customer not notified"}
                  <div className="text-ink-2">Reason: {m.reason}</div>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * One month at a time from booking_move_availability: this booking's size and
 * rental length, with the booking itself left out. Today can be picked when
 * the database says it is open; days before today, days past the 180-day
 * limit and the current delivery date can't. A booking due today or earlier
 * opens on this month (so today is in view); a later one opens on its own
 * delivery month.
 */
export function MoveCalendar({
  bookingId,
  deliveryDate,
  pickupDate,
  today,
  picked,
  onPick,
}: {
  bookingId: string;
  deliveryDate: string;
  pickupDate: string;
  today: string;
  picked: string | null;
  onPick: (d: string) => void;
}) {
  const [anchor, setAnchor] = useState<Date>(() => {
    const start = parseYmd(deliveryDate > today ? deliveryDate : today);
    return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  });
  const grid = useMemo(() => monthGrid(anchor), [anchor]);
  const [days, setDays] = useState<Record<string, MoveCalendarDay>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    moveAvailabilityAction(bookingId, grid.from, grid.to).then((r) => {
      if (cancelled) return;
      if (r.ok) setDays(Object.fromEntries(r.days.map((d) => [d.date, d])));
      else setError(r.error);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [bookingId, grid.from, grid.to]);

  const newPickup = picked ? movedPickup(deliveryDate, pickupDate, picked) : null;
  const step = (n: number) => setAnchor((a) => new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + n, 1)));

  return (
    <div className="border-2 border-line-strong" data-testid="move-calendar">
      <div className="flex items-center justify-between border-b-2 border-line-strong px-3 py-2">
        <div className="text-[15px] font-extrabold">
          {MONTH_NAMES[grid.month]} {grid.year}
        </div>
        <div className="flex gap-1">
          <button type="button" aria-label="Previous month" onClick={() => step(-1)} className="h-[34px] w-[34px] border-2 border-line font-extrabold hover:border-ink">
            ‹
          </button>
          <button type="button" aria-label="Next month" onClick={() => step(1)} className="h-[34px] w-[34px] border-2 border-line font-extrabold hover:border-ink">
            ›
          </button>
        </div>
      </div>
      <div className="grid grid-cols-7 gap-px bg-line p-px">
        {DAY_NAMES.map((d) => (
          <div key={d} className="bg-surface py-1 text-center text-[10px] font-extrabold uppercase text-ink-3">
            {d}
          </div>
        ))}
        {grid.cells.map((cell) => {
          const day = days[cell.date];
          const isNow = cell.date === deliveryDate;
          const isPicked = cell.date === picked;
          const isPickup = cell.date === newPickup;
          const selectable =
            !loading && cell.inMonth && !!day && (day.state === "open" || day.state === "limited") && !day.tooFar && newDateProblem(cell.date, deliveryDate, today) === null;
          const isToday = cell.date === today;
          const dayNote = isPicked
            ? "New"
            : isPickup
              ? "Pickup"
              : isNow
                ? "Now"
                : !day || !cell.inMonth
                  ? ""
                  : day.tooFar
                    ? "Too far"
                    : day.state === "closed"
                      ? "Closed"
                      : day.state === "bookedout"
                        ? "Booked out"
                        : day.state === "limited"
                          ? `${day.available} left`
                          : day.state === "open"
                            ? "Open"
                            : "";
          const note = isToday && cell.inMonth && !isPicked && !isPickup && !isNow ? (dayNote ? `Today · ${dayNote}` : "Today") : dayNote;
          const cls = `flex min-h-[52px] flex-col p-1 text-left ${isPicked || isPickup ? "bg-teal text-white" : isNow ? "bg-pink-tint" : selectable ? "bg-surface" : "bg-bg text-ink-3"}`;
          const body = (
            <>
              <span className="cl-nums text-[13px] font-extrabold">{cell.dayOfMonth}</span>
              {note && <span className="text-[10px] font-bold">{note}</span>}
            </>
          );
          return selectable ? (
            <button key={cell.date} type="button" data-day={cell.date} onClick={() => onPick(cell.date)} className={`${cls} hover:shadow-[inset_0_0_0_2px_var(--cl-ink)]`}>
              {body}
            </button>
          ) : (
            <div key={cell.date} data-day={cell.date} className={cls}>
              {body}
            </div>
          );
        })}
      </div>
      {picked && newPickup && (
        <p className="border-t-2 border-line-strong px-3 py-2 text-[12px] font-bold" data-testid="move-picked">
          New delivery {moveDateLabel(picked, today)}, pickup {moveDate(newPickup)}
        </p>
      )}
      {error && <p className="px-3 py-2 text-[12px] font-semibold text-orange-tint-ink">{error}</p>}
    </div>
  );
}
