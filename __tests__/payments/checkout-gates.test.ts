/**
 * @vitest-environment node
 */

// Checkout's availability, org and metering gates, driven through handleCheckout and validateSlotAvailability.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../booking-algorithm/setup";
import {
  buildCheckoutInput,
  buyerRow,
  eventPlanLookup,
  mintOrder,
  mockCreatePaymentIntent as createPaymentIntent,
  orgMember,
  silenceConsole,
} from "../booking/repro/checkout-harness/mocks/setup";

const mockRecordBookingUtilization = vi.hoisted(() => vi.fn());
const mockRecordMemberPaidBooking = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api/organizations/program-helpers", () => ({
  __esModule: true,
  ProgramAssignmentLimitError: class extends Error {},
  recordBookingUtilization: (...a: unknown[]) =>
    mockRecordBookingUtilization(...a),
  recordMemberPaidBooking: (...a: unknown[]) =>
    mockRecordMemberPaidBooking(...a),
  reverseBookingUtilization: vi.fn(),
}));
const mockReportSentryError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/observability/report", async () => ({
  __esModule: true,
  ...(await vi.importActual<typeof import("../../lib/observability/report")>(
    "../../lib/observability/report",
  )),
  reportSentryError: (...a: unknown[]) => mockReportSentryError(...a),
}));
vi.mock("../../lib/payments/operations/cancellation-policy-store", () => ({
  __esModule: true,
  ensurePlatformCancellationPolicy: vi.fn(async () => undefined),
  resolveCheckoutCancellationPolicyId: vi.fn(async () => "policy-1"),
}));

import { handleCheckout } from "../../lib/payments/checkout";
import { CHECKOUT_LOCK_RACE } from "../../lib/payments/checkout/orchestrate";
import {
  learnerClashRefusal,
  validateSlotAvailability,
} from "../../lib/payments/checkout/occupancy-validate";
import { db, resetDouble } from "../booking/repro/checkout-harness/setup";
import {
  BookingRuleError,
  SlotTakenError,
} from "../../lib/booking/booking-rule-error";
import { CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE } from "../../lib/booking/class-enrolment";
import { buildOccupiedAppointmentFilter } from "../../utils/scheduling-engine/occupancyPolicy";
import type { Tx } from "../../lib/prisma";
import { classifyError } from "../../lib/errors/classification/payment-error-classification";
import {
  COHOST,
  eventAppointment,
  HOST,
  occupancyDb,
} from "../fixtures/draft-hold-world";
import type { Row, Where } from "../fixtures/mem-db";

const HOUR = 3600_000;
const START = new Date(Math.ceil((Date.now() + 7 * 24 * HOUR) / HOUR) * HOUR);
const at = (hours: number) => new Date(START.getTime() + hours * HOUR);

const profile = {
  id: "cons-profile",
  userId: "cons-user",
  deletedAt: null,
  verificationStatus: "VERIFIED",
  isAcceptingRequests: true,
  user: { id: "cons-user", timezone: "Asia/Kolkata" },
};
const publishedPlan = {
  id: "plan-1",
  pricePaise: 100_000,
  priceCurrency: "INR",
  durationInHours: 1,
  maxParticipants: 50,
  refundWindowHours: 24,
  totalSessions: 2,
  lateJoinUntilSession: null,
  archivedAt: null,
  visibility: "PUBLIC",
  status: "PUBLISHED",
  organizationId: null,
  expertProfileId: "cons-profile",
  expertProfile: profile,
};
const session = (id: string, hours: number) => ({
  id,
  ordinal: Number(id.slice(-1)),
  startsAt: at(hours),
  endsAt: at(hours + 1),
  deletedAt: null,
  completionStatus: "SCHEDULED",
});
const webinar = {
  id: "web-1",
  status: "SCHEDULED",
  webinarPlan: publishedPlan,
  appointment: {
    id: "appt-webinar",
    occurrences: [session("occ-1", 0)],
    participants: [],
  },
};
const classSessions = [session("s-1", 0), session("s-2", 24)];
const classInstance = {
  id: "class-1",
  status: "SCHEDULED",
  classPlan: publishedPlan,
  appointment: {
    id: "appt-class",
    occurrences: classSessions,
    participants: [],
  },
};

beforeEach(() => {
  mintOrder("order_1");
  mockRecordMemberPaidBooking.mockReset();
  mockRecordBookingUtilization.mockReset();
  mockRecordBookingUtilization.mockResolvedValue({
    wasOverage: false,
    engagementsConsumedDelta: 1,
    engagementsUsedAfter: 1,
    cap: null,
    programType: "LICENSED_SEAT",
    consumedPaiseAfter: 0,
    creditBudgetPaise: null,
  });
  resetDouble({
    "user.findUnique": () => buyerRow(),
    "consultationPlan.findUnique": () => publishedPlan,
    "webinar.findUnique": () => webinar,
    "webinarPlan.findUnique": eventPlanLookup,
    "class.findUnique": () => classInstance,
    "classPlan.findUnique": eventPlanLookup,
    "appointmentOccurrence.findMany": () => classSessions,
  });
  silenceConsole();
});
afterEach(() => vi.restoreAllMocks());

const refusal = (input: Parameters<typeof handleCheckout>[0]) =>
  handleCheckout(input, "buyer").then(
    () => null,
    (caught: unknown) => caught,
  );

describe("published availability is a union of rows, not the named row", () => {
  const coverage = (rows: Array<[number, number]>) =>
    resetDouble({
      "availabilityWindowCustom.findUnique": () => ({
        expertProfile: profile,
      }),
      "expertProfile.findUnique": () => ({
        scheduleType: "CUSTOM",
        deletedAt: null,
      }),
      "availabilityWindowCustom.findMany": () =>
        rows.map(([from, to]) => ({ startsAt: at(from), endsAt: at(to) })),
    });
  const twoHours = buildCheckoutInput({
    appointmentType: "CONSULTATION",
    availabilityWindowCustomId: "row-1",
    startsAt: at(0).toISOString(),
    endsAt: at(2).toISOString(),
  });

  it("accepts a window spanning two adjacent rows", async () => {
    coverage([
      [0, 1],
      [1, 2],
    ]);
    await expect(
      validateSlotAvailability(db as Tx, twoHours, "buyer", "cons-user"),
    ).resolves.toEqual({ selfHoldAppointmentIds: [] });
  });

  it("refuses a window with an uncovered half-hour between the rows", async () => {
    coverage([
      [0, 1],
      [1.5, 2],
    ]);
    await expect(
      validateSlotAvailability(db as Tx, twoHours, "buyer", "cons-user"),
    ).rejects.toThrow("does not fall within the specified availability window");
  });
});

describe("the pre-booking conflict check sees live tentative holds", () => {
  const oneHour = buildCheckoutInput({
    appointmentType: "CONSULTATION",
    startsAt: at(0).toISOString(),
    endsAt: at(1).toISOString(),
  });

  it("filters by occupancy status alone, never by confirmed rows only", async () => {
    const wheres: unknown[] = [];
    resetDouble({
      "appointmentOccurrence.findFirst": (args) => {
        wheres.push((args as { where: unknown }).where);
        return null;
      },
    });
    await validateSlotAvailability(db as Tx, oneHour, undefined, "cons-user");

    const where = wheres[0] as {
      AND: Array<{ appointment?: { AND?: unknown[] } }>;
    };
    const occupied = where.AND.find((clause) => clause.appointment?.AND);
    expect(occupied).toEqual({
      appointment: {
        AND: [{ OR: buildOccupiedAppointmentFilter() }, expect.anything()],
      },
    });
    // Only the dead-hold subtraction (a booking being moved names its
    // released row) may read tentativeness.
    expect(
      JSON.stringify(where.AND.filter((clause) => clause !== occupied)),
    ).not.toContain('"isTentative"');
  });

  it("refuses the slot while another buyer's hold occupies it", async () => {
    resetDouble({
      "appointmentOccurrence.findFirst": () => ({
        id: "held",
        isTentative: true,
      }),
    });
    await expect(
      validateSlotAvailability(db as Tx, oneHour, undefined, "cons-user"),
    ).rejects.toBeInstanceOf(SlotTakenError);
  });
});

describe("a draft class's session at checkout", () => {
  const oneHour = buildCheckoutInput({
    appointmentType: "CONSULTATION",
    startsAt: at(0).toISOString(),
    endsAt: at(1).toISOString(),
  });
  const draftAt = (session: Row = {}) =>
    eventAppointment({
      cohostProfileIds: [COHOST.profileId],
      sessions: [{ startsAt: at(0), endsAt: at(1), ...session }],
    });
  /** Checkout's seller-side check for `seller`, its conflict read answered from the draft by its own where. */
  const sellerCheck = (draftClass: Row, seller: typeof HOST) => {
    resetDouble({
      "appointmentOccurrence.findFirst": (args) =>
        occupancyDb([draftClass]).appointmentOccurrence.findFirst(
          args as { where: Where },
        ),
    });
    return validateSlotAvailability(
      db as Tx,
      oneHour,
      undefined,
      seller.userId,
      null,
      seller.profileId,
    );
  };
  /** Whether an expert buying any booking at that hour is busy on their own calendar. */
  const buyerBusy = (draftClass: Row, buyer: typeof HOST) =>
    learnerClashRefusal(occupancyDb([draftClass]) as unknown as Tx, {
      userId: buyer.userId,
      windows: [{ startsAt: at(0), endsAt: at(1) }],
      selfHoldAppointmentIds: [],
    }).then((refusal) => refusal === "BUSY");

  it.each([
    ["its host", HOST],
    ["an accepted co-host", COHOST],
  ])(
    "refuses to sell %s's time a confirmed session holds, before any order is minted",
    async (_who, seller) => {
      await expect(sellerCheck(draftAt(), seller)).rejects.toBeInstanceOf(
        SlotTakenError,
      );
      expect(createPaymentIntent).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["its host", HOST],
    ["an accepted co-host", COHOST],
  ])("reads %s as busy when they are the buyer", async (_who, buyer) => {
    await expect(buyerBusy(draftAt(), buyer)).resolves.toBe(true);
  });

  it("sells and buys over a draft whose session is tentative", async () => {
    const tentative = () => draftAt({ isTentative: true });
    await expect(sellerCheck(tentative(), HOST)).resolves.toEqual({
      selfHoldAppointmentIds: [],
    });
    await expect(buyerBusy(tentative(), HOST)).resolves.toBe(false);
    await expect(buyerBusy(tentative(), COHOST)).resolves.toBe(false);
  });
});

it("a DRAFT plan is refused for a new sale with PLAN_NOT_PUBLISHED", async () => {
  resetDouble({
    "user.findUnique": () => buyerRow(),
    "consultationPlan.findUnique": () => ({
      ...publishedPlan,
      status: "DRAFT",
    }),
  });
  const error = await refusal(
    buildCheckoutInput({
      appointmentType: "CONSULTATION",
      startsAt: at(0).toISOString(),
      endsAt: at(1).toISOString(),
    }),
  );
  expect(error).toMatchObject({ httpStatus: 409, code: "PLAN_NOT_PUBLISHED" });
  expect(createPaymentIntent).not.toHaveBeenCalled();
});

it.each(["WEBINAR", "CLASS"] as const)(
  "a DRAFT %s on a published plan is refused before any order",
  async (appointmentType) => {
    const event = {
      id: "event-1",
      status: "DRAFT",
      webinarPlan: publishedPlan,
      classPlan: publishedPlan,
      appointment: { id: "appt-1", occurrences: [], participants: [] },
    };
    resetDouble({
      "user.findUnique": () => buyerRow(),
      "webinar.findUnique": () => event,
      "class.findUnique": () => event,
      "webinarPlan.findUnique": eventPlanLookup,
      "classPlan.findUnique": eventPlanLookup,
    });
    const error = await refusal(
      buildCheckoutInput({
        appointmentType,
        eventId: "event-1",
        ...(appointmentType === "CLASS" ? { classSessionsShown: [1] } : {}),
      }),
    );
    expect(error).toMatchObject({
      httpStatus: 409,
      code: "PLAN_NOT_PUBLISHED",
    });
    expect(createPaymentIntent).not.toHaveBeenCalled();
  },
);

it("org-funded checkout refuses a non-ACTIVE membership with a typed 403", async () => {
  resetDouble({
    "user.findUnique": () => buyerRow(),
    "webinar.findUnique": () => webinar,
    ...orgMember("PERSONAL", "SUSPENDED"),
  });
  const error = await refusal(
    buildCheckoutInput({
      appointmentType: "WEBINAR",
      eventId: "web-1",
      organizationId: "org-1",
    }),
  );
  expect(error).toMatchObject({
    httpStatus: 403,
    code: "ORG_MEMBERSHIP_REQUIRED",
  });
  expect(createPaymentIntent).not.toHaveBeenCalled();
});

describe("checkout names the appointments of a booking the member pays for, and meters none", () => {
  const recorded = () => {
    expect(mockRecordBookingUtilization).not.toHaveBeenCalled();
    return mockRecordMemberPaidBooking.mock.calls[0]?.[1];
  };

  it("a webinar seat names the one appointment it joined", async () => {
    resetDouble({
      "user.findUnique": () => buyerRow(),
      "webinar.findUnique": () => webinar,
      "webinarPlan.findUnique": eventPlanLookup,
      ...orgMember(),
    });
    await handleCheckout(
      buildCheckoutInput({
        appointmentType: "WEBINAR",
        eventId: "web-1",
        organizationId: "org-1",
      }),
      "buyer",
    );
    expect(recorded()).toMatchObject({
      programAssignmentId: "pa-1",
      engagements: 1,
      appointmentIds: ["appt-webinar"],
    });
  });

  it("a class seat names every class session, not the wrapper", async () => {
    resetDouble({
      "user.findUnique": () => buyerRow(),
      "class.findUnique": () => classInstance,
      "classPlan.findUnique": eventPlanLookup,
      "appointmentOccurrence.findMany": () => classSessions,
      ...orgMember(),
    });
    await handleCheckout(
      buildCheckoutInput({
        appointmentType: "CLASS",
        eventId: "class-1",
        organizationId: "org-1",
        classSessionsShown: [1, 2],
      }),
      "buyer",
    );
    expect(recorded()).toMatchObject({
      programAssignmentId: "pa-1",
      engagements: 2,
      appointmentIds: ["s-1", "s-2"],
    });
  });
});

describe("modelled refusals answer as refusals", () => {
  it.each([
    ["CONSULTATION", "consultationPlan.findUnique"],
    ["MENTORSHIP", "mentorshipPlan.findUnique"],
  ] as const)(
    "an unverified expert's %s is a typed 409, not a 500",
    async (appointmentType, planLookup) => {
      resetDouble({
        "user.findUnique": () => buyerRow(),
        [planLookup]: () => ({
          ...publishedPlan,
          expertProfile: { ...profile, verificationStatus: "PENDING" },
        }),
      });
      const error = await refusal(
        buildCheckoutInput({
          appointmentType,
          startsAt: at(0).toISOString(),
          endsAt: at(1).toISOString(),
        }),
      );
      expect(error).toMatchObject({
        httpStatus: 409,
        code: "EXPERT_NOT_VERIFIED",
      });
      expect(classifyError(error)).toMatchObject({
        httpStatus: 409,
        isBusinessError: true,
      });
      expect(createPaymentIntent).not.toHaveBeenCalled();
    },
  );

  it("a slot another buyer holds is reported as expected, never as a fault", async () => {
    mockReportSentryError.mockClear();
    resetDouble({
      "user.findUnique": () => buyerRow(),
      "consultationPlan.findUnique": () => publishedPlan,
      "appointmentOccurrence.findFirst": () => ({
        id: "held",
        isTentative: true,
      }),
    });
    const error = await refusal(
      buildCheckoutInput({
        appointmentType: "CONSULTATION",
        startsAt: at(0).toISOString(),
        endsAt: at(1).toISOString(),
      }),
    );
    expect(error).toBeInstanceOf(SlotTakenError);
    const reports = mockReportSentryError.mock.calls.filter(
      ([reported]) => reported === error,
    );
    expect(reports.length).toBeGreaterThan(0);
    for (const [, context] of reports) {
      expect(context).toMatchObject({ expected: true });
    }
  });

  it.each([
    [
      "a lock wait that timed out",
      Object.assign(new Error("canceling statement due to lock timeout"), {
        meta: { code: "55P03" },
      }),
    ],
    [
      "a hold that lapsed to another buyer",
      new Error(
        "Checkout took too long and its hold expired — another checkout for this slot may be already in progress. Please try again.",
      ),
    ],
  ])(
    "%s inside the commit is one warning, grouped as a lock race, and the buyer's answer is unchanged",
    async (_name, raced) => {
      mockReportSentryError.mockClear();
      resetDouble({
        "user.findUnique": () => buyerRow(),
        "consultationPlan.findUnique": () => publishedPlan,
        "payment.create": vi
          .fn(() => ({ id: "aborted" }))
          .mockImplementationOnce(() => {
            throw raced;
          }),
      });
      const error = await refusal(
        buildCheckoutInput({
          appointmentType: "CONSULTATION",
          startsAt: at(0).toISOString(),
          endsAt: at(1).toISOString(),
        }),
      );
      expect(error).toMatchObject({
        message: "Failed to record payment information. Please try again.",
        cause: raced,
      });
      const reports = mockReportSentryError.mock.calls.filter(
        ([reported]) => reported === raced,
      );
      expect(reports).toHaveLength(1);
      expect(reports[0][1]).toMatchObject({
        expected: false,
        level: "warning",
        fingerprint: [CHECKOUT_LOCK_RACE],
      });
    },
  );

  it("a class whose sessions changed before the commit is reported as expected, never as a fault", async () => {
    mockReportSentryError.mockClear();
    const changed = new BookingRuleError(
      "CLASS_PRICE_CHANGED",
      CLASS_SESSIONS_SHOWN_CHANGED_MESSAGE,
    );
    resetDouble({
      "user.findUnique": () => buyerRow(),
      "consultationPlan.findUnique": () => publishedPlan,
      // Raised once, inside the payment transaction; the abort then writes its own row.
      "payment.create": vi
        .fn(() => ({ id: "aborted" }))
        .mockImplementationOnce(() => {
          throw changed;
        }),
    });
    const error = await refusal(
      buildCheckoutInput({
        appointmentType: "CONSULTATION",
        startsAt: at(0).toISOString(),
        endsAt: at(1).toISOString(),
      }),
    );
    expect(error).toBe(changed);
    const reports = mockReportSentryError.mock.calls.filter(
      ([reported]) => reported === changed,
    );
    expect(reports.length).toBeGreaterThan(0);
    for (const [, context] of reports) {
      expect(context).toMatchObject({ expected: true });
    }
  });
});
