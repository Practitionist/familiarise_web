/**
 * @vitest-environment node
 */

// Invariant: a plan checkout is refused for a full expert before any gateway
// order exists, the commit re-checks under the same per-expert lock, and two
// buyers of one expert serialise from the check through the commit.

import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import "../booking-algorithm/setup";
import {
  buildCheckoutInput,
  buyerRow,
  mintOrder,
  mockCreatePaymentIntent as createPaymentIntent,
  silenceConsole,
} from "./repro/checkout-harness/mocks/setup";

vi.mock("../../lib/payments/checkout/mentorship-demand", async () => ({
  ...(await vi.importActual<
    typeof import("../../lib/payments/checkout/mentorship-demand")
  >("../../lib/payments/checkout/mentorship-demand")),
  assertMentorshipDemandRoom: vi.fn(),
  acceptRoomOnResume: vi.fn(),
}));

import { handleCheckout } from "../../lib/payments/checkout";
import {
  acceptRoomOnResume,
  assertMentorshipDemandRoom,
} from "../../lib/payments/checkout/mentorship-demand";
import { calls, resetDouble } from "./repro/checkout-harness/setup";
import { lockRequestCap, unlockRequestCap } from "../../utils/appointmentlock";

const demandRoom = assertMentorshipDemandRoom as Mock;
const ALL_FIT = { fits: 12, needed: 12, weeks: 4 };
const START = new Date(Date.now() + 9 * 24 * 3600_000);
const plan = {
  id: "plan-1",
  pricePaise: 300_000,
  priceCurrency: "INR",
  sessionsPerWeek: 3,
  sessionDurationInHours: 1,
  totalSessions: 12,
  durationInMonths: 1,
  durationInWeeks: null,
  archivedAt: null,
  visibility: "PUBLIC",
  status: "PUBLISHED",
  organizationId: null,
  expertProfileId: "cons-profile",
  expertProfile: {
    id: "cons-profile",
    userId: "cons-user",
    deletedAt: null,
    verificationStatus: "VERIFIED",
    isAcceptingRequests: true,
    user: { id: "cons-user", timezone: "Asia/Kolkata" },
  },
};
const refusal = (code: string) =>
  Object.assign(new Error(`refused: ${code}`), { httpStatus: 409, code });
/** The rows a mentorship checkout reads on the in-memory double. */
const rows = {
  "user.findUnique": () => buyerRow(),
  "mentorshipPlan.findUnique": () => plan,
  "cancellationPolicy.findUnique": () => ({ id: "platform-policy" }),
};
const checkout = (userId = "buyer") =>
  handleCheckout(
    buildCheckoutInput({
      appointmentType: "MENTORSHIP",
      schedulingPeriodStartsAt: START.toISOString(),
    }),
    userId,
  ).then(
    () => null,
    (caught: unknown) => caught,
  );

beforeEach(() => {
  mintOrder("order_1");
  demandRoom.mockReset().mockResolvedValue(ALL_FIT);
  resetDouble(rows);
  silenceConsole();
});
afterEach(() => vi.restoreAllMocks());

const REFUSALS = [
  "PLAN_CLIENTS_FULL",
  "ROOM_UNCONFIRMED",
  "PLAN_START_MOVED",
  "EXPERT_NO_FREE_TIME",
];
it.each(REFUSALS)(
  "a %s refusal reaches the buyer before any gateway order",
  async (code) => {
    demandRoom.mockRejectedValueOnce(refusal(code));
    expect(await checkout()).toMatchObject({ httpStatus: 409, code });
    expect(createPaymentIntent).not.toHaveBeenCalled();
    expect(demandRoom).toHaveBeenCalledTimes(1);
  },
);

it.each(REFUSALS)(
  "the commit still answers %s when the room went after the pre-check, and tombstones the order",
  async (code) => {
    demandRoom
      .mockResolvedValueOnce(ALL_FIT)
      .mockRejectedValueOnce(refusal(code));
    expect(await checkout()).toMatchObject({ code });
    expect(createPaymentIntent).toHaveBeenCalledTimes(1);
    expect(demandRoom).toHaveBeenCalledTimes(2);
    expect(calls.some((c) => c.path === "mentorship.create")).toBe(false);
    expect(calls.find((c) => c.path === "payment.create")?.args).toMatchObject({
      data: { paymentIntent: "order_1", paymentStatus: "EXPIRED" },
    });
  },
);

it("an open order resumes only while its own start and count still stand, and is never replaced by that check", async () => {
  expect(await checkout()).toBeNull();
  const written = (path: string) =>
    (calls.find((c) => c.path === path)?.args as { data: object }).data;
  const order = written("payment.create");
  const hold = written("mentorship.create");
  createPaymentIntent.mockClear();
  demandRoom.mockReset();
  const judged = vi.mocked(acceptRoomOnResume);
  judged.mockRejectedValueOnce(refusal("PLAN_START_MOVED"));
  resetDouble({
    ...rows,
    "payment.findMany": () => [
      {
        ...order,
        id: "pay-open",
        appointment: {
          mentorship: {
            id: "sub-open",
            renewedFromMentorshipId: null,
            ...hold,
            mentorshipPlanId: "plan-1",
            createdAt: new Date(),
          },
          occurrences: [],
          participants: [],
        },
      },
    ],
  });
  expect(await checkout()).toMatchObject({ code: "PLAN_START_MOVED" });
  expect(calls.some((c) => c.path === "payment.updateManyAndReturn")).toBe(
    false,
  );
  // `checkout` resolves null when the sale is answered with an order.
  expect(await checkout()).toBeNull();
  expect(judged).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.objectContaining({
      mentorship: expect.objectContaining({ id: "sub-open" }),
    }),
  );
  expect(demandRoom).not.toHaveBeenCalled();
  expect(createPaymentIntent).not.toHaveBeenCalled();
});

it("a second buyer of the same expert is checked only after the first commits", async () => {
  // A one-holder request-cap key that waits, like the Redis lock.
  let holder: Promise<void> | null = null;
  let release: () => void = () => {};
  (lockRequestCap as Mock).mockImplementation(async () => {
    while (holder) await holder;
    holder = new Promise<void>((done) => {
      release = () => {
        holder = null;
        done();
      };
    });
    return { key: "request-cap:cons-profile" };
  });
  (unlockRequestCap as Mock).mockImplementation(async () => release());

  // One client slot left: the first committed hold fills it.
  let committedHolds = 0;
  let resumeFirstCommit: () => void = () => {};
  const firstCommitPaused = new Promise<void>((resume) => {
    resumeFirstCommit = resume;
  });
  const order: string[] = [];
  demandRoom.mockImplementation(async () => {
    order.push(`check:${committedHolds}`);
    if (committedHolds >= 1) throw refusal("PLAN_CLIENTS_FULL");
    return ALL_FIT;
  });
  resetDouble({
    ...rows,
    "mentorship.create": async (args) => {
      order.push("commit");
      if (committedHolds === 0) await firstCommitPaused;
      committedHolds += 1;
      return {
        id: `sub-${committedHolds}`,
        ...(args as { data: object }).data,
      };
    },
  });

  const first = checkout("buyer-1");
  const second = checkout("buyer-2");
  await new Promise((tick) => setTimeout(tick, 50));
  // The second buyer has not reached its check while the first holds the key.
  expect(order).toEqual(["check:0", "check:0", "commit"]);
  resumeFirstCommit();

  const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
  expect(secondOutcome).toMatchObject({ code: "PLAN_CLIENTS_FULL" });
  expect(order.slice(3)).toEqual(["check:1"]);
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  // The first buyer's checkout succeeded: `checkout` resolves null on success.
  expect(firstOutcome).toBeNull();
});

it("a pause flipped while the order is minted is refused by the commit, which tombstones the order", async () => {
  let paused = false;
  resetDouble({
    ...rows,
    "mentorshipPlan.findUnique": () =>
      paused
        ? {
            ...plan,
            expertProfile: {
              ...plan.expertProfile,
              isAcceptingRequests: false,
            },
          }
        : plan,
  });
  createPaymentIntent.mockImplementation(async () => {
    paused = true;
    return { id: "order_paused", client_secret: "s" };
  });
  expect(await checkout()).toMatchObject({
    httpStatus: 409,
    code: "NOT_ACCEPTING_BOOKINGS",
  });
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  expect(calls.some((c) => c.path === "mentorship.create")).toBe(false);
  expect(calls.find((c) => c.path === "payment.create")?.args).toMatchObject({
    data: { paymentIntent: "order_paused", paymentStatus: "EXPIRED" },
  });
});

/** The buyer's live mentorship to this plan, none of its 12 sessions scheduled. */
const liveMentorship = {
  sessionsTotal: 12,
  sessionsPerWeek: 3,
  sessionsRefunded: 0,
  schedulingPeriodStartsAt: START,
  schedulingTimezone: "Asia/Kolkata",
  planEndsAt: null,
  mentorshipPlan: {
    totalSessions: 12,
    sessionsPerWeek: 3,
    durationInMonths: 1,
  },
  appointment: { occurrences: [] },
};
/** Answers the double-buy read, one answer per call; other mentorship reads see nothing. */
const doubleBuyReads = (...answers: object[][]) => {
  const queue = [...answers];
  return (args: unknown) => {
    const where = (args as { where?: { requestedById?: string } }).where;
    return where?.requestedById ? (queue.shift() ?? []) : [];
  };
};

it("a buyer who already holds the plan with sessions left is refused before any gateway order", async () => {
  resetDouble({
    ...rows,
    "mentorship.findMany": doubleBuyReads([liveMentorship]),
  });
  expect(await checkout()).toMatchObject({
    httpStatus: 409,
    code: "MENTORSHIP_ALREADY_ACTIVE",
  });
  expect(createPaymentIntent).not.toHaveBeenCalled();
  expect(calls.some((c) => c.path === "payment.create")).toBe(false);
  expect(demandRoom).not.toHaveBeenCalled();
});

it("a plan bought after the pre-check is still refused by the commit, which tombstones the order", async () => {
  resetDouble({
    ...rows,
    "mentorship.findMany": doubleBuyReads([], [liveMentorship]),
  });
  expect(await checkout()).toMatchObject({
    httpStatus: 409,
    code: "MENTORSHIP_ALREADY_ACTIVE",
  });
  expect(createPaymentIntent).toHaveBeenCalledTimes(1);
  expect(calls.some((c) => c.path === "mentorship.create")).toBe(false);
  expect(calls.find((c) => c.path === "payment.create")?.args).toMatchObject({
    data: { paymentIntent: "order_1", paymentStatus: "EXPIRED" },
  });
  // A modelled refusal logs below error level.
  const recordLog = ["Failed to create payment record:", expect.anything()];
  expect(console.warn).toHaveBeenCalledWith(...recordLog);
  expect(console.error).not.toHaveBeenCalledWith(...recordLog);
});
