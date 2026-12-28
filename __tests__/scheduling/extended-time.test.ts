/**
 * @vitest-environment node
 */

/** An extended session holds its 15 extra minutes; a session nobody extended holds only its booked time. */
import { describe, expect, it } from "vitest";
import {
  heldUntil,
  holdsTimeDuring,
} from "@/utils/scheduling-engine/extendedTime";
import { matchesWhere, type Row } from "../fixtures/mem-db";

const at = (clock: string) => new Date(`2027-01-14T${clock}:00.000Z`);
const session = (extendedSeconds: number | null) => ({
  startsAt: at("10:00"),
  endsAt: at("11:00"),
  meeting: extendedSeconds === null ? null : { extendedSeconds },
});
const holds = (row: ReturnType<typeof session>, from: string, to: string) =>
  matchesWhere(
    row as Row,
    holdsTimeDuring({ startsAt: at(from), endsAt: at(to) }) as Row,
  );

describe("the half hour after the booked end", () => {
  it.each([
    ["extended", 900, true, "11:15"],
    ["with a room nobody extended", 0, false, "11:00"],
    ["with no room yet", null, false, "11:00"],
  ])("of a session %s", (_label, seconds, held, until) => {
    const row = session(seconds);
    expect(holds(row, "11:00", "11:30")).toBe(held);
    expect(heldUntil(row)).toEqual(at(until));
    // Booked time is held either way, and nothing outside it is.
    expect(holds(row, "10:30", "11:00")).toBe(true);
    expect(holds(row, "09:30", "10:00")).toBe(false);
    expect(holds(row, "11:15", "11:45")).toBe(false);
  });
});
