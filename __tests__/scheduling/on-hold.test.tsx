/**
 * "On hold": time held for a booking that is not confirmed yet. It ranks with
 * booked time, under "Needs attention" and over "Booked", is drawn as a block
 * with the booking's title, says so in its tooltip, and can never be picked.
 */

jest.mock("../../hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

jest.mock("../../hooks/scheduling/useCalendarData", () => ({
  useCalendarData: () => calendarData,
}));

jest.mock("../../hooks/scheduling/useScheduling", () => ({
  earliestSelectedSlot: () => null,
  useEventSlotAllocation: () => allocation,
}));

import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";

import { UnifiedCalendar } from "@/components/scheduling/UnifiedCalendar";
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
  describeAtom,
  type AtomContext,
  type ServerCell,
} from "@/lib/scheduling/week-grid-model";
import { cellInstant } from "@/lib/time/grid-zone";

const ATOM = 30 * 60 * 1000;
const ZONE = "America/New_York";
/** Wed 12 Jun 2030: far ahead, no clock change, nothing past. */
const FOCUS_AT = new Date(Date.UTC(2030, 5, 12, 14, 0));
const at = (hour: number, minute = 0) =>
  cellInstant(new Date(2030, 5, 12, 12), hour, minute, ZONE).getTime();

const toastMock = jest.fn();
const toggleSlotMock = jest.fn();
let calendarData: Record<string, unknown>;
let allocation: Record<string, unknown>;

const BOOKING = {
  id: "appt-1",
  type: "CONSULTATION",
  title: "Spanish B1",
  with: "Charlotte Reid",
};

function serverCell(
  startMs: number,
  extra: Partial<ServerCell> = {},
): ServerCell {
  return {
    startMs,
    endMs: startMs + ATOM,
    bookingStatus: "available",
    tooSoon: false,
    limitReached: false,
    overlappingAppointments: [],
    ...extra,
  };
}

const held = (startMs: number, extra: Partial<ServerCell> = {}) =>
  serverCell(startMs, {
    bookingStatus: "fully-booked",
    overlappingAppointments: [BOOKING],
    onHold: true,
    ...extra,
  });

function context(
  cells: ServerCell[],
  extra: Partial<AtomContext> = {},
): AtomContext {
  const none = new Set<number>();
  return {
    serverCells: new Map(cells.map((cell) => [cell.startMs, cell])),
    eventStarts: none,
    tentativeStarts: none,
    selectedStarts: none,
    justTakenStarts: none,
    requestedStarts: none,
    nowMs: at(8),
    ...extra,
  };
}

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
      appointment("PENDING", [occurrence({ isTentative: true })], "hold"),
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
      [appointment("PENDING", [occurrence({ isTentative: true })], "hold")],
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

describe("where on hold ranks", () => {
  const flags = {
    isSelected: false,
    isThisEventSlot: false,
    isRescheduling: false,
    isBookedForDisplay: true,
    isPartiallyBooked: false,
    isAvailable: false,
    isInPast: false,
    isOnHold: true,
  };

  it("sits under needs attention and over booked", () => {
    expect(resolveSlotStatusKey(flags)).toBe("onHold");
    expect(resolveSlotStatusKey({ ...flags, isNeedsAttention: true })).toBe(
      "needsAttention",
    );
    expect(resolveSlotStatusKey({ ...flags, isOnHold: false })).toBe(
      "fullyBooked",
    );
  });

  it("yields to this booking, a session being moved and a pick", () => {
    expect(resolveSlotStatusKey({ ...flags, isThisEventSlot: true })).toBe(
      "thisEvent",
    );
    expect(resolveSlotStatusKey({ ...flags, isRescheduling: true })).toBe(
      "rescheduling",
    );
    expect(resolveSlotStatusKey({ ...flags, isSelected: true })).toBe(
      "selected",
    );
  });

  it("means nothing on time that is not booked", () => {
    expect(
      resolveSlotStatusKey({
        ...flags,
        isBookedForDisplay: false,
        isAvailable: true,
      }),
    ).toBe("available");
  });

  it("is occupied time, like booked and needs attention", () => {
    expect(
      (["fullyBooked", "needsAttention", "onHold"] as const).map(
        isOccupiedStatusKey,
      ),
    ).toEqual([true, true, true]);
    expect(isOccupiedStatusKey("partiallyBooked")).toBe(false);
    expect(isOccupiedStatusKey("available")).toBe(false);
  });
});

describe("the atom, the block and the tooltip", () => {
  it("resolves an upcoming held cell to on hold, never a free time", () => {
    const atom = describeAtom(at(10), at(10) + ATOM, context([held(at(10))]));
    expect(atom.statusKey).toBe("onHold");
    expect(atomIsFree(atom)).toBe(false);
  });

  it("paints a hold outside the published hours as needs attention", () => {
    const atom = describeAtom(
      at(13),
      at(13) + ATOM,
      context([held(at(13), { outsidePublishedHours: true })]),
    );
    expect(atom.statusKey).toBe("needsAttention");
  });

  it("leaves a hold whose time has passed as booked", () => {
    const atom = describeAtom(
      at(10),
      at(10) + ATOM,
      context([held(at(10))], { nowMs: at(12) }),
    );
    expect(atom.statusKey).toBe("fullyBooked");
  });

  it("draws the run as one block titled by its booking", () => {
    const cell = (startMs: number) => ({
      startMs,
      endMs: startMs + ATOM,
      statusKey: "onHold" as const,
      stateLabel: SLOT_STATUS_TOKENS.onHold.label,
      isRequested: false,
      overlapping: [BOOKING],
    });
    const blocks = buildGridBlocks([[cell(at(10))], [cell(at(10, 30))]], ZONE);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      statusKey: "onHold",
      label: "Spanish B1",
    });
  });

  it("says the booking is not confirmed yet, ahead of its detail", () => {
    expect(
      busyTooltip({ statusKey: "onHold", overlapping: [BOOKING] }),
    ).toEqual({
      title: "Spanish B1",
      lines: [
        "On hold: this booking is not confirmed yet.",
        "CONSULTATION",
        "with Charlotte Reid",
      ],
    });
  });
});

describe("on the host's grid", () => {
  beforeEach(() => {
    toastMock.mockClear();
    toggleSlotMock.mockClear();
    const cells = new Map<number, ServerCell>();
    for (let start = at(9); start < at(12); start += ATOM) {
      cells.set(start, serverCell(start));
    }
    for (const start of [at(10), at(10, 30)]) cells.set(start, held(start));
    calendarData = {
      consultantDetails: { id: "consultant-1", name: "Ada" },
      serverCells: cells,
      cellsWindow: null,
      availableSlots: [],
      eventSlots: [],
      eventTentativeSlots: [],
      eventOccurrences: [],
      subscriptionMeta: null,
      quota: null,
      loading: false,
      refreshing: false,
      error: null,
      eventSlotsFailed: false,
      availabilityFreshness: {
        freshness: "unknown",
        label: null,
        failed: false,
      },
      refetch: jest.fn(),
      refetchEventSlots: jest.fn(),
      refetchAvailability: jest.fn(),
    };
    allocation = {
      selectedSlots: [],
      isAllocating: false,
      isValid: true,
      validationErrors: [],
      requiredSlots: 2,
      toggleSlot: toggleSlotMock,
      clearSlots: jest.fn(),
      removeSlots: jest.fn(),
      manualAllocate: jest.fn(),
      autoAllocate: jest.fn(),
      partialOffer: null,
      dismissPartialOffer: jest.fn(),
      slotLimits: { slotsPerSession: 2, maxSlots: 10, totalSessions: 5 },
      canAddSlot: () => true,
    };
  });

  it("draws one amber block with the hourglass over cells that cannot be picked", () => {
    render(
      <UnifiedCalendar
        consultantId="consultant-1"
        eventType="consultation"
        eventId="consultation-1"
        mode="allocate"
        durationInHours={1}
        viewerZone={ZONE}
        focus={{ at: FOCUS_AT, precision: "session" }}
      />,
    );
    const grid = screen.getByRole("grid");
    const cells = grid.querySelectorAll("[data-slot-state='onHold']");
    expect(cells).toHaveLength(2);
    for (const cell of Array.from(cells)) {
      expect(cell.getAttribute("aria-label")).toMatch(/^On hold · Wed/);
      expect(cell).toHaveAttribute("aria-disabled", "true");
    }
    const blocks = screen
      .getByTestId("grid-blocks")
      .querySelectorAll("[data-block-state='onHold']");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].textContent).toContain("Spanish B1");
    expect(blocks[0].className).toContain("bg-slot-flux-fill");
    expect(
      blocks[0].querySelector("[data-slot-icon='hourglass']"),
    ).not.toBeNull();

    fireEvent.click(cells[0]);
    expect(toggleSlotMock).not.toHaveBeenCalled();
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({
        description: "This slot is already booked. Try another time.",
      }),
    );
  });
});
