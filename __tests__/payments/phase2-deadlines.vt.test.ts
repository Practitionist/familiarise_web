/**
 * @vitest-environment node
 */

/**
 * #1446 — Phase 2 of `handlePaymentSuccess` runs in `after()`, on a warm
 * instance whose single Prisma connection (PG_POOL_MAX=1) is shared with the
 * next inbound request. A Novu trigger that hangs used to hold that instance
 * for 39 s while the chat-channel step waited for the connection and died at
 * the 3 s connect timeout.
 *
 * Both steps are now bounded, and the notifications are awaited before the
 * channel step begins. This pins the two properties that follow from that: a
 * hanging channel step cannot outlive its deadline (and leaves the stamp NULL,
 * which is the reconcile sweep's queue), and hanging Novu triggers cannot
 * delay the channel step past theirs.
 */

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from "vitest";
const withSerializableRetry = vi.hoisted(() =>
  vi.fn(async (fn: () => unknown) => fn()),
);
vi.mock("../../lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: vi.fn(async () => undefined),
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => withSerializableRetry(fn),
}));

vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

const CONSULTANT_USER = "consultant-user-1";
const CONSULTEE_USER = "user-1";
const START = new Date("2026-10-01T09:00:00.000Z");
const END = new Date("2026-10-01T10:00:00.000Z");

const consultationCreate = vi.hoisted(() => vi.fn());
const webhookAppointmentCreate = vi.hoisted(() => vi.fn());
const webhookTx = vi.hoisted(() => ({
  $executeRaw: vi.fn(async () => 0),
  $queryRaw: vi.fn(async () => [{ prior: "0" }]),
  payment: {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    count: vi.fn().mockResolvedValue(1),
  },
  consultationPlan: {
    findUnique: vi.fn(async function () {
      return {
        expertProfileId: "consultant-profile-1",
        expertProfile: { userId: "consultant-user-1" },
      };
    }),
  },
  consultation: {
    create: consultationCreate,
    updateMany: vi.fn(),
    findUnique: vi.fn(),
  },
  appointment: {
    create: webhookAppointmentCreate,
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  appointmentOccurrence: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
    update: vi.fn(),
  },
  // The capture recheck reads whether the payer is an expert too.
  expertProfile: { findUnique: vi.fn().mockResolvedValue(null) },
  appointmentParticipant: {
    createMany: vi.fn().mockResolvedValue({ count: 2 }),
    updateMany: vi.fn().mockResolvedValue({ count: 2 }),
    findMany: vi.fn().mockResolvedValue([]),
  },
  chatChannelDirtyMark: { createMany: vi.fn() },
  // #1583 A-P1-06 — the legacy creator now opens the request's timeline.
  bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
}));

const baseAppointmentFindUnique = vi.hoisted(() => vi.fn());
const baseSlotFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => unknown) => fn(webhookTx),
    // Phase 2's email + earnings reads: null keeps both steps out of the way,
    // so the only work left in flight is the pair this file is about.
    payment: {
      update: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(null),
    },
    appointment: {
      findUnique: (...a: unknown[]) => baseAppointmentFindUnique(...a),
    },
    appointmentOccurrence: {
      findFirst: (...a: unknown[]) => baseSlotFindFirst(...a),
    },
    class: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    webinar: {
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
  },
}));

vi.mock("../../lib/payments/operations/refund", () => ({
  __esModule: true,
  refundPayment: vi.fn().mockResolvedValue({ id: "rfnd" }),
}));
vi.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  createEarningsFromPayment: vi.fn(),
  planEarningsForPayment: vi.fn(async () => null),
  resolvePaymentForEarnings: vi.fn(async () => null),
  reverseEarningsForPayment: vi.fn(),
}));
vi.mock("../../lib/payments/ledger/unapplied-receipts", () => ({
  __esModule: true,
  postUnappliedReceipt: vi.fn(async () => undefined),
  releaseUnappliedReceipt: vi.fn(async () => undefined),
}));
vi.mock("../../lib/email", () => ({
  renderPaymentSuccessEmail: undefined,
  __esModule: true,
  sendPaymentSuccessEmail: vi.fn(),
  sendPaymentFailedEmail: vi.fn(),
  stageRenderFailure: vi.fn(),
}));

const notifyPaymentSuccess = vi.hoisted(() => vi.fn());
const notifyAppointmentBooked = vi.hoisted(() => vi.fn());
vi.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyPaymentSuccess: (...a: unknown[]) => notifyPaymentSuccess(...a),
  notifyPaymentFailed: vi.fn(),
  notifyAppointmentBooked: (...a: unknown[]) => notifyAppointmentBooked(...a),
}));
vi.mock("../../lib/referrals/service", () => ({
  __esModule: true,
}));

const reconcileChatScopeNow = vi.hoisted(() => vi.fn());
vi.mock("../../lib/stream/chat-channel/reconcile", () => ({
  __esModule: true,
  reconcileChatScopeNow: (...a: unknown[]) => reconcileChatScopeNow(...a),
}));
vi.mock("../../lib/meetings/seat-call-members", () => ({
  __esModule: true,
  addPaidSeatsToOpenCalls: vi.fn(async () => undefined),
}));
// The after-commit chat step runs only with Stream's keys.
vi.mock("../../lib/stream-client", async () => ({
  ...(await vi.importActual<typeof import("../../lib/stream-client")>(
    "../../lib/stream-client",
  )),
  isStreamConfigured: () => true,
}));

const streamWarn = vi.hoisted(() => vi.fn());
vi.mock("../../lib/stream-logger", () => ({
  __esModule: true,
  streamLogger: {
    info: vi.fn(),
    warn: (...a: unknown[]) => streamWarn(...a),
    error: vi.fn(),
  },
}));
vi.mock("../../lib/enterprise/system-events", () => {
  return {
    __esModule: true,
    recordSystemError: () => Promise.resolve(),
    recordSystemErrorSafe: () => Promise.resolve(),
  };
});
vi.mock("../../schemas/webhooks/metadata", () => ({
  __esModule: true,
  normalizeLegacySlotKeys: (m: unknown) => m,
  validateWebhookMetadata: vi.fn(),
}));
// #1846 — a capture can now be refused for a full room (the group-event
// creators replay the checkout capacity gate), so the reading must be a real
// one. A bare `jest.fn()` reads as "no reading", which the production gate must
// NOT read as "room available"; answer with a room that has space instead.
vi.mock("../../lib/events/capacity", () => ({
  __esModule: true,
  getWebinarCapacity: vi.fn(function () {
    return {
      isFull: false,
      registered: 1,
      max: 10,
    };
  }),
  getClassCapacity: vi.fn(function () {
    return { isFull: false, registered: 1, max: 10 };
  }),
}));

const stageCreditsApplied = vi.hoisted(() =>
  vi.fn(async function (..._args: unknown[]) {
    return {};
  }),
);
vi.mock("../../lib/referrals/referral-notify", () => ({
  readCreditsApplied: vi.fn(async function (
    _db: unknown,
    input: Record<string, unknown>,
  ) {
    return {
      ...input,
      creditsUsedPaise: 500,
      remainingPaise: 0,
    };
  }),
  prepareCreditsAppliedEmail: vi.fn(async () => null),
  stageCreditsApplied: (...args: unknown[]) => stageCreditsApplied(...args),
}));

import { handlePaymentSuccess } from "../../lib/payments/webhooks/handlers";
import {
  createEarningsFromPayment,
  resolvePaymentForEarnings,
} from "../../lib/payments/payouts";
import { validateWebhookMetadata } from "../../schemas/webhooks/metadata";

const PLAN_TITLE = "Career Strategy Deep Dive";

const METADATA = {
  appointmentType: "CONSULTATION",
  userId: CONSULTEE_USER,
  planId: "plan-1",
  startsAt: START.toISOString(),
  endsAt: END.toISOString(),
};

/** A promise that never settles — the 39 s call, without the wait. */
function hangs(): Promise<never> {
  return new Promise<never>(() => {});
}

function primePhase1() {
  webhookTx.payment.update.mockResolvedValue({});
  webhookTx.payment.updateMany.mockResolvedValue({ count: 1 });
  webhookTx.appointment.update.mockResolvedValue({});
  webhookTx.consultation.updateMany.mockResolvedValue({ count: 1 });
  webhookTx.consultation.findUnique.mockResolvedValue({
    id: "cons-1",
    status: "PENDING",
  });
  webhookTx.appointmentOccurrence.findMany.mockResolvedValue([]);
  webhookTx.appointmentOccurrence.findFirst.mockResolvedValue(null);
  webhookTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 2 });
  webhookTx.appointmentOccurrence.update.mockResolvedValue({});
  webhookTx.payment.findUnique.mockResolvedValue({
    id: "pay1",
    paymentIntent: "order1",
    amountPaise: 10000,
    paymentStatus: "PENDING",
    userId: CONSULTEE_USER,
    currency: "INR",
    appointmentId: null,
    user: {
      id: CONSULTEE_USER,
      email: "b@x.com",
      name: "Buyer",
      learnerProfile: { id: "consultee-profile-1" },
    },
  });
  consultationCreate.mockResolvedValue({
    id: "cons-1",
    consultationPlan: {
      expertProfileId: "consultant-profile-1",
      expertProfile: { userId: CONSULTANT_USER },
    },
  });
  webhookAppointmentCreate.mockResolvedValue({
    id: "appt-1",
    occurrences: [{ id: "slot-0" }],
  });
  webhookTx.appointment.findUnique.mockResolvedValue({
    id: "appt-1",
    consultation: { id: "cons-1" },
    mentorship: null,
    webinar: null,
    class: null,
    occurrences: [],
  });
  // Phase 2's notification read + the session time the template needs.
  baseAppointmentFindUnique.mockResolvedValue({
    organizationId: null,
    organization: null,
    consultation: {
      consultationPlan: {
        title: PLAN_TITLE,
        expertProfile: { user: { id: CONSULTANT_USER, name: "Dr Who" } },
      },
    },
    mentorship: null,
    webinar: null,
    class: null,
  });
  baseSlotFindFirst.mockResolvedValue({ startsAt: START });
  (validateWebhookMetadata as Mock).mockReturnValue(METADATA);
}

/**
 * Drive the handler with fake timers so a deadline can be reached without the
 * suite actually waiting five seconds, then let the trailing microtasks (the
 * fire-and-forget channel IIFE) run.
 */
async function runPastDeadlines() {
  vi.useFakeTimers();
  try {
    const done = handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      10000,
    );
    // Well past both 5 s deadlines, twice over.
    await vi.advanceTimersByTimeAsync(30_000);
    await done;
    await vi.advanceTimersByTimeAsync(30_000);
  } finally {
    vi.useRealTimers();
  }
}

let warnSpy: MockInstance;

beforeEach(() => {
  vi.clearAllMocks();
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  primePhase1();
  notifyPaymentSuccess.mockResolvedValue(undefined);
  notifyAppointmentBooked.mockResolvedValue(undefined);
  reconcileChatScopeNow.mockResolvedValue(undefined);
});

afterEach(() => {
  warnSpy.mockRestore();
});

describe("#1484 — the payment-success payload names the plan, not its id", () => {
  it("both notification payloads carry the plan's title and never the planId", async () => {
    await handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      10000,
    );

    for (const trigger of [notifyPaymentSuccess, notifyAppointmentBooked]) {
      expect(trigger).toHaveBeenCalledTimes(1);
      const payload = trigger.mock.calls[0][1] as { planTitle: string };
      expect(payload.planTitle).toBe(PLAN_TITLE);
      // The regression itself: `metadata.planId` won the `||`, so the buyer's
      // confirmation named a UUID.
      expect(payload.planTitle).not.toBe(METADATA.planId);
    }
  });

  it("falls back to a humanised appointment type, not an id, when the plan is unreadable", async () => {
    baseAppointmentFindUnique.mockResolvedValue(null);

    await handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      10000,
    );

    // Both triggers read the same `resolvedPlanTitle`, and the primed slot
    // means the booked ping is not skipped — so the fallback has to hold on
    // both payloads, not just the first.
    for (const trigger of [notifyPaymentSuccess, notifyAppointmentBooked]) {
      const payload = trigger.mock.calls[0][1] as { planTitle: string };
      expect(payload.planTitle).toBe("Consultation");
      expect(payload.planTitle).not.toBe(METADATA.planId);
    }
  });
});

describe("#1446 — Phase 2 outbound steps are bounded", () => {
  it("a chat step that never resolves does not hold the handler; the mark committed with the payment", async () => {
    reconcileChatScopeNow.mockReturnValue(hangs());

    await runPastDeadlines();

    expect(reconcileChatScopeNow).toHaveBeenCalledWith("APPOINTMENT", "appt-1");
    // The chat job is owed the work whatever the after-commit step does.
    expect(webhookTx.chatChannelDirtyMark.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ scope: "APPOINTMENT", scopeId: "appt-1" }),
      ],
    });
  });

  it("Novu triggers that hang do not delay the channel step past their deadline", async () => {
    notifyPaymentSuccess.mockReturnValue(hangs());
    notifyAppointmentBooked.mockReturnValue(hangs());

    await runPastDeadlines();

    // The whole point of #1446: the channel step still ran. Before the fix the
    // triggers were unawaited and overlapped it; now they are awaited, and
    // their deadline is what lets the step start at all.
    expect(notifyPaymentSuccess).toHaveBeenCalled();
    expect(reconcileChatScopeNow).toHaveBeenCalledWith("APPOINTMENT", "appt-1");
    // Awaited, so the step could only have started because the deadline fired.
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("novu-trigger"),
    );
  });
});

describe("credits-applied bell on capture", () => {
  it("bells once for the payment the capture confirmed", async () => {
    await handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      10000,
    );

    // Staged inside the capture transaction, once.
    expect(stageCreditsApplied).toHaveBeenCalledTimes(1);
    expect(stageCreditsApplied).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        paymentId: "pay1",
        userId: CONSULTEE_USER,
        appointmentType: "CONSULTATION",
      }),
      null,
    );
  });

  it("does not bell again when an operator recovers the payment", async () => {
    await handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      undefined,
      undefined,
      { recover: true },
    );

    expect(stageCreditsApplied).not.toHaveBeenCalled();
  });
});

describe("the split time a capture hands to earnings", () => {
  const createEarnings = createEarningsFromPayment as Mock;
  const resolvePayment = resolvePaymentForEarnings as Mock;
  const RESOLVED = {
    paymentForEarnings: {
      id: "pay1",
      createdAt: new Date("2026-09-30T07:00:00.000Z"),
      capturedAt: new Date("2026-09-30T08:00:00.000Z"),
    },
    earningsAppointmentType: "CONSULTATION",
    expertProfileId: "consultant-profile-1",
  };

  beforeEach(() => {
    resolvePayment.mockResolvedValue(RESOLVED);
  });

  afterEach(() => {
    resolvePayment.mockResolvedValue(null);
    createEarnings.mockReset();
  });

  it("splits inside the transaction, as of the capture time it stamps on the payment", async () => {
    await handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      10000,
    );

    const stamped = webhookTx.payment.updateMany.mock.calls
      .map(([args]) => args.data.capturedAt)
      .find((value) => value instanceof Date);
    expect(stamped).toBeInstanceOf(Date);
    expect(createEarnings).toHaveBeenCalledTimes(1);
    expect(createEarnings).toHaveBeenCalledWith(
      expect.objectContaining({ tx: webhookTx, teamAt: stamped }),
    );
  });

  it("parks a capture whose notes fail validation with its capture time, and its recovery splits as of that time", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    (validateWebhookMetadata as Mock).mockImplementationOnce(() => {
      throw new Error("planId: Required");
    });
    await handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      10000,
    );
    errorSpy.mockRestore();

    const parked = webhookTx.payment.updateMany.mock.calls
      .map(([args]) => args.data)
      .find((data) =>
        String(data.description).startsWith("REQUIRES_MANUAL_RECOVERY"),
      );
    expect(parked).toMatchObject({
      paymentStatus: "SUCCEEDED",
      capturedAt: expect.any(Date),
    });
    expect(createEarnings).not.toHaveBeenCalled();

    // Staff recover the parked row later: the seat is split by the team at the capture.
    const capturedAt: Date = parked.capturedAt;
    const createdAt = new Date(capturedAt.getTime() - 3_600_000);
    const pending = await webhookTx.payment.findUnique();
    webhookTx.payment.findUnique.mockResolvedValue({
      ...pending,
      paymentStatus: "SUCCEEDED",
      createdAt,
      capturedAt,
    });
    await handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      undefined,
      undefined,
      { recover: true },
    );

    expect(createEarnings).toHaveBeenCalledTimes(1);
    expect(createEarnings).toHaveBeenCalledWith(
      expect.objectContaining({ tx: webhookTx, teamAt: capturedAt }),
    );
  });

  it("retries a failed first attempt as of the capture time on the row, not the time of the retry", async () => {
    createEarnings.mockRejectedValueOnce(new Error("ledger posting failed"));

    await handlePaymentSuccess(
      "order1",
      METADATA as unknown as Record<string, string>,
      10000,
    );

    expect(createEarnings).toHaveBeenCalledTimes(2);
    const retry = createEarnings.mock.calls[1][0];
    expect(retry.tx).toBeUndefined();
    expect(retry.teamAt).toEqual(RESOLVED.paymentForEarnings.capturedAt);
  });
});
