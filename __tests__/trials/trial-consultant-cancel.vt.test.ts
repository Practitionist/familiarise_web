/**
 * @vitest-environment node
 */

/**
 * The expert cancels a scheduled trial through trial DELETE: the learner is
 * refunded in full (the consultant tier, whatever the notice), the refund-owed
 * marker is stamped in the cancel commit under `trial-cancel:<trial>:<payment>`
 * with the amount the dialog showed, and a strike is recorded in the same
 * transaction. A free trial owes nothing but still records the strike. The
 * learner's own cancel records no strike. An operator who is not a party is
 * refused on DELETE and on every PATCH status. From 15 minutes before the start
 * nothing is cancelled, and the PATCH no longer cancels a scheduled trial.
 * A click made on an unpaid screen never cancels a trial that has since been paid.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const state = vi.hoisted(() => ({
  session: {
    id: "u-expert",
    role: "CONSULTANT",
    expertProfileId: "cp-1" as string | null,
    learnerProfileId: null as string | null,
  },
  trialStatus: "SCHEDULED",
  paid: true,
  window: "BEFORE" as "BEFORE" | "IN_PROGRESS" | "DELIVERED",
  /** Hours from now to the trial's session. */
  hoursAhead: 2,
}));
const calls: string[] = vi.hoisted(() => []);
const stampRefundOwed = vi.hoisted(() =>
  vi.fn(async () => {
    calls.push("stamp");
    return true;
  }),
);
const recordExpertStrike = vi.hoisted(() =>
  vi.fn(async () => {
    calls.push("strike");
    return true;
  }),
);
const refundCancelledTrial = await vi.hoisted(async () => {
  const { TrialRefundOutcome } = await import("../../lib/trials/cancellation");
  return vi.fn(
    async (args: {
      owed: { amountPaise: number | null } | null;
    }): Promise<TrialRefundOutcome | null> =>
      args.owed
        ? { refundPct: 100, amountRefundedPaise: args.owed.amountPaise ?? 0 }
        : null,
  );
});
const transitionTrial = vi.hoisted(() =>
  vi.fn(async () => {
    calls.push("cancel");
  }),
);
const expirePendingPaymentsInTx = vi.hoisted(() =>
  vi.fn(async () => {
    calls.push("expire");
    return { expired: 0, gatewayCancels: [] };
  }),
);
const cancelGatewayOrders = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: state.session } }),
  isPrivileged: (role: string) => role === "ADMIN" || role === "STAFF",
}));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: async () => null,
  eventMutationLimiter: {},
}));
vi.mock("../../lib/novu", () => ({
  notifyTrialCancelled: vi.fn(async () => []),
  notifyTrialCompleted: vi.fn(),
}));
vi.mock("../../lib/email/senders/booking", () => ({
  stageTrialLifecycleEmail: vi.fn(async () => []),
  prepareTrialLifecycleEmail: vi.fn(async () => null),
  prepareTrialScheduledEmail: vi.fn(),
}));
vi.mock("../../lib/novu/stage-then-attempt", () => ({
  flushNotificationsAfter: vi.fn(async () => undefined),
}));
vi.mock("../../lib/trials/refund-bell", () => ({
  stageTrialRefundedBell: vi.fn(async () => undefined),
}));
vi.mock("../../lib/booking/transitions", async () => ({
  ...(await vi.importActual<typeof import("../../lib/booking/transitions")>(
    "../../lib/booking/transitions",
  )),
  transitionTrial: (...a: unknown[]) => transitionTrial(...(a as [])),
}));
vi.mock("../../lib/booking/reschedule-decline", () => ({
  declineOpenReschedules: vi.fn(async () => {
    calls.push("decline-reschedules");
    return 0;
  }),
}));
vi.mock("../../lib/booking/pending-payment-expiry", () => ({
  expirePendingPaymentsInTx: (...a: unknown[]) =>
    expirePendingPaymentsInTx(...(a as [])),
  cancelGatewayOrders: (...a: unknown[]) => cancelGatewayOrders(...(a as [])),
}));
vi.mock("../../lib/booking/expert-reliability", () => ({
  recordExpertStrike: (...a: unknown[]) => recordExpertStrike(...(a as [])),
}));
vi.mock("../../lib/payments/operations/refund-owed", () => ({
  stampRefundOwed: (...a: unknown[]) => stampRefundOwed(...(a as [])),
  heldMarkerRefusal: vi.fn(),
  recordRefundNeedsSupport: vi.fn(),
}));
vi.mock("../../lib/booking/cancellation-scope", () => ({
  LIVE_SLOT_WHERE: { deletedAt: null },
  readCancelWindowState: async () => state.window,
  resolveBookingRefundContext: async () => ({
    policy: null,
    hoursUntilNextSession: state.hoursAhead,
    slotsTotal: 1,
    confirmedSlotsTotal: 1,
    sessionsRemaining: 1,
  }),
}));
vi.mock("../../lib/trials/cancellation", async () => {
  const actual = await vi.importActual<
    typeof import("../../lib/trials/cancellation")
  >("../../lib/trials/cancellation");
  return {
    ...actual,
    softCancelTrialAppointmentInTx: vi.fn(async () => {
      calls.push("tombstone");
      return 1;
    }),
    refundCancelledTrial: (...a: unknown[]) =>
      refundCancelledTrial(
        ...(a as [{ owed: { amountPaise: number | null } | null }]),
      ),
  };
});
vi.mock("../../utils/appointmentlock", () => ({
  withAppointmentLock: async (_id: string, fn: () => unknown) => fn(),
  lockSlotBatch: vi.fn(),
  unlockSlotBooking: vi.fn(),
  lockConsulteeBooking: vi.fn(),
  unlockConsulteeBooking: vi.fn(),
  BookingLockUnavailableError: class extends Error {},
  AppointmentBusyError: class extends Error {},
}));

const trialRow = vi.hoisted(() => () => ({
  id: "trial-1",
  status: state.trialStatus,
  learnerProfileId: "cee-1",
  expertProfileId: "cp-1",
  appointmentId: "apt-1",
  paymentId: state.paid ? "pay-1" : null,
  organizationId: null,
  mentorshipPlanId: "plan-1",
  expertProfile: { id: "cp-1", user: { id: "u-expert", name: "Expert" } },
  learnerProfile: { user: { id: "u-learner", name: "Learner" } },
  mentorshipPlan: { title: "Mentorship", trialPricePaise: 50_000 },
  appointment: null,
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    trial: { findUnique: vi.fn(async () => trialRow()) },
    payment: {
      findFirst: vi.fn(async () =>
        state.paid
          ? {
              id: "pay-1",
              amountPaise: 50_000,
              currency: "INR",
              paymentIntent: "order_1",
              refunds: [],
              disputes: [],
            }
          : null,
      ),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        trial: {
          findUniqueOrThrow: vi.fn(async function () {
            return {
              ...trialRow(),
              status: "CANCELLED",
            };
          }),
        },
        appointmentOccurrence: {
          findMany: vi.fn(async () => [{ id: "occ-1" }]),
        },
      }),
    ),
  },
}));

import { NextRequest } from "next/server";
import type { TrialRefundOutcome } from "../../lib/trials/cancellation";
import { readRefundQuoteChanged } from "../../lib/appointments/cancel-requote";
import { DELETE, PATCH } from "../../app/api/trials/[trialId]/route";
import { GET as previewGET } from "../../app/api/trials/[trialId]/cancel/preview/route";
import { CancelRefundPreviewSchema } from "../../schemas/appointments";
import {
  TrialCancelBodySchema,
  trialCancelRequest,
} from "../../schemas/trials";

const ctx = { params: Promise.resolve({ trialId: "trial-1" }) };
const del = (body: unknown = {}) =>
  DELETE(
    new NextRequest("http://localhost/api/trials/trial-1", {
      method: "DELETE",
      body: JSON.stringify(body),
    }),
    ctx,
  );

const asExpert = () => {
  state.session = {
    id: "u-expert",
    role: "CONSULTANT",
    expertProfileId: "cp-1",
    learnerProfileId: null,
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  asExpert();
  state.trialStatus = "SCHEDULED";
  state.paid = true;
  state.window = "BEFORE";
  state.hoursAhead = 2;
});

describe("the expert cancels a scheduled trial", () => {
  it("refunds the paid trial in full, stamps the marker and records a strike in the cancel commit", async () => {
    const res = await del({ confirmedRefundPaise: 50_000 });
    expect(res.status).toBe(200);
    expect(stampRefundOwed).toHaveBeenCalledWith(expect.anything(), {
      paymentId: "pay-1",
      amountPaise: 50_000,
      key: "trial-cancel:trial-1:pay-1",
      reason: expect.stringContaining("consultant-initiated"),
    });
    expect(recordExpertStrike).toHaveBeenCalledWith(expect.anything(), {
      expertProfileId: "cp-1",
      cause: "EXPERT_CANCEL",
      appointmentId: "apt-1",
      occurrenceIds: ["occ-1"],
      organizationId: null,
    });
    // One transaction: status, strike, reschedules, tombstone, marker.
    expect(calls).toEqual([
      "expire",
      "cancel",
      "strike",
      "decline-reschedules",
      "tombstone",
      "stamp",
    ]);
    expect((await res.json()).refund).toEqual({
      refundPct: 100,
      amountRefundedPaise: 50_000,
    });
  });

  it("a full refund even inside the learner's 0% tier: the consultant tier ignores notice", async () => {
    state.hoursAhead = 0.5;
    const res = await del({ confirmedRefundPaise: 50_000 });
    expect(res.status).toBe(200);
    expect(stampRefundOwed).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amountPaise: 50_000 }),
    );
  });

  it("refuses a stale confirmation with the current quote and commits nothing", async () => {
    const res = await del({ confirmedRefundPaise: 10_000 });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("REFUND_QUOTE_CHANGED");
    expect(body.quote.estimatedRefundPaise).toBe(50_000);
    expect(transitionTrial).not.toHaveBeenCalled();
    expect(recordExpertStrike).not.toHaveBeenCalled();
  });

  it("a free trial owes nothing but still records the strike", async () => {
    state.paid = false;
    const res = await del();
    expect(res.status).toBe(200);
    expect(stampRefundOwed).not.toHaveBeenCalled();
    expect(recordExpertStrike).toHaveBeenCalledTimes(1);
  });

  it("nothing is cancelled from 15 minutes before the start", async () => {
    state.window = "IN_PROGRESS";
    const res = await del({ confirmedRefundPaise: 50_000 });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("SESSION_IN_PROGRESS");
    expect(transitionTrial).not.toHaveBeenCalled();
  });
});

describe("the learner's refund bell", () => {
  const refundedBell = async () =>
    (
      (await import("../../lib/trials/refund-bell")) as unknown as {
        stageTrialRefundedBell: Mock;
      }
    ).stageTrialRefundedBell;

  it("is left to the refund itself when it settled inside the request", async () => {
    refundCancelledTrial.mockResolvedValueOnce({
      refundPct: 100,
      amountRefundedPaise: 50_000,
      rail: "GATEWAY",
    });

    await del({ confirmedRefundPaise: 50_000 });

    // `refund-processed` is staged by the settle; a second bell would repeat it.
    expect(refundedBell()).not.toHaveBeenCalled();
  });

  it("says the refund has started while it is still pending at the gateway", async () => {
    refundCancelledTrial.mockResolvedValueOnce({
      refundPct: 100,
      amountRefundedPaise: 50_000,
      rail: "GATEWAY",
      pending: true,
    });

    await del({ confirmedRefundPaise: 50_000 });

    expect(refundedBell()).toHaveBeenCalledTimes(1);
    expect(refundedBell().mock.calls[0][1]).toMatchObject({
      consulteeUserId: "u-learner",
      required: "REFUND_FROM_HOST_CANCEL",
      amountPaise: 50_000,
    });
  });
});

describe("the cancel notices commit with the cancel", () => {
  it("a staging failure rolls the cancel back instead of losing the notice", async () => {
    const { notifyTrialCancelled } =
      (await import("../../lib/novu")) as unknown as {
        notifyTrialCancelled: Mock;
      };
    notifyTrialCancelled.mockRejectedValueOnce(new Error("outbox down"));

    const res = await del({ confirmedRefundPaise: 50_000 });

    expect(res.status).toBe(500);
    expect(refundCancelledTrial).not.toHaveBeenCalled();
  });

  it("stages the notices on the cancel transaction", async () => {
    const { notifyTrialCancelled } =
      (await import("../../lib/novu")) as unknown as {
        notifyTrialCancelled: Mock;
      };
    await del({ confirmedRefundPaise: 50_000 });

    expect(notifyTrialCancelled.mock.calls[0][2]).toBe(
      "trial-cancelled:trial-1",
    );
    expect(notifyTrialCancelled.mock.calls[0][3]).toMatchObject({
      tx: expect.anything(),
      deferAttempt: true,
      required: { kind: "CANCELLED_BY_HOST", recipients: ["u-learner"] },
    });
  });

  it("the learner's own cancel emails the learner; the bell still skips them", async () => {
    const { notifyTrialCancelled } =
      (await import("../../lib/novu")) as unknown as {
        notifyTrialCancelled: Mock;
      };
    const { stageTrialLifecycleEmail } =
      (await import("../../lib/email/senders/booking")) as unknown as {
        stageTrialLifecycleEmail: Mock;
      };
    state.session = {
      id: "u-learner",
      role: "LEARNER",
      expertProfileId: null,
      learnerProfileId: "cee-1",
    };
    state.hoursAhead = 48;
    await del({ confirmedRefundPaise: 50_000 });

    expect(notifyTrialCancelled.mock.calls[0][0]).toEqual(["u-expert"]);
    const [, emailArgs] = stageTrialLifecycleEmail.mock.calls[0];
    expect([...emailArgs.userIds].sort()).toEqual(["u-expert", "u-learner"]);
    expect(emailArgs.attendeeUserIds).toEqual(["u-learner"]);
  });
});

describe("cancelling a held trial", () => {
  it("expires its pending payment on the cancel transaction, before the trial moves", async () => {
    state.trialStatus = "AWAITING_PAYMENT";
    state.paid = false;
    const cancels = [{ paymentIntent: "order_9", gateway: "RAZORPAY" }];
    expirePendingPaymentsInTx.mockImplementationOnce(async () => {
      calls.push("expire");
      return { expired: 1, gatewayCancels: cancels as never[] };
    });
    const res = await del();
    expect(res.status).toBe(200);
    const [expireTx, expireArgs] = expirePendingPaymentsInTx.mock
      .calls[0] as unknown as [unknown, { appointmentId: string }];
    expect(expireArgs.appointmentId).toBe("apt-1");
    expect(expireTx).toBe((transitionTrial.mock.calls[0] as unknown[])[0]);
    expect(calls.slice(0, 2)).toEqual(["expire", "cancel"]);
    expect(cancelGatewayOrders).toHaveBeenCalledWith(
      cancels,
      expect.objectContaining({ appointmentId: "apt-1" }),
    );
  });
});

describe("cancels that record no strike", () => {
  it("the learner's own cancel", async () => {
    state.session = {
      id: "u-learner",
      role: "LEARNER",
      expertProfileId: null,
      learnerProfileId: "cee-1",
    };
    state.hoursAhead = 48;
    const res = await del({ confirmedRefundPaise: 50_000 });
    expect(res.status).toBe(200);
    expect(recordExpertStrike).not.toHaveBeenCalled();
  });

  it("staff who bought the trial cancel as the learner", async () => {
    state.session = {
      id: "u-learner",
      role: "STAFF",
      expertProfileId: null,
      learnerProfileId: "cee-1",
    };
    state.hoursAhead = 48;
    const res = await del({ confirmedRefundPaise: 50_000 });
    expect(res.status).toBe(200);
    expect(recordExpertStrike).not.toHaveBeenCalled();
  });

  it("a trial still awaiting payment", async () => {
    state.trialStatus = "AWAITING_PAYMENT";
    state.paid = false;
    const res = await del();
    expect(res.status).toBe(200);
    expect(recordExpertStrike).not.toHaveBeenCalled();
  });
});

describe("one door for a scheduled trial", () => {
  it("PATCH CANCELLED on a scheduled trial answers 409 USE_CANCEL_ENDPOINT", async () => {
    const res = await PATCH(
      new NextRequest("http://localhost/api/trials/trial-1", {
        method: "PATCH",
        body: JSON.stringify({ status: "CANCELLED" }),
      }),
      ctx,
    );
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("USE_CANCEL_ENDPOINT");
    expect(transitionTrial).not.toHaveBeenCalled();
  });

  it("the trial map allows SCHEDULED → CANCELLED", async () => {
    const actual = await vi.importActual<
      typeof import("../../lib/booking/transitions")
    >("../../lib/booking/transitions");
    expect(actual.TRIAL_ALLOWED_FROM.CANCELLED).toContain("SCHEDULED");
  });
});

describe("an operator who is not a party", () => {
  const asOperator = (role: "ADMIN" | "STAFF") => {
    state.session = {
      id: "u-ops",
      role,
      expertProfileId: null,
      learnerProfileId: null,
    };
  };

  it.each(["ADMIN", "STAFF"] as const)(
    "%s is refused the trial cancel and nothing is refunded",
    async (role) => {
      asOperator(role);
      const res = await del({ confirmedRefundPaise: 50_000 });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("PLATFORM_CANCEL_DOOR_REQUIRED");
      expect(transitionTrial).not.toHaveBeenCalled();
      expect(stampRefundOwed).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["AWAITING_PAYMENT", "CANCELLED"],
    ["SCHEDULED", "COMPLETED"],
  ])("is refused moving a %s trial to %s", async (from, to) => {
    asOperator("STAFF");
    state.trialStatus = from;
    state.paid = false;
    const res = await PATCH(
      new NextRequest("http://localhost/api/trials/trial-1", {
        method: "PATCH",
        body: JSON.stringify({ status: to }),
      }),
      ctx,
    );
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("PLATFORM_CANCEL_DOOR_REQUIRED");
    expect(transitionTrial).not.toHaveBeenCalled();
  });
});

describe("the learner's click binds the paid state the dialog showed", () => {
  const asLearner = () => {
    state.session = {
      id: "u-learner",
      role: "LEARNER",
      expertProfileId: null,
      learnerProfileId: "cee-1",
    };
  };

  it("an unpaid screen whose payment has since landed is re-quoted, even at a ₹0 tier", async () => {
    asLearner();
    state.hoursAhead = 0.5;
    const res = await del({ confirmedRefundPaise: 0, expectedPaid: false });
    expect(res.status).toBe(409);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      code: "REFUND_QUOTE_CHANGED",
      error: expect.stringMatching(/payment just went through/i),
      quote: { estimatedRefundPaise: 0, paymentId: "pay-1" },
    });
    expect(readRefundQuoteChanged(body)).toEqual({
      code: "REFUND_QUOTE_CHANGED",
      refundPaise: 0,
      refundPct: 0,
      lessEarlierRefunds: false,
      creditRestoresInFull: false,
    });
    expect(transitionTrial).not.toHaveBeenCalled();
    expect(stampRefundOwed).not.toHaveBeenCalled();
    expect(refundCancelledTrial).not.toHaveBeenCalled();
  });

  it("an unpaid screen on a trial still unpaid cancels", async () => {
    asLearner();
    state.trialStatus = "AWAITING_PAYMENT";
    state.paid = false;
    const res = await del({ confirmedRefundPaise: 0, expectedPaid: false });
    expect(res.status).toBe(200);
    expect(calls).toContain("cancel");
    expect(stampRefundOwed).not.toHaveBeenCalled();
  });

  it("a paid screen echoes the preview's paid state and cancels on its quote as before", async () => {
    asLearner();
    state.hoursAhead = 48;
    const preview = CancelRefundPreviewSchema.parse(
      await (await previewGET(new Request("http://localhost"), ctx)).json(),
    );
    if (preview.paid === false) throw new Error("expected a paid quote");
    expect(preview.expectedPaid).toBe(true);
    const { body } = trialCancelRequest("trial-1", preview);
    expect(TrialCancelBodySchema.parse(body)).toEqual({
      confirmedRefundPaise: 50_000,
      expectedPaid: true,
    });
    const res = await del(body);
    expect(res.status).toBe(200);
    expect(stampRefundOwed).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ amountPaise: 50_000 }),
    );
  });
});

describe("the cancel body is validated", () => {
  it("a supplied body that fails the schema answers 400 and nothing moves", async () => {
    const res = await del({ confirmedRefundPaise: 0, expectedPaid: "false" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("VALIDATION_FAILED");
    expect(transitionTrial).not.toHaveBeenCalled();
    expect(stampRefundOwed).not.toHaveBeenCalled();
  });

  it("a bodyless DELETE still reads as an absent confirmation", async () => {
    state.trialStatus = "AWAITING_PAYMENT";
    state.paid = false;
    const res = await DELETE(
      new NextRequest("http://localhost/api/trials/trial-1", {
        method: "DELETE",
      }),
      ctx,
    );
    expect(res.status).toBe(200);
    expect(calls).toContain("cancel");
  });
});
