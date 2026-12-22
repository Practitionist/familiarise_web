/** A week of an expert's open hours as server cells, for suites that read the grid on real clocks. */
import type { ServerCell } from "@/lib/scheduling/week-grid-model";
import { cellInstant } from "@/lib/time/grid-zone";
import { ATOM, serverCell } from "./grid-cells";

/** Seven calendar dates from `firstDay`, as the local-noon dates the grid keys on. */
export function weekOf(firstDay: Date): Date[] {
  return Array.from(
    { length: 7 },
    (_, i) =>
      new Date(
        firstDay.getFullYear(),
        firstDay.getMonth(),
        firstDay.getDate() + i,
        12,
      ),
  );
}

/**
 * Open half-hours from `fromHour` up to `toHour` on the expert's own clock,
 * for every date of `days` and one either side, so a viewer in another zone
 * sees whole days.
 */
export function openHoursCells(hours: {
  days: readonly Date[];
  expertZone: string;
  fromHour: number;
  toHour: number;
}): ServerCell[] {
  const first = hours.days[0];
  const cells: ServerCell[] = [];
  for (let offset = -1; offset <= hours.days.length; offset += 1) {
    const day = new Date(
      first.getFullYear(),
      first.getMonth(),
      first.getDate() + offset,
      12,
    );
    const from = cellInstant(day, hours.fromHour, 0, hours.expertZone);
    const to = cellInstant(day, hours.toHour, 0, hours.expertZone);
    for (let at = from.getTime(); at < to.getTime(); at += ATOM) {
      cells.push(serverCell(at));
    }
  }
  return cells;
}
