import Link from "next/link";
import { myTodaySummary } from "@/lib/driver/queries";
import { hasStaffRole } from "@/lib/auth/modes";
import { RouteFade } from "@/lib/design/RouteFade";
import { BottomTabNav } from "./driver/_components/BottomTabNav";

export const dynamic = "force-dynamic";

function fmtDate(d: string) {
  return new Date(d + "T00:00:00Z").toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

export default async function DriverLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const summary = await myTodaySummary();
  // Staff/owner accounts with a drivers row get a way back to the admin side.
  const adminMode = await hasStaffRole(summary.userId);

  // Phone: one narrow column. From 768px (iPad portrait) the column widens,
  // capped at tablet width: 1024px, then 1152px from iPad landscape up.
  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col bg-bg text-ink md:max-w-5xl lg:max-w-6xl">
      <header className="sticky top-0 z-10 flex items-center gap-3 border-b-[3px] border-pink bg-rail-bg px-4 py-3 lg:px-6">
        <div className="grid h-9 w-9 flex-none place-items-center bg-pink text-[13px] font-black text-white">
          CL
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-black leading-tight text-white">
            {summary.driverName}
          </div>
          <div className="truncate text-[11px] font-bold text-rail-ink-2">
            {summary.truckNickname ? `${summary.truckNickname} · ` : ""}
            {fmtDate(summary.date)}
          </div>
        </div>
        {adminMode && (
          <Link
            href="/dashboard"
            className="flex-none border-2 border-white/30 px-2.5 py-1.5 text-[11px] font-extrabold uppercase tracking-wide text-white hover:bg-white/10"
          >
            Admin view
          </Link>
        )}
        <div className="flex-none text-right">
          <div className="cl-nums text-[20px] font-black leading-none text-white">
            {summary.jobsToGo}
          </div>
          <div className="text-[9px] font-extrabold uppercase tracking-[0.14em] text-rail-ink-2">
            left today
          </div>
        </div>
      </header>
      {!summary.active && (
        <p className="border-b-2 border-orange bg-orange-tint px-4 py-2 text-[12px] font-semibold text-orange-tint-ink">
          Your driver account is inactive. Talk to the office.
        </p>
      )}
      <main className="flex-1 p-4 lg:p-6">
        <RouteFade>{children}</RouteFade>
      </main>
      <BottomTabNav />
    </div>
  );
}
