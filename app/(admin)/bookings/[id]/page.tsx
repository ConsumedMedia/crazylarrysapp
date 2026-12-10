import Link from "next/link";
import { notFound } from "next/navigation";
import { requireStaff } from "@/lib/auth/requireStaff";
import { getBookingDetail } from "@/lib/bookings/queries";
import { listChangeRequestsForBooking } from "@/lib/bookings/change-requests";
import { getPricingConfig } from "@/lib/bookings/pricing";
import { BOOKING_STATUS_META, DOCUSIGN_META } from "@/lib/bookings/state-machine";
import { BRAND_BADGE_CLASS } from "@/lib/design/tokens";
import { formatYardDate, formatYardDateTime, yardToday } from "@/lib/time/yard";
import { isUnpaidDue } from "@/lib/bookings/unpaid-due";
import { BookingControls } from "./_components/BookingControls";
import { PayLinkPanel } from "./_components/PayLinkPanel";
import { getPayLinkSettings } from "@/lib/pay-links/settings";
import { getPayLinkState } from "@/lib/pay-links/booking-state";
import { signedAgreementInfo } from "@/lib/docusign/agreement";
import { ResolveRequestForm } from "../../requests/_components/ResolveRequestForm";
import { MoveBookingPanel } from "./_components/MoveBookingPanel";
import { getDriverName, listBookingMoves } from "@/lib/bookings/move";
import { movability } from "@/lib/bookings/move-shared";

export const dynamic = "force-dynamic";

function fmt(d: string | null) {
  if (!d) return "—";
  return new Date(d + "T00:00:00Z").toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

export default async function BookingDetailPage({
  params,
}: {
  params: { id: string };
}) {
  await requireStaff();
  const detail = await getBookingDetail(params.id);
  if (!detail) notFound();
  const {
    booking,
    dumpsterUnitNumber,
    drivewayFeeStaffName,
    createdByName,
    paymentRecordedByName,
    customer,
    invoice,
    jobs,
    history,
  } = detail;
  const changeRequests = await listChangeRequestsForBooking(booking.id);
  // Server-side, after requireStaff(): agreement_sessions is service-role only.
  const agreementDoc =
    booking.docusign_status === "signed" ? await signedAgreementInfo(booking.id) : null;
  const pricing = await getPricingConfig();
  const [{ enabled: payLinksOn }, payLink] = await Promise.all([
    getPayLinkSettings(),
    getPayLinkState(booking.id),
  ]);
  // Shown while a link is live (on or off — it stays payable), or while pay
  // links are on. Off with no live link: the page is exactly as before.
  const showPayLink = !!payLink.active || payLinksOn;

  // Moving the booking (new delivery date, pickup moves with it).
  const today = yardToday();
  const deliveryJob =
    jobs.find((j) => j.type === "delivery" && (j.status === "unassigned" || j.status === "assigned")) ?? null;
  const [moves, deliveryDriverName] = await Promise.all([
    listBookingMoves(booking.id),
    deliveryJob?.driver_id ? getDriverName(deliveryJob.driver_id) : Promise.resolve(null),
  ]);
  const canMove = movability(
    { status: booking.status, deliveryDate: booking.delivery_date, pickupDate: booking.pickup_date, jobs },
    today,
  );
  const showMove = booking.status === "confirmed" || moves.length > 0;
  const moveContext = {
    livePayLink: !!payLink.active,
    invoiceId: invoice?.quickbooks_invoice_id ?? null,
    blockedReason: canMove.movable ? null : canMove.reason,
  };

  const qboSyncNote = invoice?.quickbooks_invoice_id
    ? ` · QBO inv ${invoice.quickbooks_invoice_id}`
    : "";
  const qboErrorNote =
    invoice?.sync_status === "error"
      ? ` · QuickBooks sync failed${invoice.failure_reason ? `: ${invoice.failure_reason}` : ""} (daily sync retries)`
      : invoice && invoice.status === "paid" && invoice.sync_status === "pending"
        ? " · QuickBooks sync pending"
        : "";

  const paymentValue =
    booking.payment_status === "paid"
      ? invoice?.payment_method === "cash" || invoice?.payment_method === "check"
        ? `Paid by ${invoice.payment_method}${invoice.payment_reference ? ` #${invoice.payment_reference}` : ""} · recorded by ${paymentRecordedByName ?? "staff"}${invoice.paid_at ? ` ${formatYardDateTime(invoice.paid_at)}` : ""}${invoice.payment_note ? ` — "${invoice.payment_note}"` : ""}${qboSyncNote}${qboErrorNote}`
        : invoice?.payment_method === "qbo_invoice"
          ? `Paid online via QuickBooks invoice${qboSyncNote}${invoice.qb_payment_id ? ` · QBO payment ${invoice.qb_payment_id}` : ""} · detected ${invoice.paid_at ? formatYardDateTime(invoice.paid_at) : ""}`
          : `Paid${invoice?.qb_charge_id ? ` · charge ${invoice.qb_charge_id}` : ""}${qboSyncNote}${qboErrorNote}`
      : booking.payment_status === "refunded"
        ? `Refunded${invoice?.refund_kind ? ` (${invoice.refund_kind})` : ""}${
            invoice?.qb_refund_id ? ` · ${invoice.qb_refund_id}` : ""
          }`
        : booking.payment_status === "failed"
          ? "Payment failed"
          : invoice?.status === "pending" && invoice.quickbooks_invoice_id
            ? `Unpaid · QuickBooks invoice ${invoice.quickbooks_invoice_id} sent to ${invoice.invoice_sent_to ?? "customer"}${invoice.invoice_sent_at ? ` ${formatYardDateTime(invoice.invoice_sent_at)}` : ""}${invoice.qb_balance != null && Number(invoice.qb_balance) < Number(invoice.amount) ? ` · partially paid, $${Number(invoice.qb_balance).toFixed(2)} still due` : ""}${invoice.qb_checked_at ? ` · last checked ${formatYardDateTime(invoice.qb_checked_at)}` : ""}`
            : "Unpaid";

  return (
    <div className="flex flex-col gap-4 p-4 md:p-7">
      <Link
        href="/bookings"
        className="text-[12px] font-extrabold text-ink-2 hover:text-ink"
      >
        ← All bookings
      </Link>

      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-[21px] font-extrabold tracking-[-0.02em] md:text-[26px]">
          {customer.full_name}
          {customer.company_name && (
            <span className="text-ink-2"> · {customer.company_name}</span>
          )}
        </h1>
        <span
          className={`px-2 py-0.5 text-[11px] font-extrabold uppercase ${BRAND_BADGE_CLASS[BOOKING_STATUS_META[booking.status].brand]}`}
        >
          {BOOKING_STATUS_META[booking.status].label}
        </span>
      </div>

      {isUnpaidDue(booking, today) && (
        <p
          className="border-l-4 border-orange bg-orange-tint px-3 py-2 text-[13px] font-extrabold text-orange-tint-ink"
          data-testid="unpaid-due-banner"
        >
          Not paid, and delivery is due ({fmt(booking.delivery_date)}). The driver is told to call the office
          before delivering — collect payment or call the customer.
        </p>
      )}

      <div className="grid gap-4 lg:grid-cols-[1.6fr_1fr]">
        <div className="flex flex-col gap-4">
          {showPayLink && (
            <PayLinkPanel
              bookingId={booking.id}
              state={payLink}
              enabled={payLinksOn}
              canIssue={
                booking.payment_status === "unpaid" &&
                booking.status !== "cancelled" &&
                booking.status !== "returned"
              }
            />
          )}
          <section className="border-2 border-line-strong bg-surface">
            <div className="border-b-2 border-line-strong px-4 py-2.5 text-[11px] font-extrabold uppercase tracking-[0.16em]">
              Booking
            </div>
            <dl className="grid gap-4 p-4 sm:grid-cols-2">
              <Item label="Size" value={booking.size_requested.replace("yd", " yard")} />
              <Item
                label="Unit assigned"
                value={dumpsterUnitNumber ?? "Not yet (assigned at dispatch)"}
              />
              <Item label="Delivery" value={fmt(booking.delivery_date)} />
              <Item label="Pickup" value={fmt(booking.pickup_date)} />
              <Item label="Address" value={booking.delivery_address} />
              <Item label="Debris" value={booking.debris_type ?? "—"} />
              <Item label="Placement notes" value={booking.placement_notes ?? "—"} />
              <div>
                <div className="mb-1 text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3">
                  Agreement
                </div>
                <div className="text-[14px] font-bold">
                  {DOCUSIGN_META[booking.docusign_status]}
                </div>
                {booking.docusign_status === "signed" &&
                  (agreementDoc?.documentPath ? (
                    <a
                      href={`/bookings/${booking.id}/agreement`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-1 inline-block text-[12px] font-extrabold text-teal underline hover:text-teal-700"
                    >
                      View signed agreement (PDF)
                    </a>
                  ) : agreementDoc ? (
                    <div className="mt-1 text-[11px] text-ink-3">
                      Signed copy pending — retried daily
                      {agreementDoc.error ? ` (last error: ${agreementDoc.error})` : ""}
                    </div>
                  ) : (
                    <div className="mt-1 text-[11px] text-ink-3">
                      Marked signed manually — no DocuSign copy on file
                    </div>
                  ))}
              </div>
              <Item
                label="Total"
                value={`$${booking.total.toFixed(2)}  (sub $${booking.subtotal.toFixed(2)} + tax $${booking.tax.toFixed(2)})`}
              />
              <Item label="Payment" value={paymentValue} />
              <Item
                label="Booked"
                value={
                  booking.source === "staff"
                    ? `By staff${createdByName ? ` (${createdByName})` : ""} · ${formatYardDateTime(booking.created_at)}`
                    : `Online checkout · ${formatYardDateTime(booking.created_at)}`
                }
              />
              <Item
                label="Driveway protection fee"
                value={
                  booking.driveway_fee_applied
                    ? `$${Number(booking.driveway_fee_amount).toFixed(2)} — applied by ${drivewayFeeStaffName ?? "staff"}, not charged via card (billed separately${booking.driveway_fee_qb_invoice_id ? ` · QBO inv ${booking.driveway_fee_qb_invoice_id}` : ""})${booking.driveway_fee_note ? ` — "${booking.driveway_fee_note}"` : ""}`
                    : "Not applied"
                }
              />
            </dl>
          </section>

          {showMove && (
            <MoveBookingPanel
              bookingId={booking.id}
              deliveryDate={booking.delivery_date}
              pickupDate={booking.pickup_date}
              today={today}
              movable={canMove}
              hasDriver={!!deliveryJob && (deliveryJob.driver_id !== null || deliveryJob.status === "assigned")}
              driverName={deliveryDriverName}
              unitNumber={booking.dumpster_id ? dumpsterUnitNumber : null}
              livePayLink={moveContext.livePayLink}
              invoiceId={moveContext.invoiceId}
              moves={moves}
            />
          )}

          <section className="border-2 border-line-strong bg-surface">
            <div className="border-b-2 border-line-strong px-4 py-2.5 text-[11px] font-extrabold uppercase tracking-[0.16em]">
              Contact
            </div>
            <dl className="grid gap-4 p-4 sm:grid-cols-3">
              <Item label="Name" value={customer.full_name} />
              <Item label="Phone" value={customer.phone ?? "—"} />
              <Item label="Email" value={customer.email ?? "—"} />
              <Item
                label="Account"
                value={
                  customer.profile_id
                    ? "Registered"
                    : booking.source === "staff"
                      ? "No account (booked by staff)"
                      : "Guest checkout"
                }
              />
            </dl>
          </section>

          {changeRequests.length > 0 && (
            <section className="border-2 border-line-strong bg-surface">
              <div className="border-b-2 border-line-strong px-4 py-2.5 text-[11px] font-extrabold uppercase tracking-[0.16em]">
                Change requests
              </div>
              <ul className="flex flex-col">
                {changeRequests.map((r) => (
                  <li key={r.id} className="border-b border-line px-4 py-3 last:border-b-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="border-2 border-line px-1.5 py-0.5 text-[10px] font-extrabold uppercase">
                        {r.status}
                      </span>
                      <span className="text-[11px] text-ink-3">
                        {formatYardDate(r.created_at)}
                      </span>
                    </div>
                    <div className="mt-1 text-[13px]">
                      {r.requested_delivery_date && (
                        <div>New delivery: {fmt(r.requested_delivery_date)}</div>
                      )}
                      {r.requested_pickup_date && (
                        <div>New pickup: {fmt(r.requested_pickup_date)}</div>
                      )}
                      <div className="text-ink-2">&ldquo;{r.reason}&rdquo;</div>
                      {r.staff_response && (
                        <div className="mt-1 border-l-2 border-line pl-2 text-ink-2">
                          Staff: {r.staff_response}
                        </div>
                      )}
                    </div>
                    {r.status === "pending" && (
                      <div className="mt-2 max-w-sm">
                        <ResolveRequestForm
                          id={r.id}
                          bookingId={booking.id}
                          move={{
                            currentDeliveryDate: booking.delivery_date,
                            currentPickupDate: booking.pickup_date,
                            requestedDeliveryDate: r.requested_delivery_date,
                            ...moveContext,
                          }}
                        />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="border-2 border-line-strong bg-surface">
            <div className="border-b-2 border-line-strong px-4 py-2.5 text-[11px] font-extrabold uppercase tracking-[0.16em]">
              Jobs
            </div>
            <ul className="flex flex-col">
              {jobs.length === 0 && (
                <li className="px-4 py-3 text-[13px] text-ink-2">No jobs.</li>
              )}
              {jobs.map((j) => (
                <li
                  key={j.id}
                  className="flex items-center gap-3 border-b border-line px-4 py-3 text-[13px] last:border-b-0"
                >
                  <span className="w-16 font-extrabold capitalize">{j.type}</span>
                  <span className="cl-nums text-ink-2">{fmt(j.scheduled_date)}</span>
                  <span className="ml-auto border-2 border-line px-1.5 py-0.5 text-[10px] font-extrabold uppercase">
                    {j.status}
                  </span>
                </li>
              ))}
            </ul>
          </section>

          <section className="border-2 border-line-strong bg-surface">
            <div className="border-b-2 border-line-strong px-4 py-2.5 text-[11px] font-extrabold uppercase tracking-[0.16em]">
              History
            </div>
            <ul className="flex flex-col p-4 text-[12px]">
              {history.map((h) => (
                <li key={h.id} className="flex gap-3">
                  <span className="cl-nums w-28 flex-none text-ink-3">
                    {formatYardDateTime(h.changed_at)}
                  </span>
                  <span>
                    {h.old_status ? `${h.old_status} → ` : "created · "}
                    <strong>{h.new_status}</strong>
                  </span>
                </li>
              ))}
            </ul>
          </section>
        </div>

        <div className="self-start border-2 border-line-strong bg-surface p-4">
          <div className="mb-3 text-[11px] font-extrabold uppercase tracking-[0.14em] text-pink">
            Controls
          </div>
          <BookingControls
            id={booking.id}
            status={booking.status}
            docusignStatus={booking.docusign_status}
            paymentStatus={booking.payment_status}
            refundKind={invoice?.refund_kind ?? null}
            hasCharge={!!invoice?.qb_charge_id}
            drivewayFeeApplied={booking.driveway_fee_applied}
            drivewayFeeRate={pricing.settings.driveway_fee_rate}
            customerEmail={customer.email}
            invoiceIssuedId={
              invoice?.status === "pending" ? invoice.quickbooks_invoice_id : null
            }
            invoiceLink={invoice?.status === "pending" ? invoice.qb_invoice_link : null}
            invoiceSentTo={invoice?.invoice_sent_to ?? null}
            activePayLink={!!payLink.active}
          />
        </div>
      </div>
    </div>
  );
}

function Item({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="mb-1 text-[10px] font-extrabold uppercase tracking-[0.14em] text-ink-3">
        {label}
      </div>
      <div className="text-[14px] font-bold">{value}</div>
    </div>
  );
}
