/**
 * "Needs attention" and "On hold" are kinds of booked time only a host sees:
 * they refine a booked cell, draw as a titled block, and say why in the tooltip.
 */
import { busyTooltip } from "@/components/scheduling/WeekGrid";
import {
  buildHeldBuckets,
  isHeldOnly,
  isUnconfirmedHold,
  type AppointmentForOverlapMeta,
} from "@/lib/booking/overlap-meta";
import { buildGridBlocks } from "@/lib/scheduling/grid-blocks";
import {
  isOccupiedStatusKey,
  resolveSlotStatusKey,
  SLOT_STATUS_TOKENS,
} from "@/lib/scheduling/interval-status-tokens";
import {
  atomIsFree,
  atomIsPlaceable,
  describeAtom,
  type ServerCell,
} from "@/lib/scheduling/week-grid-model";
import { cellInstant } from "@/lib/time/grid-zone";
import { ATOM, atomContext, serverCell } from "../fixtures/grid-cells";

const ZONE = "America/New_York";
/** `hour:minute` on Wed 12 Jun 2030 in the grid zone. */
const at = (hour: number, minute = 0) =>
  cellInstant(new Date(2030, 5, 12, 12), hour, minute, ZONE).getTime();
const MORNING = at(8);

const BOOKING = {
  id: "appt-1",
  type: "CONSULTATION",
  title: "Spanish B1",
  with: "Charlotte Reid",
};

const booked = (startMs: number, extra: Partial<ServerCell> = {}) =>
  serverCell(startMs, {
    bookingStatus: "fully-booked",
    overlappingAppointments: [BOOKING],
    ...extra,
  });

const BOOKED_FLAGS = {
  isSelected: false,
  isThisEventSlot: false,
  isRescheduling: false,
  isBookedForDisplay: true,
  isPartiallyBooked: false,
  isAvailable: false,
  isInPast: false,
};

const STATES = [
  {
    key: "needsAttention",
    flag: "isNeedsAttention",
    cellFlag: "outsidePublishedHours",
    note: "This session is outside the published hours.",
  },
  {
    key: "onHold",
    flag: "isOnHold",
    cellFlag: "onHold",
    note: "On hold: this booking is not confirmed yet.",
  },
] as const;

describe.each(STATES)("$key", ({ key, flag, cellFlag, note }) => {
  const flags = { ...BOOKED_FLAGS, [flag]: true };
  const flagged = (startMs: number) => booked(startMs, { [cellFlag]: true });

  it("refines booked time", () => {
    expect(resolveSlotStatusKey(flags)).toBe(key);
    expect(resolveSlotStatusKey({ ...flags, [flag]: false })).toBe(
      "fullyBooked",
    );
  });

  it("yields to this booking, a session being moved, a pick and just taken", () => {
    expect(resolveSlotStatusKey({ ...flags, isThisEventSlot: true })).toBe(
      "thisEvent",
    );
    expect(resolveSlotStatusKey({ ...flags, isRescheduling: true })).toBe(
      "rescheduling",
    );
    expect(resolveSlotStatusKey({ ...flags, isSelected: true })).toBe(
      "selected",
    );
    expect(
      resolveSlotStatusKey({ ...flags, isSelected: true, isJustTaken: true }),
    ).toBe("justTaken");
  });

  it("means nothing on time that is not booked", () => {
    const notBooked = { ...flags, isBookedForDisplay: false };
    expect(resolveSlotStatusKey({ ...notBooked, isAvailable: true })).toBe(
      "available",
    );
    expect(
      resolveSlotStatusKey({ ...notBooked, isPartiallyBooked: true }),
    ).toBe("partiallyBooked");
  });

  it("resolves an upcoming flagged cell, never a free or placeable time", () => {
    const atom = describeAtom(
      at(13),
      at(13) + ATOM,
      atomContext([flagged(at(13))], MORNING),
    );
    expect(atom.statusKey).toBe(key);
    expect(atom.isBooked).toBe(true);
    expect(atomIsFree(atom)).toBe(false);
    expect(atomIsPlaceable(atom)).toBe(false);
  });

  it("leaves time that has already ended as booked: nothing is left to act on or wait for", () => {
    const atom = describeAtom(
      at(13),
      at(13) + ATOM,
      atomContext([flagged(at(13))], at(15)),
    );
    expect(atom.statusKey).toBe("fullyBooked");
  });

  it("draws the run as one block titled by its booking", () => {
    const cell = (startMs: number) => ({
      startMs,
      endMs: startMs + ATOM,
      statusKey: key,
      stateLabel: SLOT_STATUS_TOKENS[key].label,
      isRequested: false,
      overlapping: [BOOKING],
    });
    const blocks = buildGridBlocks([[cell(at(13))], [cell(at(13, 30))]], ZONE);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      statusKey: key,
      label: "Spanish B1",
      fromRow: 0,
      toRow: 2,
    });
  });

  it("says why ahead of the booking's detail", () => {
    expect(busyTooltip({ statusKey: key, overlapping: [BOOKING] })).toEqual({
      title: "Spanish B1",
      lines: [note, "CONSULTATION", "with Charlotte Reid"],
    });
  });

  it("still explains itself when the booking's detail is missing", () => {
    expect(busyTooltip({ statusKey: key, overlapping: [] })).toEqual({
      title: SLOT_STATUS_TOKENS[key].label,
      lines: [note],
    });
  });
});

describe("the two together, and booked time", () => {
  it("ranks attention over hold over booked", () => {
    const both = { ...BOOKED_FLAGS, isNeedsAttention: true, isOnHold: true };
    expect(resolveSlotStatusKey(both)).toBe("needsAttention");
    expect(resolveSlotStatusKey({ ...both, isNeedsAttention: false })).toBe(
      "onHold",
    );
  });

  it("paints a hold outside the published hours as needs attention", () => {
    const atom = describeAtom(
      at(13),
      at(13) + ATOM,
      atomContext(
        [booked(at(13), { onHold: true, outsidePublishedHours: true })],
        MORNING,
      ),
    );
    expect(atom.statusKey).toBe("needsAttention");
  });

  it("leaves a covered, confirmed session as booked", () => {
    const atom = describeAtom(
      at(10),
      at(10) + ATOM,
      atomContext([booked(at(10))], MORNING),
    );
    expect(atom.statusKey).toBe("fullyBooked");
  });

  it("counts all three as occupied time", () => {
    expect(
      (["fullyBooked", "needsAttention", "onHold"] as const).map(
        isOccupiedStatusKey,
      ),
    ).toEqual([true, true, true]);
    expect(isOccupiedStatusKey("partiallyBooked")).toBe(false);
    expect(isOccupiedStatusKey("available")).toBe(false);
  });

  it("leaves a booked cell's tooltip as the booking's detail alone", () => {
    expect(
      busyTooltip({ statusKey: "fullyBooked", overlapping: [BOOKING] }),
    ).toEqual({
      title: "Spanish B1",
      lines: ["CONSULTATION", "with Charlotte Reid"],
    });
    expect(
      busyTooltip({ statusKey: "fullyBooked", overlapping: [] }),
    ).toBeNull();
  });
});

describe("what counts as an unconfirmed hold", () => {
  const T = Date.UTC(2030, 5, 12, 10, 0);
  const occurrence = (
    extra: Partial<AppointmentForOverlapMeta["occurrences"][number]> = {},
    startMs = T,
    endMs = T + 2 * ATOM,
  ) => ({
    id: "occ",
    startsAt: new Date(startMs),
    endsAt: new Date(endMs),
    isTentative: false,
    completionStatus: "SCHEDULED",
    ...extra,
  });
  const appointment = (
    status: string | null,
    occurrences: AppointmentForOverlapMeta["occurrences"],
    id = "appt",
  ): AppointmentForOverlapMeta => ({
    id,
    appointmentType: status === null ? "TRIAL" : "CONSULTATION",
    occurrences,
    consultation: status === null ? null : { status },
  });
  const hold = () =>
    appointment("PENDING", [occurrence({ isTentative: true })], "hold");

  it.each([
    ["a fresh tentative row", "PENDING", { isTentative: true }, true],
    ["an unpaid trial's tentative row", null, { isTentative: true }, true],
    [
      "a confirmed-looking row of a request approved but not paid",
      "APPROVED_PENDING_PAYMENT",
      {},
      true,
    ],
    ["a confirmed row", "APPROVED", {}, false],
    ["a confirmed row of a booking being moved", "PENDING", {}, false],
    [
      "a row released for a reschedule",
      "PENDING",
      { isTentative: true, completionStatus: "RESCHEDULED" },
      false,
    ],
    ["a free trial's confirmed row", null, {}, false],
  ])("%s", (_what, status, row, expected) => {
    const occ = occurrence(row);
    expect(isUnconfirmedHold(appointment(status, [occ]), occ)).toBe(expected);
  });

  it("holds every half-hour the row touches, and none a confirmed session shares", () => {
    const buckets = buildHeldBuckets([
      hold(),
      appointment(
        "APPROVED",
        [occurrence({}, T + ATOM, T + 2 * ATOM)],
        "confirmed",
      ),
    ]);
    expect(isHeldOnly(buckets, T, T + ATOM)).toBe(true);
    expect(isHeldOnly(buckets, T + ATOM, T + 2 * ATOM)).toBe(false);
    expect(isHeldOnly(buckets, T + 2 * ATOM, T + 3 * ATOM)).toBe(false);
  });

  it("lets go of a held half-hour another party's row covers, hold or not", () => {
    const buckets = buildHeldBuckets(
      [hold()],
      [{ startsAt: new Date(T + ATOM), endsAt: new Date(T + 2 * ATOM) }],
    );
    expect(isHeldOnly(buckets, T, T + ATOM)).toBe(true);
    expect(isHeldOnly(buckets, T + ATOM, T + 2 * ATOM)).toBe(false);
  });

  it("covers a hold that starts off the half-hour", () => {
    const buckets = buildHeldBuckets([
      appointment("PENDING", [
        occurrence({ isTentative: true }, T + 10 * 60_000, T + 40 * 60_000),
      ]),
    ]);
    expect(isHeldOnly(buckets, T, T + ATOM)).toBe(true);
    expect(isHeldOnly(buckets, T + ATOM, T + 2 * ATOM)).toBe(true);
  });
});
