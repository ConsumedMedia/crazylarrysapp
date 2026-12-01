/**
 * Calendar block time-of-day label. A plain module (no "use client") so
 * server pages (/schedule, /dispatch) and the client BlocksPanel can all
 * call it. It used to live in BlocksPanel.tsx: a server component importing
 * a function from a "use client" file gets a client reference, not the
 * function, so any page rendering a time-window block threw
 * "fmtTimeOfDay is not a function".
 */

/** "08:00:00" -> "8:00 AM" */
export function fmtTimeOfDay(t: string): string {
  const [hStr, mStr] = t.split(":");
  const h = Number(hStr);
  const period = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${mStr} ${period}`;
}
