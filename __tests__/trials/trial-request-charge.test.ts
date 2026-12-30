/**
 * @vitest-environment node
 */

/**
 * The buyer picks the trial time at request. A paid trial holds it and the
 * order is minted against the appointment holding it after the commit; a free
 * trial is confirmed in the same transaction and mints nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const createIntent = vi.hoisted(() =>
  vi.fn(async function () {
    return {
      paymentIntentId: "order_1",
      paymentId: "pay_1",
      checkoutUrl: "order_1",
    };
  }),
);
vi.mock("../../lib/payments/operations/approval-payment", () => ({
  createApprovalPaymentIntent: (...a: unknown[]) => createIntent(...(a as [])),
}));
vi.mock("../../lib/trials/pay-link", () => ({
  persistTrialPayLink: vi.fn(async () => "/checkout/pay/pay_1"),
}));
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({
    session: {
      user: { id: "u-buyer", role: "LEARNER", learnerProfileId: "cp-b" },
    },
  }),
}));
const prepared = vi.hoisted(() => ({
  bells: [],
  emails: { prepared: {}, screened: [] },
}));
const prepareNotices = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => prepared),
);
const stageNotices = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {
      bells: [],
      emails: [],
    };
  }),
);
vi.mock("../../lib/trials/schedule-notices", () => ({
  prepareTrialScheduledNotices: (...a: unknown[]) => prepareNotices(...a),
  stageTrialScheduledNotices: (...a: unknown[]) => stageNotices(...a),
}));
vi.mock("../../lib/novu/stage-then-attempt", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks")>(
      "../fixtures/trial-request-mocks",
    )
  ).flushNotificationsModule(),
);
vi.mock("../../utils/appointmentlock", async () =>
  (
    await vi.importActual<typeof import("../fixtures/trial-request-mocks")>(
      "../fixtures/trial-request-mocks",
    )
  ).requestCapLockModule(),
);
const release = vi.hoisted(() => vi.fn(async () => undefined));
const lockPick = vi.hoisted(() => vi.fn(async () => release));
const bookTrial = vi.hoisted(() =>
  vi.fn(async function (_tx: unknown, args: { paid: boolean }) {
    return {
      id: "trial-1",
      status: args.paid ? "AWAITING_PAYMENT" : "SCHEDULED",
      appointmentId: "apt-1",
      learnerProfile: { user: { name: "B" } },
      expertProfile: { user: { id: "u-expert", name: "E" } },
    };
  }),
);
class MockTrialDailyLimitError extends Error {
  constructor(readonly retryAt: Date) {
    super("You've reached today's trial request limit.");
  }
}
class MockFreeTrialLimitError extends Error {
  constructor(readonly againAt: Date) {
    super("limit");
  }
}
vi.mock("../../lib/trials/book-trial", () => ({
  lockTrialPick: (...a: unknown[]) => lockPick(...(a as [])),
  lockTrialPickInTx: vi.fn(async () => undefined),
  bookTrialInTx: (...a: unknown[]) =>
    bookTrial(...(a as [unknown, { paid: boolean }])),
  TrialTimeRefusedError: class extends Error {},
  TrialPairHeldError: class extends Error {},
  get TrialDailyLimitError() {
    return MockTrialDailyLimitError;
  },
  get FreeTrialLimitError() {
    return MockFreeTrialLimitError;
  },
}));

const plan = vi.hoisted(() => ({
  trialPricePaise: 0,
  isAcceptingRequests: true,
}));
/** The buyer's ACTIVE learner membership in the tagged organisation, as each read finds it. */
const sponsor = vi.hoisted(() => ({ learnerMembership: true }));
const membershipFindFirst = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) =>
    sponsor.learnerMembership ? { id: "m-1" } : null,
  ),
);
const queryRaw = vi.hoisted(() =>
  vi.fn(async (_statement: unknown): Promise<unknown> => []),
);
const executeRaw = vi.hoisted(() =>
  vi.fn(async (..._statement: unknown[]) => 0),
);
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    trial: { findFirst: vi.fn(async () => null) },
    orgMembership: {
      findFirst: (...a: unknown[]) => membershipFindFirst(...a),
    },
    expertProfile: { findUnique: vi.fn(async () => null) },
    mentorshipPlan: {
      findUnique: vi.fn(async function () {
        return {
          id: "plan-1",
          title: "Mentorship",
          expertProfileId: "cp-e",
          trialEnabled: true,
          trialDurationMinutes: 30,
          trialPricePaise: plan.trialPricePaise,
          visibility: "PUBLIC",
          organizationId: null,
          archivedAt: null,
          expertProfile: {
            isAcceptingRequests: plan.isAcceptingRequests,
            verificationStatus: "VERIFIED",
            deletedAt: null,
            maxOpenRequests: null,
            user: { id: "u-expert", name: "E" },
          },
        };
      }),
    },
    learnerProfile: {
      findUnique: vi.fn(async function () {
        return {
          user: { id: "u-buyer", name: "B", image: null },
        };
      }),
    },
    // The locks, the standing read under a share lock and the membership re-read.
    $transaction: vi.fn(async (fn: (t: unknown) => unknown) =>
      fn({
        $queryRaw: (statement: unknown) => queryRaw(statement),
        $executeRaw: (...a: unknown[]) => executeRaw(...a),
        orgMembership: {
          findFirst: (...a: unknown[]) => membershipFindFirst(...a),
        },
      }),
    ),
  },
}));

/** The arguments each lead check and cap count received, in order. */
const mockLeadCalls: unknown[][] = vi.hoisted(() => []);
const mockCapCalls: unknown[][] = vi.hoisted(() => []);
vi.mock("../../lib/booking/lead-time", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/booking/lead-time")
  >("../../lib/booking/lead-time");
  return {
    ...actual,
    assertRequestLeadFits: (
      ...a: Parameters<typeof actual.assertRequestLeadFits>
    ) => {
      mockLeadCalls.push(a);
      return actual.assertRequestLeadFits(...a);
    },
  };
});
vi.mock("../../lib/booking/request-caps", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/booking/request-caps")
  >("../../lib/booking/request-caps");
  return {
    ...actual,
    capacityRefusal: (...a: Parameters<typeof actual.capacityRefusal>) => {
      mockCapCalls.push(a);
      return actual.capacityRefusal(...a);
    },
  };
});

import { NextRequest } from "next/server";
import { POST } from "../../app/api/trials/route";
import { freezeDateAt } from "../fixtures/frozen-date";
import { closingAccountRead } from "../fixtures/closing-account";
import { isOrganisationRowLock } from "../fixtures/organisation-row-lock";

const DAY_MS = 86_400_000;
const start = new Date(
  Math.ceil((Date.now() + 3 * DAY_MS) / 3_600_000) * 3_600_000,
);
const slot = (minutes = 30) => ({
  startsAt: start.toISOString(),
  endsAt: new Date(start.getTime() + minutes * 60_000).toISOString(),
});
const post = (body: Record<string, unknown> = {}) =>
  POST(
    new NextRequest("http://localhost/api/trials", {
      method: "POST",
      body: JSON.stringify({
        learnerProfileId: "cp-b",
        expertProfileId: "cp-e",
        mentorshipPlanId: "plan-1",
        slot: slot(),
        ...body,
      }),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  plan.isAcceptingRequests = true;
  sponsor.learnerMembership = true;
});

it("a paused expert takes no paid trial request: 409 NOT_ACCEPTING_BOOKINGS, nothing written", async () => {
  plan.isAcceptingRequests = false;
  plan.trialPricePaise = 50_000;
  const res = await post();
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("NOT_ACCEPTING_BOOKINGS");
  expect(bookTrial).not.toHaveBeenCalled();
  expect(createIntent).not.toHaveBeenCalled();
});

it("a learner whose account is being erased gets no trial: 409 ACCOUNT_CLOSING, nothing written or minted", async () => {
  plan.trialPricePaise = 50_000;
  queryRaw.mockImplementation(closingAccountRead());
  const res = await post();
  queryRaw.mockImplementation(async () => []);
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("ACCOUNT_CLOSING");
  expect(bookTrial).not.toHaveBeenCalled();
  expect(createIntent).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});

it("a request with no picked time is refused before anything is read or locked", async () => {
  const res = await post({ slot: undefined });
  expect(res.status).toBe(400);
  expect(lockPick).not.toHaveBeenCalled();
});

it("a window that is not the trial's length answers 400 WINDOW_DURATION_MISMATCH", async () => {
  plan.trialPricePaise = 0;
  const res = await post({ slot: slot(60) });
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe("WINDOW_DURATION_MISMATCH");
  expect(bookTrial).not.toHaveBeenCalled();
});

it("a learner past the month's free trials is told when they can book again and that buying resets it: 409", async () => {
  const againAt = new Date("2027-01-07T20:00:00Z");
  bookTrial.mockRejectedValueOnce(new MockFreeTrialLimitError(againAt));
  const res = await post();
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "FREE_TRIAL_LIMIT",
    error: expect.stringMatching(/after 8 Jan 2027, or as soon as you've paid/),
    retryAt: againAt.toISOString(),
  });
  expect(release).toHaveBeenCalledTimes(1);
});

it("a learner past today's trial limit is told so, and when to try again: 429, nothing minted", async () => {
  plan.trialPricePaise = 50_000;
  const retryAt = new Date(Date.now() + 90 * 60_000);
  bookTrial.mockRejectedValueOnce(new MockTrialDailyLimitError(retryAt));
  const res = await post();
  expect(res.status).toBe(429);
  expect(await res.json()).toMatchObject({
    error: "You've reached today's trial request limit.",
    code: "RATE_LIMITED",
    retryAt: retryAt.toISOString(),
  });
  expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(5390);
  expect(Number(res.headers.get("Retry-After"))).toBeLessThanOrEqual(5400);
  expect(createIntent).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});

it("the daily limit has one mechanism: the request limiter pair is gone", async () => {
  const { readFileSync } = await vi.importActual<typeof import("fs")>("fs");
  const read = (rel: string) => readFileSync(`${process.cwd()}/${rel}`, "utf8");
  expect(read("app/api/trials/route.ts")).not.toContain("lib/rate-limit");
  expect(read("lib/rate-limit.ts")).not.toContain("rl:trial-request");
});

it("a paid pick inside the unpaid lead time answers 409 REQUEST_TOO_SOON", async () => {
  plan.trialPricePaise = 50_000;
  const soon = new Date(Date.now() + 60 * 60_000);
  const res = await post({
    slot: {
      startsAt: soon.toISOString(),
      endsAt: new Date(soon.getTime() + 30 * 60_000).toISOString(),
    },
  });
  expect(res.status).toBe(409);
  expect((await res.json()).code).toBe("REQUEST_TOO_SOON");
  expect(lockPick).not.toHaveBeenCalled();
});

it("a paid trial holds the picked time and mints the order against its appointment", async () => {
  plan.trialPricePaise = 50_000;
  const res = await post();
  expect(res.status).toBe(201);
  expect(bookTrial).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      paid: true,
      startsAt: start,
      endsAt: new Date(start.getTime() + 30 * 60_000),
    }),
  );
  expect(createIntent).toHaveBeenCalledWith(
    expect.objectContaining({ trialId: "trial-1", appointmentId: "apt-1" }),
  );
  expect(prepareNotices).not.toHaveBeenCalled();
  expect(stageNotices).not.toHaveBeenCalled();
  expect((await res.json()).checkoutUrl).toBe("/checkout/plans/trial/trial-1");
  expect(release).toHaveBeenCalledTimes(1);
});

it("a free trial is confirmed with the request: notices staged, nothing minted", async () => {
  plan.trialPricePaise = 0;
  const res = await post();
  expect(res.status).toBe(201);
  expect(bookTrial).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ paid: false }),
  );
  expect(prepareNotices).toHaveBeenCalledWith(
    expect.objectContaining({ startsAt: start }),
  );
  expect(stageNotices).toHaveBeenCalledWith(
    expect.anything(),
    "trial-1",
    prepared,
  );
  expect(createIntent).not.toHaveBeenCalled();
  expect((await res.json()).data.status).toBe("SCHEDULED");
});

it("a busy learner key answers its retryable 409, not a 500", async () => {
  // The mock's classes take a message, unlike the real ones.
  const { LearnerBookingBusyError } =
    (await import("../../utils/appointmentlock")) as unknown as {
      LearnerBookingBusyError: new (message: string) => Error;
    };
  lockPick.mockRejectedValueOnce(new LearnerBookingBusyError("busy"));
  const res = await post();
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "LEARNER_BOOKING_BUSY",
    retryAfter: 30,
  });
  expect(bookTrial).not.toHaveBeenCalled();
});

it("a cap lease lost before the write answers the cap's busy 409, nothing booked", async () => {
  const locks = await import("../../utils/appointmentlock");
  vi.mocked(locks.renewRequestCap).mockRejectedValueOnce(
    new locks.RequestCapBusyError(),
  );
  const res = await post();
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "REQUEST_CAP_BUSY",
    retryAfter: 5,
  });
  expect(bookTrial).not.toHaveBeenCalled();
});

// Nothing accepts or declines a trial: its PATCH takes only COMPLETED, CONVERTED and CANCELLED.
it("the trial PATCH has no accept or decline door", async () => {
  const route = (await vi.importActual<typeof import("fs")>("fs")).readFileSync(
    `${process.cwd()}/app/api/trials/[trialId]/route.ts`,
    "utf8",
  );
  expect(route).not.toContain("TRIAL_UNPAID");
  expect(route).not.toContain("REJECTED");
  expect(route).not.toContain("createApprovalPaymentIntent");
});

it("a paid trial's cap count reads the open requests at the time its lead was decided", async () => {
  mockLeadCalls.length = 0;
  mockCapCalls.length = 0;
  plan.trialPricePaise = 50_000;

  const res = await post();

  expect(res.status).toBe(201);
  // The early check, then the one inside the transaction.
  expect(mockLeadCalls).toHaveLength(2);
  const decidedAt = mockLeadCalls[1][2];
  expect(decidedAt).toBeInstanceOf(Date);
  expect(mockCapCalls).toHaveLength(1);
  expect(mockCapCalls[0][2]).toBe(decidedAt);
});

it("a paid trial's pay deadline is derived from the time its lead was decided", async () => {
  mockLeadCalls.length = 0;
  plan.trialPricePaise = 50_000;

  const res = await post();

  expect(res.status).toBe(201);
  const decidedAt = mockLeadCalls[1][2];
  expect(decidedAt).toBeInstanceOf(Date);
  expect((bookTrial.mock.calls[0][1] as { now?: Date }).now).toBe(decidedAt);
});

describe("a trial tagged with an organisation", () => {
  const LEAD_EDGE_MS = start.getTime() - 2 * 3_600_000;

  /** Runs `onGranted` when the organisation's row lock is granted, as a wait behind a settings save ends. */
  function whenOrganisationRowIsGranted(onGranted: () => void) {
    executeRaw.mockImplementation(async (...statement: unknown[]) => {
      if (isOrganisationRowLock(statement, "org-1")) onGranted();
      return 0;
    });
  }

  afterEach(() => {
    executeRaw.mockImplementation(async () => 0);
    vi.useRealTimers();
  });

  it("a paid trial that waits for its organisation's row past the lead is refused as too soon: nothing booked, no order minted", async () => {
    plan.trialPricePaise = 50_000;
    freezeDateAt(new Date(LEAD_EDGE_MS - 1_000).toISOString());
    // The settings save holding the row commits two seconds later.
    whenOrganisationRowIsGranted(() => vi.setSystemTime(LEAD_EDGE_MS + 1_000));

    const res = await post({ organizationId: "org-1" });

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("REQUEST_TOO_SOON");
    expect(bookTrial).not.toHaveBeenCalled();
    expect(createIntent).not.toHaveBeenCalled();
  });

  it("a learner membership that ended while the trial waited for the organisation's row tags nothing: 403, nothing booked", async () => {
    plan.trialPricePaise = 50_000;
    whenOrganisationRowIsGranted(() => {
      sponsor.learnerMembership = false;
    });

    const res = await post({ organizationId: "org-1" });

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("ORG_LEARNER_REQUIRED");
    expect(bookTrial).not.toHaveBeenCalled();
    expect(createIntent).not.toHaveBeenCalled();
  });

  it("a trial whose membership is unchanged is booked with the organisation", async () => {
    plan.trialPricePaise = 50_000;

    const res = await post({ organizationId: "org-1" });

    expect(res.status).toBe(201);
    expect(bookTrial).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: "org-1" }),
    );
  });

  it("a trial tagged with no organisation locks no organisation row", async () => {
    plan.trialPricePaise = 50_000;

    const res = await post();

    expect(res.status).toBe(201);
    expect(
      executeRaw.mock.calls.some(([pieces]) =>
        (pieces as string[]).join("").includes("organizations"),
      ),
    ).toBe(false);
  });
});
