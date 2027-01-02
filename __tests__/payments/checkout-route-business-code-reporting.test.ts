/**
 * @vitest-environment node
 */

/**
 * #1477 — `POST /api/checkout` captured every error that reached its generic
 * tail as a Sentry exception, before it had even been classified. Only the
 * refusals with an explicit `instanceof` branch above that line escaped it, so
 * the #1458 programme-cap codes and the #1467 entitlement codes answered the
 * buyer correctly and still opened an incident on every routine refusal.
 *
 * The route's collaborators are boundary-mocked: what is under test is which
 * report a coded refusal gets on its way out of the catch, not auth, rate
 * limiting, tax context or gateway routing.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: vi.fn(async function () {
    return {
      session: { user: { id: "user_1" } },
    };
  }),
}));

vi.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  applyRateLimit: vi.fn(async () => null),
  checkoutLimiter: { limit: vi.fn() },
}));

const tellExpert = vi.hoisted(() => vi.fn());
vi.mock("../../lib/booking/no-free-time-notice", () => ({
  tellExpertNoFreeTime: tellExpert,
}));

const handleCheckout = vi.hoisted(() => vi.fn());
vi.mock("../../lib/payments/checkout", () => ({
  handleCheckout: (...args: unknown[]) => handleCheckout(...args),
}));

const releaseSupersededHolds = vi.hoisted(() =>
  vi.fn(async () => ({ released: 1 })),
);
vi.mock("../../lib/payments/checkout/order-reuse", () => ({
  releaseSupersededHolds: (...args: []) => releaseSupersededHolds(...args),
}));

vi.mock("../../lib/payments/operations/checkout-replay", () => ({
  replayByIdempotencyKey: vi.fn(async () => null),
  checkoutRequestFingerprint: () => "fp",
}));

// The schema is a boundary here: the body only has to survive parsing so the
// handler can reach `handleCheckout` and throw.
vi.mock("../../schemas/checkout", () => ({
  checkoutSchema: { parse: (body: Record<string, unknown>) => ({ ...body }) },
}));

const captureException = vi.hoisted(() => vi.fn());
const metricsCount = vi.hoisted(() => vi.fn());
vi.mock("@sentry/nextjs", () => ({
  captureException: (...args: unknown[]) => captureException(...args),
  captureMessage: vi.fn(),
  // #1846 — the route now runs the checkout core inside a span and tags the
  // scope with the gateway order id on the way out. A boundary mock that stops
  // at captureException is not a smaller mock, it is a different module: the
  // missing `startSpan` throws inside the handler, the catch answers 500, and
  // every case below then asserts against an exception instead of the refusal
  // it set up. Pass no span, as the sibling checkout suites do — the route reads
  // it defensively (`span?.setAttribute`).
  startSpan: (_opts: unknown, fn: () => unknown) => fn(),
  getCurrentScope: () => ({ setTag: vi.fn() }),
  metrics: { count: (...args: unknown[]) => metricsCount(...args) },
}));
// reportSentryError and the shared loggers capture through @sentry/core; share the one mock.
vi.mock("@sentry/core", async () => await import("@sentry/nextjs"));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {},
}));

import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";

import { POST } from "../../app/api/checkout/route";
import { requireApiAuth } from "../../lib/auth-helpers";
import { getErrorToast } from "../../lib/errors/mapping/payment-error-toast-map";
import { replayByIdempotencyKey } from "../../lib/payments/operations/checkout-replay";
import {
  BookingRuleError,
  NoFreeTimeError,
  PlanStartMovedError,
  RoomUnconfirmedError,
  SlotTakenError,
} from "../../lib/booking/booking-rule-error";
import {
  planStartMovedSchema,
  roomUnconfirmedSchema,
} from "../../schemas/plan-feasibility";
import { DiscountPriceChangedError } from "../../lib/payments/pricing/discount-price-changed-error";

function checkoutRequest(body: Record<string, unknown> = {}) {
  return new NextRequest("https://x.test/api/checkout", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      appointmentId: "appt_1",
      amount: 100,
      clientIdempotencyKey: "key-1",
      ...body,
    }),
  });
}

/** The context Sentry was handed, for the single capture the route made. */
function soleCaptureContext(): {
  level?: string;
  tags?: Record<string, string>;
} {
  expect(captureException).toHaveBeenCalledTimes(1);
  return (captureException.mock.calls[0]?.[1] ?? {}) as {
    level?: string;
    tags?: Record<string, string>;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a business-coded refusal leaves POST /api/checkout as an answer", () => {
  it("answers PROGRAM_ASSIGNMENT_INACTIVE 409 without an error-level capture", async () => {
    handleCheckout.mockRejectedValue(
      Object.assign(
        new Error("No active programme assignment covers this session type"),
        { code: "PROGRAM_ASSIGNMENT_INACTIVE" },
      ),
    );

    const res = await POST(checkoutRequest());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.errorType).toBe("PROGRAM_ASSIGNMENT_INACTIVE_ERROR");

    // Reported, but as a modelled outcome: `expected` tagged true and the level
    // pinned to info. An error-level capture is exactly what paged us.
    const context = soleCaptureContext();
    expect(context.level).toBe("info");
    expect(context.tags?.expected).toBe("true");
  });

  // #1757 — "Webinar is full" was a bare Error; the prose classifier answered
  // the buyer but checkout's outer catch paged it as a fault (FAMILIARISE_WEB-2J).
  it("answers EVENT_FULL 409 as a modelled outcome, and the toast copy points at the way out", async () => {
    handleCheckout.mockRejectedValue(
      Object.assign(new Error("Webinar is full"), {
        httpStatus: 409,
        code: "EVENT_FULL",
      }),
    );

    const res = await POST(checkoutRequest());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.errorType).toBe("EVENT_FULL_ERROR");
    const context = soleCaptureContext();
    expect(context.level).toBe("info");
    expect(context.tags?.expected).toBe("true");
    expect(getErrorToast("EVENT_FULL_ERROR").description).toContain(
      "Notify me on the event page",
    );
  });

  it("answers a code that no longer gives the quoted total with the new total in the body", async () => {
    handleCheckout.mockRejectedValue(
      new DiscountPriceChangedError(200_000, "INR", true, false, 180_000),
    );

    const res = await POST(checkoutRequest());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toMatchObject({
      errorType: "DISCOUNT_PRICE_CHANGED_ERROR",
      code: "DISCOUNT_PRICE_CHANGED",
      newTotalPaise: 200_000,
      previousTotalPaise: 180_000,
      currency: "INR",
      discountRemoved: true,
      totalUnchanged: false,
      error:
        "The price changed because your discount code changed. Check the new total before you pay. Your card was not charged.",
    });
    const { discountPriceChangedSchema } = await vi.importActual<
      typeof import("../../schemas/checkout")
    >("../../schemas/checkout");
    expect(discountPriceChangedSchema.safeParse(body).success).toBe(true);
    const context = soleCaptureContext();
    expect(context.level).toBe("info");
    expect(context.tags?.expected).toBe("true");
  });

  it("answers sessions without a time with the count the checkout page asks the buyer to accept", async () => {
    const room = { fits: 6, needed: 12, weeks: 4 };
    handleCheckout.mockRejectedValue(
      new RoomUnconfirmedError(room, "Some sessions have no time."),
    );

    const res = await POST(checkoutRequest());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.errorType).toBe("ROOM_UNCONFIRMED_ERROR");
    expect(roomUnconfirmedSchema.parse(body)).toEqual({
      code: "ROOM_UNCONFIRMED",
      ...room,
    });
  });

  it.each([
    ["AT_ALL", 1],
    ["FROM_START", 0],
  ] as const)(
    "tells the expert when none of their time is free (%s), and the buyer's answer stays",
    async (reach, times) => {
      handleCheckout.mockRejectedValue(
        new NoFreeTimeError("plan-1", reach, "This expert has no free time."),
      );
      const res = await POST(checkoutRequest());
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        code: "EXPERT_NO_FREE_TIME",
        error: "This expert has no free time.",
      });
      expect(tellExpert.mock.calls).toEqual(
        times > 0 ? [["plan-1", { id: "user_1" }]] : [],
      );
    },
  );

  it("answers a full first week with the start the checkout page then shows", async () => {
    const later = {
      nextStartsAt: "2027-01-07T18:30:00.000Z",
      zone: "Asia/Kolkata",
      afterRenewedPlan: true,
    };
    handleCheckout.mockRejectedValue(
      new PlanStartMovedError(
        later.nextStartsAt,
        later.zone,
        "Your plan starts on 8 January.",
        true,
      ),
    );

    const res = await POST(checkoutRequest());

    expect(res.status).toBe(409);
    expect(planStartMovedSchema.parse(await res.json())).toEqual({
      code: "PLAN_START_MOVED",
      ...later,
    });
  });

  // #1834 — the class batch refusals keep BOOKING_RULE_ERROR and add their own code.
  it("surfaces ENROLMENT_CLOSED as a machine-readable code on a 409", async () => {
    handleCheckout.mockRejectedValue(
      new BookingRuleError(
        "ENROLMENT_CLOSED",
        "Enrolment for this batch has closed.",
      ),
    );

    const res = await POST(checkoutRequest());
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body).toMatchObject({
      errorType: "BOOKING_RULE_ERROR",
      code: "ENROLMENT_CLOSED",
    });
  });

  it.each([
    ["the pre-check", new SlotTakenError()],
    [
      "the overlap constraint",
      new Error(
        'violates exclusion constraint "occurrence_no_confirmed_overlap"',
      ),
    ],
  ])(
    "answers a slot taken at %s 409 SLOT_TAKEN, counted and never captured",
    async (_at, error) => {
      handleCheckout.mockRejectedValue(error);

      const res = await POST(checkoutRequest());
      const body = await res.json();

      expect(metricsCount).toHaveBeenCalledWith("checkout.conflict", 1, {
        attributes: { reason: "SLOT_TAKEN" },
      });
      expect(res.status).toBe(409);
      expect(body).toMatchObject({
        errorType: "AVAILABILITY_ERROR",
        code: "SLOT_TAKEN",
      });
      expect(captureException).not.toHaveBeenCalled();
    },
  );

  it("captures an unrecognised Prisma failure once and never returns its text", async () => {
    captureException.mockReturnValueOnce("0123456789abcdef0123456789abcdef");
    handleCheckout.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError(
        "Invalid `prisma.appointment.findFirst()` invocation: Transaction API error: Transaction already closed: A query cannot be executed on a committed transaction.",
        { code: "P2028", clientVersion: "test" },
      ),
    );

    const res = await POST(checkoutRequest());
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toBe(
      "Something went wrong. Please try again. Reference: 01234567.",
    );
    expect(JSON.stringify(body)).not.toMatch(/prisma|transaction/i);
    expect(body.errorId).toBe("0123456789abcdef0123456789abcdef");
    const context = soleCaptureContext();
    expect(context.level).toBeUndefined();
    expect(context.tags?.expected).not.toBe("true");
  });

  it("shows the id of a fault the checkout core already reported, and captures nothing more", async () => {
    captureException.mockReturnValueOnce("fedcba9876543210fedcba9876543210");
    const fault = new Error("connection terminated");
    handleCheckout.mockImplementation(async () => {
      const { reportSentryError } = await vi.importActual<
        typeof import("../../lib/observability/report")
      >("../../lib/observability/report");
      reportSentryError(fault, { subsystem: "payments" });
      throw new Error(
        "Failed to record payment information. Please try again.",
        {
          cause: fault,
        },
      );
    });

    const body = await (await POST(checkoutRequest())).json();

    expect(captureException).toHaveBeenCalledTimes(1);
    expect(body.errorId).toBe("fedcba9876543210fedcba9876543210");
    expect(body.error).toContain("Reference: fedcba98.");
  });
});

// #1582 B-P1-01b/c, #1564, #1586 J32 — the refusals that were still bare
// Errors (500 UNKNOWN + a Sentry fault each) now carry registered codes.
describe("every newly typed refusal answers its own status, tagged expected", () => {
  const cases: Array<[string, number, string]> = [
    ["ORG_NOT_OPERATIONAL", 403, "ORG_NOT_OPERATIONAL_ERROR"],
    ["ORG_CANNOT_SPONSOR", 403, "ORG_CANNOT_SPONSOR_ERROR"],
    ["ORG_MEMBERSHIP_REQUIRED", 403, "ORG_MEMBERSHIP_REQUIRED_ERROR"],
    ["EXPERT_NOT_ON_PANEL", 409, "EXPERT_NOT_ON_PANEL_ERROR"],
    ["EXPERT_EXCLUSIVE_ENGAGEMENT", 409, "EXPERT_EXCLUSIVE_ENGAGEMENT_ERROR"],
    ["CURRENCY_UNSUPPORTED", 422, "CURRENCY_UNSUPPORTED_ERROR"],
    ["NON_INR_SETTLEMENT", 422, "CURRENCY_UNSUPPORTED_ERROR"],
    ["CREDIT_SHORTFALL", 409, "CREDIT_SHORTFALL_ERROR"],
    ["DISCOUNT_CURRENCY_MISMATCH", 400, "DISCOUNT_CURRENCY_MISMATCH_ERROR"],
  ];

  it.each(cases)("%s → %i %s", async (code, httpStatus, errorType) => {
    handleCheckout.mockRejectedValue(
      Object.assign(new Error(`internal detail for ${code}`), {
        code,
        httpStatus,
      }),
    );

    const res = await POST(checkoutRequest());
    const body = await res.json();

    expect(res.status).toBe(httpStatus);
    expect(body.errorType).toBe(errorType);
    // The registered userMessage replaces the thrown (internal) message.
    expect(body.error).not.toContain("internal detail");
    const context = soleCaptureContext();
    expect(context.level).toBe("info");
    expect(context.tags?.expected).toBe("true");
  });

  // #1744 row 4 — the credit-limit refusal has no registry userMessage: the
  // site's rupee sentence must reach the caller unchanged, still 402 + expected.
  it("ORG_CREDIT_LIMIT_REACHED passes the rupee-formatted sentence through", async () => {
    handleCheckout.mockRejectedValue(
      Object.assign(
        new Error(
          "This booking would take the organisation past its invoice credit limit of ₹50,000 (₹49,999 already outstanding). Outstanding invoices must be paid before new bookings.",
        ),
        { code: "ORG_CREDIT_LIMIT_REACHED", httpStatus: 402 },
      ),
    );

    const res = await POST(checkoutRequest());
    const body = await res.json();

    expect(res.status).toBe(402);
    expect(body.errorType).toBe("ORG_CREDIT_LIMIT_REACHED_ERROR");
    expect(body.error).toContain("₹50,000");
    expect(body.error).not.toMatch(/paise/i);
    const context = soleCaptureContext();
    expect(context.level).toBe("info");
    expect(context.tags?.expected).toBe("true");
  });
});

// #1583 C-P1-04 — two concurrent same-key checkouts: the loser's Payment
// create dies on the clientIdempotencyKey unique. The route has always had a
// replay branch for that P2002, but handleCheckout rewrapped the Prisma error
// into a generic one so the branch never fired and the loser answered 500.
describe("a same-key P2002 out of handleCheckout replays the winner", () => {
  it("the loser of two same-key requests answers the winner's response instead of a 500", async () => {
    const KEY = "same-key-both-tabs";
    const winnerBody = { success: true, paymentId: "pay_w" };
    // Request A wins the unique; request B's create dies on it.
    handleCheckout.mockResolvedValueOnce(winnerBody).mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["userId", "clientIdempotencyKey"] },
      }),
    );
    (replayByIdempotencyKey as Mock)
      .mockResolvedValueOnce(null) // A's fast path: nothing recorded yet
      .mockResolvedValueOnce(null) // B's fast path: A has not committed yet
      .mockResolvedValueOnce(NextResponse.json(winnerBody)); // B's catch

    const [winner, loser] = await Promise.all([
      POST(checkoutRequest({ clientIdempotencyKey: KEY, shownTotalPaise: 7 })),
      POST(checkoutRequest({ clientIdempotencyKey: KEY, shownTotalPaise: 7 })),
    ]);

    expect(winner.status).toBe(200);
    expect(loser.status).toBe(200);
    expect(await loser.json()).toEqual(winnerBody);
    // Every replay lookup — both fast paths and the loser's catch — is keyed
    // by the one key both tabs sent, never a server-minted one, and is held to the total both showed.
    expect(replayByIdempotencyKey).toHaveBeenCalledTimes(3);
    for (const call of (replayByIdempotencyKey as Mock).mock.calls) {
      expect(call.slice(0, 4)).toEqual(["user_1", KEY, "fp", 7]);
    }
  });
});

describe("a class checkout under a key it has used before", () => {
  const KEY = "class-retry-key";
  const retry = (classSessionsShown: number[]) =>
    POST(
      checkoutRequest({
        appointmentType: "CLASS",
        eventId: "class-1",
        classSessionsShown,
        clientIdempotencyKey: KEY,
      }),
    );

  it("is answered with its own order for the same sessions, and checkout is not run again", async () => {
    const firstAttempt = {
      success: true,
      reused: true,
      orderId: "order_class",
      message: "Resuming your in-progress checkout.",
    };
    (replayByIdempotencyKey as Mock).mockResolvedValueOnce(
      NextResponse.json(firstAttempt),
    );

    // The page still shows sessions 2 and 4; what is on sale now is never read.
    const res = await retry([2, 4]);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(firstAttempt);
    expect(handleCheckout).not.toHaveBeenCalled();
  });

  it("is checked out afresh under a new key when it shows other sessions, never replayed", async () => {
    (replayByIdempotencyKey as Mock).mockResolvedValueOnce({
      newAttempt: "inputs_changed",
      lastTotalPaise: 50_000,
      paymentId: "pay_1",
      paymentIntent: "order_1",
    });
    handleCheckout.mockResolvedValueOnce({ success: true, orderId: "new" });

    const res = await retry([3, 4]);

    expect(res.status).toBe(200);
    expect(handleCheckout).toHaveBeenCalledTimes(1);
    const [attempt] = handleCheckout.mock.calls[0];
    expect(attempt.classSessionsShown).toEqual([3, 4]);
    expect(attempt.clientIdempotencyKey).not.toBe(KEY);
  });
});

describe("a back-office account never buys", () => {
  const buyAs = (role: string) => {
    vi.mocked(requireApiAuth, {
      partial: true,
      deep: true,
    }).mockResolvedValueOnce({ session: { user: { id: "user_1", role } } });
    return POST(checkoutRequest());
  };

  it.each(["STAFF", "ADMIN"])(
    "refuses a %s account before the key is looked up or anything is priced",
    async (role) => {
      const res = await buyAs(role);

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body).toMatchObject({
        code: "PERSONAL_ACCOUNT_REQUIRED",
        yourCardWasNotCharged: true,
      });
      // The buyer reads what happened and what to do next.
      expect(
        getErrorToast(body.errorType, body.error, body.code).description,
      ).toBe(
        "Back-office accounts can't book. Sign in with a personal account to book. You have not been charged.",
      );
      expect(replayByIdempotencyKey).not.toHaveBeenCalled();
      expect(handleCheckout).not.toHaveBeenCalled();
    },
  );

  it("lets a personal account through", async () => {
    handleCheckout.mockResolvedValueOnce({ success: true, orderId: "new" });
    expect((await buyAs("USER")).status).toBe(200);
  });
});

describe("a key sent again for a new attempt", () => {
  const reused = (body: Record<string, unknown> = {}) => {
    (replayByIdempotencyKey as Mock).mockResolvedValueOnce({
      newAttempt: "inputs_changed",
      lastTotalPaise: 180_000,
      paymentId: "pay_1",
      paymentIntent: "order_1",
    });
    handleCheckout.mockResolvedValueOnce({ success: true, orderId: "new" });
    return POST(checkoutRequest(body));
  };

  it.each([
    ["the total its page shows now", { shownTotalPaise: 200_000 }, 200_000],
    ["the last total this key was charged at, when it names none", {}, 180_000],
  ])("is held to %s", async (_what, body, ceiling) => {
    await reused(body);
    const [attempt] = handleCheckout.mock.calls.at(-1) ?? [];
    expect(attempt.shownTotalPaise).toBe(ceiling);
  });

  it("first releases the seat an attempt that died before its order still holds, so a full event sells it back", async () => {
    (replayByIdempotencyKey as Mock).mockResolvedValueOnce({
      newAttempt: "order_never_created",
      lastTotalPaise: 180_000,
      paymentId: "pay_dead",
      paymentIntent: "premint_dead",
    });
    handleCheckout.mockImplementationOnce(async (attempt) => {
      // The seat's row is written again in place, so the page's key keeps naming it.
      expect(attempt.clientIdempotencyKey).toBe("key-1");
      expect(releaseSupersededHolds).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentIds: ["pay_dead"],
          paymentIntents: ["premint_dead"],
          userId: "user_1",
        }),
      );
      return { success: true, orderId: "new" };
    });

    expect((await POST(checkoutRequest())).status).toBe(200);
    expect(releaseSupersededHolds).toHaveBeenCalledTimes(1);
  });

  it("releases nothing when only the inputs changed", async () => {
    await reused();
    expect(releaseSupersededHolds).not.toHaveBeenCalled();
  });

  it("leaves one log line and no Sentry event", async () => {
    vi.mocked(console.warn).mockClear();
    await reused();
    const lines = vi
      .mocked(console.warn)
      .mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(lines).toEqual([
      {
        event: "checkout_key_reused_for_new_attempt",
        reason: "inputs_changed",
        timestamp: expect.any(String),
      },
    ]);
    expect(captureException).not.toHaveBeenCalled();
  });
});

it("a schema refusal out of handleCheckout answers 400 naming the field", async () => {
  handleCheckout.mockRejectedValue(
    new ZodError([
      {
        code: "invalid_type",
        expected: "string",
        input: undefined,
        path: ["consumerStateCode"],
        message: "Select your billing state.",
      },
    ]),
  );
  const res = await POST(checkoutRequest());
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({
    error: "Select your billing state.",
    field: "consumerStateCode",
  });
});

describe("one log line per refused checkout", () => {
  const asked = {
    appointmentType: "CONSULTATION",
    planId: "plan_1",
    startsAt: "2027-01-10T04:30:00.000Z",
  };
  const logged = () =>
    vi
      .mocked(console.warn)
      .mock.calls.flatMap(([line]) =>
        typeof line === "string" && line.includes("checkout_refused")
          ? [JSON.parse(line)]
          : [],
      );

  it("names the code, the plan and the time, and nobody", async () => {
    handleCheckout.mockRejectedValueOnce(new SlotTakenError());
    const taken = await POST(checkoutRequest({ ...asked, notes: "Private" }));
    expect(taken.status).toBe(409);
    handleCheckout.mockRejectedValueOnce(
      new BookingRuleError("PLAN_CLIENTS_FULL", "Full"),
    );
    await POST(checkoutRequest({ ...asked, startsAt: undefined }));
    const line = {
      event: "checkout_refused",
      status: 409,
      appointmentType: "CONSULTATION",
      planId: "plan_1",
      timestamp: expect.any(String),
    };
    expect(logged()).toEqual([
      { ...line, code: "SLOT_TAKEN", startsAt: asked.startsAt },
      { ...line, code: "PLAN_CLIENTS_FULL" },
    ]);
  });

  it("is not written for a checkout that goes through or is malformed", async () => {
    handleCheckout.mockResolvedValueOnce({ success: true });
    await POST(checkoutRequest(asked));
    await POST(checkoutRequest({ ...asked, clientIdempotencyKey: "" }));
    expect(logged()).toEqual([]);
  });
});
