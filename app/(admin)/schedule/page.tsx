import { requireStaff } from "@/lib/auth/requireStaff";
import { listBlocks } from "@/lib/availability/blocks";
import { addDays } from "@/lib/availability/dates";
import { listScheduleDrivers, listScheduleJobs, listSiteRentalCandidates } from "@/lib/schedule/queries";
import { onSiteOn, parseAnchor, parseView, rangeFor } from "@/lib/schedule/range";
import { yardToday } from "@/lib/time/yard";
import { BlocksPanel } from "./_components/BlocksPanel";
import { BlockList, DayView, MonthView, ScheduleNav, WeekView } from "./_components/ScheduleViews";

export const dynamic = "force-dynamic";
export const metadata = { title: "Schedule · Crazy Larry's" };

type SP = { view?: string; date?: string };

export default async function SchedulePage({
  searchParams,
}: {
  searchParams: SP;
}) {
  await requireStaff();

  // "Today" is the yard's (America/New_York), never UTC's.
  const today = yardToday();
  const view = parseView(searchParams.view);
  const anchor = parseAnchor(searchParams.date, today);
  const range = rangeFor(view, anchor);

  const [blocks, allBlocks, jobs, drivers, siteCandidates] = await Promise.all([
    listBlocks(range.from, range.to),
    listBlocks(today, addDays(today, 365)),
    listScheduleJobs(range.from, range.to),
    view === "month" ? Promise.resolve([]) : listScheduleDrivers(),
    view === "day" ? listSiteRentalCandidates(anchor) : Promise.resolve([]),
  ]);
  const onSite = siteCandidates.filter((r) => onSiteOn(r, anchor, today));

  return (
    <div className="cl-fade-in flex flex-col gap-4 p-4 md:p-7">
      <div>
        <h1 className="text-[21px] font-extrabold leading-tight tracking-[-0.02em] md:text-[30px]">
          Schedule
        </h1>
        <p className="text-[12px] text-ink-2">
          Deliveries, active rentals, and pickups across the fleet. Click a day for its breakdown.
        </p>
      </div>

      <ScheduleNav view={view} anchor={anchor} range={range} />

      <div className={view === "month" ? "grid grid-cols-1 gap-4 lg:grid-cols-[1.8fr_1fr]" : "flex flex-col gap-4"}>
        <div className={`flex min-w-0 flex-col gap-4 ${view === "month" ? "self-start" : ""}`}>
          {view === "month" && <MonthView range={range} jobs={jobs} blocks={blocks} />}
          {view === "week" && <WeekView range={range} jobs={jobs} drivers={drivers} />}
          {view === "day" && <DayView day={anchor} jobs={jobs} drivers={drivers} onSite={onSite} />}
          {view !== "month" && <BlockList blocks={blocks} />}
        </div>

        <BlocksPanel blocks={allBlocks} />
      </div>
    </div>
  );
}
