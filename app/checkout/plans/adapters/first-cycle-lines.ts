import {
  firstCycleWindow,
  lastInstantBefore,
  type EntitlementPlanShape,
} from "@/lib/booking/entitlement";
import { formatInViewerZone, zoneLabel } from "@/lib/time/viewer-zone";

const DATE_PATTERN = "d MMM yyyy";

/**
 * "Starts" and "First cycle" as checkout prints them: cut in `cutZone`, the
 * zone the server persists the first cycle in, and printed in the buyer's own,
 * so the start is the date they picked.
 */
export function firstCycleLines(
  startIso: string,
  plan: EntitlementPlanShape,
  cutZone: string,
  zone: string,
): { starts: string; cycle: string } {
  const window = firstCycleWindow(plan, new Date(startIso), cutZone);
  const day = (at: Date) => formatInViewerZone(at, zone, DATE_PATTERN);
  const label = zoneLabel(window.start, zone);
  return {
    starts: `${day(window.start)} ${label}`,
    cycle: `${day(window.start)} → ${day(lastInstantBefore(window.end))} ${label}`,
  };
}
