/**
 * @vitest-environment node
 */

/**
 * #1181 — approval payments carry their appointment.
 *
 * Approval-flow mints used to leave appointmentId null, which made three
 * guards inert (the duplicate-payment walk over appointment.payment, the
 * approval route's own hasPayment check and its PaidWithoutAppointmentError)
 * and sent the capture webhook down the legacy-create path — building a twin
 * Appointment for a one-to-one Consultation. State-based prisma mock (same
 * idiom as cancel-pending-checkout.test.ts): here we pin that
 *
 *  1. the mint threads appointmentId into both the gateway metadata and the
 *     Payment row, exactly like direct checkout;
 *  2. the duplicate-payment guard now MATCHES a PENDING payment already
 *     hanging off the same appointment and REUSES it (same intent, no second
 *     gateway order) instead of minting a parallel one;
 *  3. a SUCCEEDED payment still refuses; an EXPIRED one falls through to a
 *     fresh mint;
 *  4. both approval routes actually pass the appointment through (source
 *     contract, so a revert fails loudly).
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { runAsRegisteredPlatform } from "../fixtures/gst-registered";

import fs from "fs";
import path from "path";
import { AppointmentStatus, PaymentStatus, TrialStatus } from "@prisma/client";

const CUID = "clw0000000000000000000000";
const PLAN_CUID = "clw1111111111111111111111";
const APPT_CUID = vi.hoisted(() => "clw2222222222222222222222");
const CONS_CUID = vi.hoisted(() => "clw3333333333333333333333");

interface State {
  user: Record<string, unknown> | null;
  consultationPlan: Record<string, unknown> | null;
  /** What the duplicate guard's walk over consultation.appointment.payment finds. */
  appointmentPayments: Array<Record<string, unknown>>;
  /** Whether the consultation is still payable, which gates the re-mint. */
  consultationStatus: string;
  /** The price agreed on the request; null reads the plan. */
  agreedPricePaise?: number | null;
  /** What findExistingLivePayment's trial arm reads off Trial.payment. */
  trialPayment?: Record<string, unknown> | null;
  trialStatus?: string;
  /** The pay deadline the trial's booking stamped; null on a row with none. */
  trialDueAt?: Date | null;
  /** What the re-mint CAS matches (1 = the row was still ours). */
  remintCasCount: number;
  /** What the lost-CAS re-read returns. */
  remintFreshRow: Record<string, unknown> | null;
  /** The request's own placed session; none unless a test places one. */
  held?: { startsAt: Date; endsAt: Date } | null;
  /** Another booking the conflict query finds on the hour. */
  otherBooking?: Record<string, unknown> | null;
  /** The half hour another transaction is writing right now. */
  timeLockHeld?: boolean;
}

/** What the claim did, in order. */
const claimSteps: string[] = vi.hoisted(() => []);
/** The request's own booking, as the conflict query selects it. */
const ownBooking = () => ({
  id: APPT_CUID,
  consultation: { status: state.consultationStatus },
  mentorship: null,
  payments: [{ paymentStatus: "PENDING", expiresAt: null }],
  _count: { rescheduleRequests: 0, occurrences: 0 },
  participants: [{ userId: "host-user" }],
  occurrences: [{ ...state.held, expertProfileId: "cp-1" }],
});

let state: State;
// The tx client forwards to the same mocks so assertions read one place.
const prismaMockRef: {
  payment: { updateMany: unknown };
  paymentLeg: { updateMany: unknown };
} = vi.hoisted(() => ({
  payment: { updateMany: null },
  paymentLeg: { updateMany: null },
}));
// The re-mint's tombstone and leg writes, read only inside a transaction.
const mockTx = vi.hoisted(() => ({
  paymentCreate: vi.fn<
    (...args: [{ data: Record<string, unknown> }]) => Promise<{ id: string }>
  >(async function () {
    return { id: "pay-tombstone" };
  }),
  legCreate: vi.fn(async function () {
    return {};
  }),
  legDeleteMany: vi.fn(async function () {
    return { count: 1 };
  }),
  usageUpdateMany: vi.fn(async function () {
    return { count: 0 };
  }),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    user: {
      findUnique: vi.fn(async () => state.user),
    },
    consultationPlan: {
      findUnique: vi.fn(async () => state.consultationPlan),
    },
    consultation: {
      // Hydrates the include shape findExistingLivePayment walks.
      findUnique: vi.fn(async function () {
        return {
          id: CONS_CUID,
          status: state.consultationStatus,
          agreedPricePaise: state.agreedPricePaise ?? null,
          consultationPlan: state.consultationPlan,
          appointment: { id: APPT_CUID, payments: state.appointmentPayments },
        };
      }),
    },
    payment: {
      create: vi.fn(async function ({
        data,
      }: {
        data: Record<string, unknown>;
      }) {
        return {
          id: "pay-new",
          ...data,
        };
      }),
      // CodeRabbit r2 — the re-mint is a CAS updateMany inside a tx; the
      // count is what the test steers to model a capture landing first.
      updateMany: vi.fn(async function () {
        return { count: state.remintCasCount };
      }),
      findUnique: vi.fn(async () => state.remintFreshRow),
      // #1775 P-1 — the trial arm reads through the appointment first; none here.
      findFirst: vi.fn(async () => null),
      // No succeeded payment behind a lapsed request.
      count: vi.fn(async () => 0),
    },
    paymentLeg: {
      updateMany: vi.fn(async function () {
        return { count: 1 };
      }),
    },
    // No placed session: the pay window is the plain 24 hours.
    appointmentOccurrence: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () =>
        state.held ? [{ ...state.held, expertProfileId: "cp-1" }] : [],
      ),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({
        // The time locks, then the expert-standing read; no row reads as granted and standing.
        $queryRaw: vi.fn(async (sql: unknown) => {
          if (!JSON.stringify(sql).includes("pg_try_advisory_xact_lock"))
            return [];
          claimSteps.push("time-lock");
          return state.timeLockHeld ? [{ i: 1 }] : [];
        }),
        expertProfile: { findUnique: async () => null },
        appointment: {
          findUnique: async () =>
            state.held
              ? {
                  participants: [
                    { userId: "host-user", role: "EXPERT" },
                    { userId: CUID, role: "LEARNER" },
                  ],
                  occurrences: [{ ...state.held, expertProfileId: "cp-1" }],
                }
              : null,
          // The conflict query: the request's own booking always overlaps itself.
          findMany: async (args: { where: unknown }) => {
            claimSteps.push("re-check");
            const own = JSON.stringify(args.where).includes(
              JSON.stringify({ NOT: { id: { in: [APPT_CUID] } } }),
            )
              ? []
              : [ownBooking()];
            return state.otherBooking ? [...own, state.otherBooking] : own;
          },
        },
        payment: {
          updateMany: (...a: unknown[]) => {
            claimSteps.push("payment");
            return (prismaMockRef.payment.updateMany as Mock)(...a);
          },
          // The pre-mint claim (PENDING) lands on the client mock; a tombstone (EXPIRED) on the tx spy.
          create: async (args: { data: Record<string, unknown> }) =>
            args.data.paymentStatus === "PENDING"
              ? (
                  (await import("../../lib/prisma")) as unknown as {
                    default: { payment: { create: Mock } };
                  }
                ).default.payment.create(args)
              : mockTx.paymentCreate(args),
        },
        paymentLeg: {
          updateMany: (...a: unknown[]) =>
            (prismaMockRef.paymentLeg.updateMany as Mock)(...a),
          create: mockTx.legCreate,
          deleteMany: mockTx.legDeleteMany,
        },
        referralCreditUsage: { updateMany: mockTx.usageUpdateMany },
      }),
    ),
    trial: {
      // Hydrates the include shape findExistingLivePayment's trial arm walks.
      findUnique: vi.fn(async function () {
        return {
          id: "trial-1",
          status: state.trialStatus,
          payment: state.trialPayment,
          paymentDueAt: state.trialDueAt ?? null,
          // A row from before the column: the price falls back to the parent plan's.
          agreedPricePaise: null,
          mentorshipPlan: {
            title: "Trial Plan",
            pricePaise: 500_000,
            trialEnabled: true,
            trialPricePaise: 250_000,
            expertProfile: {
              id: "cp-1",
              verificationStatus: "VERIFIED",
              deletedAt: null,
            },
          },
        };
      }),
    },
  },
}));

const mockCreatePaymentIntent = vi.hoisted(() => vi.fn());

vi.mock("../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: (...a: unknown[]) =>
    mockCreatePaymentIntent(...(a as [])),
}));

const mockSlotBatch = vi.hoisted(() => vi.fn());
vi.mock("../../utils/appointmentlock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/appointmentlock")>()),
  tryLockSlotBatch: (...a: unknown[]) => mockSlotBatch(...a),
  unlockSlotInterval: vi.fn(async () => true),
  lockApprovalPaymentMint: vi.fn(async function () {
    return { key: "k", token: "t" };
  }),
  unlockApproval: vi.fn(async () => undefined),
}));
vi.mock("../../lib/redis", () => ({
  __esModule: true,
  acquireLock: vi.fn(async () => "lock-token"),
  releaseLock: vi.fn(async () => undefined),
}));

// CodeRabbit r1 — the loser of a double-accept tombstones its minted order
// (#1695). Boundary-mocked: the checkout module graph is not under test.
const mockTombstone = vi.hoisted(() =>
  vi.fn<(...args: [Record<string, unknown>]) => Promise<boolean>>(
    async () => true,
  ),
);
vi.mock("../../lib/payments/checkout/gateway-intent", () => ({
  __esModule: true,
  tombstoneAbortedGatewayOrder: (input: Record<string, unknown>) =>
    mockTombstone(input),
}));

// The credit return on a re-mint is pinned by who it is called with and when.
const mockReverseCredits = vi.hoisted(() =>
  vi.fn(async (_paymentId: string, _tx: unknown) => 0),
);
vi.mock("../../lib/referrals/service", async () => ({
  ...(await vi.importActual<typeof import("../../lib/referrals/service")>(
    "../../lib/referrals/service",
  )),
  reverseCreditsForPayment: (paymentId: string, tx: unknown) =>
    mockReverseCredits(paymentId, tx),
}));

const mockReturnDiscountUse = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _paymentId: string) => undefined),
);
vi.mock("../../lib/payments/checkout/discount-use", () => ({
  returnDiscountUse: (tx: unknown, paymentId: string) =>
    mockReturnDiscountUse(tx, paymentId),
}));

// Direct checkout's pricing refuses a review-first expert; the pay link must never reach it.
vi.mock("../../lib/payments/checkout/pricing", () => ({
  __esModule: true,
  calculateAmountAndValidate: vi.fn(async () => {
    throw Object.assign(new Error("review first"), {
      code: "REQUEST_APPROVAL_REQUIRED",
    });
  }),
}));

import { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import {
  ApprovalAlreadyPaidError,
  ApprovalPaymentExistsError,
  ApprovalWindowLapsedError,
  ApprovalTooCloseToStartError,
  createApprovalPaymentIntent,
} from "../../lib/payments/operations/approval-payment";
import { deriveCheckoutAmount } from "../../lib/payments/pricing/derive-checkout-amount";

const mockedPaymentCreate = prisma.payment.create as Mock;
const mockedPaymentUpdate = prisma.payment.updateMany as Mock;
const mockedLegUpdate = prisma.paymentLeg.updateMany as Mock;
prismaMockRef.payment.updateMany = mockedPaymentUpdate;
prismaMockRef.paymentLeg.updateMany = mockedLegUpdate;

function freshState(): State {
  return {
    user: { id: CUID, learnerProfile: { id: "learner-1" } },
    consultationPlan: {
      title: "Career Clarity",
      pricePaise: 500_000,
      expertProfile: {
        id: "cp-1",
        verificationStatus: "VERIFIED",
        deletedAt: null,
      },
    },
    appointmentPayments: [],
    consultationStatus: AppointmentStatus.APPROVED_PENDING_PAYMENT,
    trialStatus: TrialStatus.AWAITING_PAYMENT,
    remintCasCount: 1,
    remintFreshRow: null,
  };
}

/** A live row frozen at the taxed figure — the shape the reuse branch accepts. */
function taxedRow(extra: Record<string, unknown> = {}) {
  return {
    paymentStatus: PaymentStatus.PENDING,
    paymentIntent: "order_existing",
    amountPaise: TAXED_PLAN_PAISE,
    originalAmountPaise: 500_000,
    taxAmountPaise: 90_000,
    buyerCountry: "IN",
    ...extra,
  };
}

/** ₹5,000 list price plus 18% GST for an IN buyer (#1583 C-P0-01). */
const TAXED_PLAN_PAISE = 590_000;

beforeEach(() => {
  state = freshState();
  vi.clearAllMocks();
  claimSteps.length = 0;
  mockSlotBatch.mockResolvedValue({ ok: true, grant: {} });
  mockCreatePaymentIntent.mockResolvedValue({
    id: "order_new",
    client_secret: "order_new",
    amountPaise: TAXED_PLAN_PAISE,
    currency: "INR",
    status: "created",
  });
});

function mintParams() {
  return {
    userId: CUID,
    appointmentType: "CONSULTATION" as const,
    consultationId: CONS_CUID,
    planId: PLAN_CUID,
    appointmentId: APPT_CUID,
    paymentGateway: "RAZORPAY" as const,
    startsAt: "2026-09-01T10:00:00.000Z",
    endsAt: "2026-09-01T10:30:00.000Z",
  };
}

describe("approval mint threads appointmentId (#1181)", () => {
  it("sends the real appointment id in the gateway metadata, not the pending sentinel", async () => {
    await createApprovalPaymentIntent(mintParams());

    expect(mockCreatePaymentIntent).toHaveBeenCalledTimes(1);
    const intentArg = mockCreatePaymentIntent.mock.calls[0][0];
    expect(intentArg.metadata.appointmentId).toBe(APPT_CUID);
    expect(intentArg.metadata.isApprovalFlow).toBe("true");
  });

  it("stamps appointmentId onto the Payment row", async () => {
    const result = await createApprovalPaymentIntent(mintParams());

    expect(result.paymentIntentId).toBe("order_new");
    const created = mockedPaymentCreate.mock.calls[0][0].data;
    expect(created.appointmentId).toBe(APPT_CUID);
    expect(created.paymentStatus).toBe(PaymentStatus.PENDING);
    expect(created.amountPaise).toBe(TAXED_PLAN_PAISE);
  });

  it("omits the metadata key entirely when there is no appointment yet", async () => {
    // Defect 17 — the second path still wrote the literal "pending", which the
    // Payment column stopped doing. Gateway notes are string-valued, so an
    // absent key IS that null: a reader can now tell "no appointment yet" from
    // an appointment whose id happens to read like a sentinel.
    const { appointmentId: _dropped, ...withoutAppointment } = mintParams();
    await createApprovalPaymentIntent(withoutAppointment);

    const intentArg = mockCreatePaymentIntent.mock.calls[0][0];
    expect(intentArg.metadata).not.toHaveProperty("appointmentId");
    expect(mockedPaymentCreate.mock.calls[0][0].data.appointmentId).toBeNull();
  });
});

it("an approved request's pay link mints without direct checkout's review-first refusal", async () => {
  await expect(
    createApprovalPaymentIntent(mintParams()),
  ).resolves.toMatchObject({ paymentIntentId: "order_new" });
  expect(mockCreatePaymentIntent).toHaveBeenCalledTimes(1);
});

describe("a trial's pay link runs to the trial's own deadline", () => {
  const HOUR = 3_600_000;
  const trialMint = () =>
    createApprovalPaymentIntent({
      ...mintParams(),
      appointmentType: "TRIAL" as never,
      consultationId: undefined,
      trialId: "trial-1",
    } as never);

  it("an order minted after the booking ends at the booking's deadline, on the row and in the answer", async () => {
    // Booked two hours ago with 24 hours to pay: 22 hours are left, not a fresh 24.
    const dueAt = new Date(Date.now() + 22 * HOUR);
    state.trialDueAt = dueAt;

    const result = await trialMint();

    expect(result.expiresAt.toISOString()).toBe(dueAt.toISOString());
    const created = mockedPaymentCreate.mock.calls[0][0].data;
    expect(created.expiresAt.toISOString()).toBe(dueAt.toISOString());
  });

  it("a deadline less than the shortest pay window away mints no order", async () => {
    state.trialDueAt = new Date(Date.now() + 10 * 60_000);

    await expect(trialMint()).rejects.toBeInstanceOf(
      ApprovalTooCloseToStartError,
    );
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
  });

  it("a trial with no stamped deadline keeps the plain pay window", async () => {
    state.trialDueAt = null;

    const result = await trialMint();

    const left = result.expiresAt.getTime() - Date.now();
    expect(left).toBeGreaterThan(23 * HOUR);
    expect(left).toBeLessThanOrEqual(24 * HOUR);
  });

  it("a consultation's pay window is not read from any trial", async () => {
    state.trialDueAt = new Date(Date.now() + 10 * 60_000);

    const result = await createApprovalPaymentIntent(mintParams());

    expect(result.expiresAt.getTime() - Date.now()).toBeGreaterThan(23 * HOUR);
  });
});

describe("a request is charged its agreed price", () => {
  it("a frozen consultation price is what the approval mint charges", async () => {
    state.agreedPricePaise = 400_000;

    await createApprovalPaymentIntent(mintParams());

    // ₹4,000 agreed plus 18% GST, while the plan now lists ₹5,000.
    expect(mockedPaymentCreate.mock.calls[0][0].data.amountPaise).toBe(472_000);
  });
});

describe("the approval mint is durable before the gateway call", () => {
  it("writes a PENDING pre-mint row before minting, then fills the order in by CAS", async () => {
    await createApprovalPaymentIntent(mintParams());

    const created = mockedPaymentCreate.mock.calls[0][0].data;
    expect(created.paymentIntent).toMatch(/^premint_/);
    expect(created.paymentStatus).toBe(PaymentStatus.PENDING);
    expect(created.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(mockedPaymentCreate.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreatePaymentIntent.mock.invocationCallOrder[0],
    );
    expect(mockedPaymentUpdate.mock.calls[0][0]).toEqual({
      where: {
        id: "pay-new",
        paymentIntent: created.paymentIntent,
        paymentStatus: PaymentStatus.PENDING,
      },
      data: { paymentIntent: "order_new" },
    });
    // The order's notes name the row first, so a capture can find it if the fill never lands.
    const notes = mockCreatePaymentIntent.mock.calls[0][0].metadata;
    expect(Object.keys(notes)[0]).toBe("familiarisePaymentId");
    expect(notes.familiarisePaymentId).toBe("pay-new");
  });

  it("records the gateway charge as CARD, the value every other writer stores", async () => {
    await createApprovalPaymentIntent(mintParams());

    expect(mockedPaymentCreate.mock.calls[0][0].data.paymentMethod).toBe(
      "CARD",
    );
  });

  it("a gateway failure after the row write expires the pre-mint row", async () => {
    mockCreatePaymentIntent.mockRejectedValueOnce(new Error("gateway down"));

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      "gateway down",
    );
    const marker = mockedPaymentCreate.mock.calls[0][0].data.paymentIntent;
    expect(mockedPaymentUpdate).toHaveBeenCalledWith({
      where: {
        id: "pay-new",
        paymentIntent: marker,
        paymentStatus: PaymentStatus.PENDING,
      },
      data: {
        paymentStatus: PaymentStatus.EXPIRED,
        expiresAt: expect.any(Date),
      },
    });
  });

  it("a crash's pre-mint row is never handed back; the next mint re-mints into it with no tombstone", async () => {
    state.appointmentPayments = [
      taxedRow({
        id: "pay-crashed",
        paymentIntent: "premint_crashed",
        expiresAt: new Date(Date.now() + 60_000),
      }),
    ];

    const result = await createApprovalPaymentIntent(mintParams());

    expect(result.paymentIntentId).toBe("order_new");
    expect(mockedPaymentUpdate.mock.calls[0][0].where).toEqual({
      id: "pay-crashed",
      paymentStatus: PaymentStatus.PENDING,
      paymentIntent: "premint_crashed",
    });
    expect(mockTx.legDeleteMany).toHaveBeenCalledWith({
      where: { paymentId: "pay-crashed" },
    });
    expect(mockTx.paymentCreate).not.toHaveBeenCalled();
  });

  it("a fill that loses its CAS tombstones the order it just minted", async () => {
    mockedPaymentUpdate.mockResolvedValueOnce({ count: 0 });

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      ApprovalPaymentExistsError,
    );
    expect(mockTombstone).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntent: "order_new" }),
    );
  });

  it("a fill that throws tombstones the minted order and expires the pre-mint row", async () => {
    const boom = new Error("db down");
    mockedPaymentUpdate.mockRejectedValueOnce(boom);

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toBe(boom);
    expect(mockTombstone).toHaveBeenCalledWith(
      expect.objectContaining({ paymentIntent: "order_new" }),
    );
    expect(mockedPaymentUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ paymentStatus: PaymentStatus.EXPIRED }),
      }),
    );
  });

  it("a fill and tombstone that both fail still log both ids for recovery", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    mockedPaymentUpdate.mockRejectedValueOnce(new Error("db down"));
    mockTombstone.mockResolvedValueOnce(false);

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      "db down",
    );
    const logged = errorLog.mock.calls.map((call) => String(call[0]));
    expect(logged).toContainEqual(
      expect.stringContaining('"event":"approval_mint_order_unrecorded"'),
    );
    expect(logged.join("\n")).toContain('"orderId":"order_new"');
    errorLog.mockRestore();
  });

  it("still mints for a paused expert: an approved request stays payable", async () => {
    state.consultationPlan = {
      ...state.consultationPlan,
      expertProfile: {
        id: "cp-1",
        isAcceptingRequests: false,
        verificationStatus: "VERIFIED",
        deletedAt: null,
      },
    };

    const result = await createApprovalPaymentIntent(mintParams());

    expect(result.paymentIntentId).toBe("order_new");
  });
});

describe("duplicate-payment guard sees approval payments (#1181)", () => {
  it("REUSES a PENDING payment hanging off the same appointment instead of minting a parallel order", async () => {
    state.appointmentPayments = [taxedRow()];

    const result = await createApprovalPaymentIntent(mintParams());

    // Same intent handed back — Razorpay's checkout url IS the order id, so
    // this reconstructs the original pay-link without a gateway round-trip.
    expect(result).toMatchObject({
      paymentIntentId: "order_existing",
      checkoutUrl: "order_existing",
      amountPaise: TAXED_PLAN_PAISE,
      // The row's own window end: what the client is told it has to pay.
      expiresAt: expect.any(Date),
    });
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
  });

  // #1583 C-P0-01 — a live row minted before tax parity carries the pre-tax
  // figure; handing it back would charge the stale number.
  it("re-mints into a live PENDING row whose frozen amount differs from the taxed figure", async () => {
    state.appointmentPayments = [
      {
        id: "pay-pretax",
        paymentStatus: PaymentStatus.PENDING,
        paymentIntent: "order_pretax",
        amountPaise: 500_000,
        expiresAt: new Date(Date.now() + 60_000),
      },
    ];

    const result = await createApprovalPaymentIntent(mintParams());

    expect(result.paymentIntentId).toBe("order_new");
    expect(result.amountPaise).toBe(TAXED_PLAN_PAISE);
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
    const [{ where, data }] = mockedPaymentUpdate.mock.calls[0];
    // CodeRabbit r2 — the pre-read's status and intent ride the WHERE.
    expect(where).toEqual({
      id: "pay-pretax",
      paymentStatus: PaymentStatus.PENDING,
      paymentIntent: "order_pretax",
    });
    expect(data).toMatchObject({
      amountPaise: TAXED_PLAN_PAISE,
      originalAmountPaise: 500_000,
      taxAmountPaise: 90_000,
    });
    // The replaced order keeps a row: an EXPIRED, appointment-less tombstone.
    const tombstone = mockTx.paymentCreate.mock.calls[0][0].data;
    expect(tombstone).toMatchObject({
      paymentIntent: "order_pretax",
      paymentStatus: PaymentStatus.EXPIRED,
      userId: CUID,
    });
    expect(tombstone.appointmentId).toBeNull();
    expect(mockTx.legCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        paymentId: "pay-pretax",
        source: "CARD",
        amountPaise: TAXED_PLAN_PAISE,
      }),
    });
    expect(mockedLegUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { paymentId: "pay-pretax", source: "CARD" },
        data: { sourceRef: "order_new" },
      }),
    );
  });

  // CodeRabbit r2 — a capture landing between the pre-read and the re-mint
  // must not be reset to PENDING under a replaced order.
  it("a re-mint that loses its CAS to a capture mints no order and reports the row paid", async () => {
    state.appointmentPayments = [
      {
        id: "pay-racing",
        paymentStatus: PaymentStatus.PENDING,
        paymentIntent: "order_racing",
        amountPaise: 500_000,
        expiresAt: new Date(Date.now() + 60_000),
      },
    ];
    state.remintCasCount = 0;
    state.remintFreshRow = {
      paymentStatus: PaymentStatus.SUCCEEDED,
      paymentIntent: "order_racing",
      amountPaise: 500_000,
    };

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      /already been paid/,
    );
    expect(mockedLegUpdate).not.toHaveBeenCalled();
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mockTombstone).not.toHaveBeenCalled();
  });

  it("a re-mint that loses its CAS to another mint hands back that mint's live link", async () => {
    state.appointmentPayments = [
      {
        id: "pay-racing",
        paymentStatus: PaymentStatus.PENDING,
        paymentIntent: "order_racing",
        amountPaise: 500_000,
        expiresAt: new Date(Date.now() + 60_000),
      },
    ];
    state.remintCasCount = 0;
    state.remintFreshRow = {
      paymentStatus: PaymentStatus.PENDING,
      paymentIntent: "order_theirs",
      amountPaise: TAXED_PLAN_PAISE,
    };

    const result = await createApprovalPaymentIntent(mintParams());

    expect(result).toMatchObject({
      paymentIntentId: "order_theirs",
      checkoutUrl: "order_theirs",
      amountPaise: TAXED_PLAN_PAISE,
      // The row's own window end: what the client is told it has to pay.
      expiresAt: expect.any(Date),
    });
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mockTombstone).not.toHaveBeenCalled();
  });

  it("refuses when the appointment's payment already SUCCEEDED", async () => {
    state.appointmentPayments = [
      {
        paymentStatus: PaymentStatus.SUCCEEDED,
        paymentIntent: "order_paid",
        amountPaise: 500_000,
      },
    ];

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      /already been paid/,
    );
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
  });

  // #1319 review — an EXPIRED row is re-minted INTO, never duplicated: Payment
  // is unique on [userId, appointmentId], so a second create dies on P2002.
  it("re-mints a dead intent into the same Payment row", async () => {
    state.appointmentPayments = [
      {
        id: "pay-dead",
        paymentStatus: PaymentStatus.EXPIRED,
        paymentIntent: "order_dead",
        amountPaise: 500_000,
        expiresAt: null,
      },
    ];

    const result = await createApprovalPaymentIntent(mintParams());

    expect(result.paymentIntentId).toBe("order_new");
    expect(mockCreatePaymentIntent).toHaveBeenCalledTimes(1);
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
    expect(mockedPaymentUpdate).toHaveBeenCalledTimes(2);
    const [{ where, data }] = mockedPaymentUpdate.mock.calls[0];
    expect(where).toEqual({
      id: "pay-dead",
      paymentStatus: PaymentStatus.EXPIRED,
      paymentIntent: "order_dead",
    });
    expect(data.paymentIntent).toMatch(/^premint_/);
    expect(data.paymentStatus).toBe(PaymentStatus.PENDING);
    expect(data.expiresAt.getTime()).toBeGreaterThan(Date.now());
    // The order is written onto the row by a second CAS on its pre-mint marker.
    expect(mockedPaymentUpdate.mock.calls[1][0]).toEqual({
      where: {
        id: "pay-dead",
        paymentIntent: data.paymentIntent,
        paymentStatus: PaymentStatus.PENDING,
      },
      data: { paymentIntent: "order_new" },
    });
    expect(mockTx.paymentCreate.mock.calls[0][0].data.paymentIntent).toBe(
      "order_dead",
    );
  });

  it("re-mints a PENDING intent that is past its own window", async () => {
    state.appointmentPayments = [
      {
        id: "pay-lapsed",
        paymentStatus: PaymentStatus.PENDING,
        paymentIntent: "order_lapsed",
        amountPaise: 500_000,
        expiresAt: new Date(Date.now() - 60_000),
      },
    ];

    const result = await createApprovalPaymentIntent(mintParams());

    expect(result.paymentIntentId).toBe("order_new");
    expect(mockedPaymentUpdate).toHaveBeenCalledTimes(2);
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
  });

  describe("a lapsed 1:1 whose hour may have been sold", () => {
    const startsAt = new Date(Date.now() + 3 * 24 * 3_600_000);
    startsAt.setUTCMinutes(0, 0, 0);
    const endsAt = new Date(startsAt.getTime() + 3_600_000);
    const soldTo = (bookingStatus: string) => ({
      ...ownBooking(),
      id: "appt-other",
      consultation: { status: bookingStatus },
      payments: [{ paymentStatus: "SUCCEEDED", expiresAt: null }],
    });
    const lapsed = {
      id: "pay-lapsed",
      paymentStatus: PaymentStatus.PENDING,
      paymentIntent: "order_lapsed",
      amountPaise: 500_000,
      expiresAt: new Date(Date.now() - 60_000),
    };
    beforeEach(() => {
      state.held = { startsAt, endsAt };
      state.appointmentPayments = [lapsed];
    });

    it("makes no order when another booking holds the hour", async () => {
      state.otherBooking = soldTo("APPROVED");

      await expect(
        createApprovalPaymentIntent(mintParams()),
      ).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT", httpStatus: 409 });
      expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
      expect(mockedPaymentUpdate).not.toHaveBeenCalled();
    });

    it("makes the order when the hour is free: its own booking never blocks it, and the locks come first", async () => {
      const result = await createApprovalPaymentIntent(mintParams());

      expect(result.paymentIntentId).toBe("order_new");
      expect(claimSteps.slice(0, 3)).toEqual([
        "time-lock",
        "re-check",
        "payment",
      ]);
      // The expert's calendar for exactly the held hour.
      expect(mockSlotBatch.mock.calls[0][0]).toEqual([
        { expertProfileId: "cp-1", startsAt, endsAt },
      ]);
    });

    it.each(["Redis", "Postgres"])(
      "makes no order while another checkout holds the hour in %s",
      async (where) => {
        if (where === "Redis")
          mockSlotBatch.mockResolvedValue({ ok: false, heldKeys: ["k"] });
        else state.timeLockHeld = true;

        await expect(
          createApprovalPaymentIntent(mintParams()),
        ).rejects.toMatchObject({ code: "SCHEDULE_CONFLICT" });
        expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
        expect(mockedPaymentUpdate).not.toHaveBeenCalled();
      },
    );

    it("hands back an order still inside its window without asking", async () => {
      state.otherBooking = soldTo("APPROVED");
      state.appointmentPayments = [
        taxedRow({
          id: "pay-live",
          expiresAt: new Date(Date.now() + 3_600_000),
        }),
      ];
      expect(
        (await createApprovalPaymentIntent(mintParams())).paymentIntentId,
      ).toBe("order_existing");
      expect(claimSteps).toEqual([]);
    });
  });

  it("refuses instead of re-minting once the sweep has moved the request on", async () => {
    state.consultationStatus = AppointmentStatus.REJECTED;
    state.appointmentPayments = [
      {
        id: "pay-dead",
        paymentStatus: PaymentStatus.EXPIRED,
        paymentIntent: "order_dead",
        amountPaise: 500_000,
        expiresAt: null,
      },
    ];

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      ApprovalWindowLapsedError,
    );
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mockedPaymentUpdate).not.toHaveBeenCalled();
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
  });

  // CodeRabbit triage — the trial arm of findExistingLivePayment returned
  // the Trial's payment UNFILTERED, so an EXPIRED order would have
  // been handed back as a "reusable" checkout link (a dead intent) instead
  // of minting fresh.
  it("trial arm: an EXPIRED trial payment is re-minted into its own row", async () => {
    state.trialPayment = {
      id: "pay-trial-dead",
      paymentStatus: PaymentStatus.EXPIRED,
      paymentIntent: "order_trial_dead",
      amountPaise: 250_000,
      expiresAt: null,
    };

    await createApprovalPaymentIntent({
      ...mintParams(),
      appointmentType: "TRIAL" as never,
      consultationId: undefined,
      trialId: "trial-1",
    } as never);

    expect(mockCreatePaymentIntent).toHaveBeenCalledTimes(1);
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
    expect(mockedPaymentUpdate.mock.calls[0][0].where).toMatchObject({
      id: "pay-trial-dead",
    });
  });

  it("trial arm: a PENDING trial payment is reused, not duplicated", async () => {
    state.trialPayment = {
      paymentStatus: PaymentStatus.PENDING,
      paymentIntent: "order_trial_live",
      amountPaise: 295_000, // ₹2,500 trial plus 18% GST
      originalAmountPaise: 250_000,
      taxAmountPaise: 45_000,
      buyerCountry: "IN",
    };

    const result = await createApprovalPaymentIntent({
      ...mintParams(),
      appointmentType: "TRIAL" as never,
      consultationId: undefined,
      trialId: "trial-1",
    } as never);

    expect(result.paymentIntentId).toBe("order_trial_live");
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mockedPaymentCreate).not.toHaveBeenCalled();
  });
});

// #1583 C-P0-01 — the pay-link charged the pre-tax list price while checkout
// charged list plus GST, so the same plan cost 18% less through approval and
// the platform ate the tax. The mint now calls the one price derivation.
describe("approval pay-links charge the same tax as checkout (#1583 C-P0-01)", () => {
  beforeEach(() => {
    state.consultationPlan = {
      title: "Career Clarity",
      pricePaise: 100_000,
      expertProfile: {
        id: "cp-1",
        verificationStatus: "VERIFIED",
        deletedAt: null,
      },
    };
  });

  it("an IN buyer pays ₹1,000 plus 18% GST, and the CARD leg carries the taxed figure", async () => {
    state.user = {
      id: CUID,
      country: "IN",
      learnerProfile: { id: "learner-1" },
    };

    const result = await createApprovalPaymentIntent(mintParams());

    expect(result.amountPaise).toBe(118_000);
    const created = mockedPaymentCreate.mock.calls[0][0].data;
    expect(created).toMatchObject({
      amountPaise: 118_000,
      originalAmountPaise: 100_000,
      taxAmountPaise: 18_000,
      buyerCountry: "IN",
    });
    expect(created.legs.create.amountPaise).toBe(118_000);
    // The gateway is asked for the taxed figure, and the order notes carry it.
    const intentArg = mockCreatePaymentIntent.mock.calls[0][0];
    expect(intentArg.amount).toBe(118_000);
    expect(intentArg.metadata.taxAmount).toBe("18000");
  });

  it("a buyer whose profile names another country is taxed as a buyer in India", async () => {
    state.user = {
      id: CUID,
      country: "GB",
      learnerProfile: { id: "learner-1" },
    };

    await createApprovalPaymentIntent(mintParams());

    expect(mockedPaymentCreate.mock.calls[0][0].data).toMatchObject({
      amountPaise: 118_000,
      taxAmountPaise: 18_000,
      buyerCountry: "IN",
    });
  });

  it("a ₹0 base derives 0/0/0 — the derivation adds no tax to nothing", async () => {
    // The mint itself still refuses a free trial before pricing it (the accept
    // path schedules those directly); this pins the derivation the mint shares.
    const derived = await deriveCheckoutAmount({
      basePaise: 0,
      gstRegime: "REGISTERED",
    });
    expect(derived).toMatchObject({
      amount: 0,
      originalAmount: 0,
      taxAmount: 0,
    });
  });

  // #1589 T-P0-02 — a concurrent double-accept: the loser's create dies on
  // Payment's [userId, appointmentId] unique and must surface as a 409.
  it("maps the unique-pair P2002 on the pre-mint create to ApprovalPaymentExistsError before any order exists", async () => {
    mockedPaymentCreate.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", {
        code: "P2002",
        clientVersion: "test",
        meta: { target: ["userId", "appointmentId"] },
      }),
    );

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      ApprovalPaymentExistsError,
    );
    // The row is written before the gateway call, so the loser minted nothing.
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
    expect(mockTombstone).not.toHaveBeenCalled();
  });

  // CodeRabbit r2 — a stored price outside the safe-integer range is refused
  // before it is priced, not silently rounded.
  it("refuses a plan price outside the safe-integer range", async () => {
    state.consultationPlan = {
      title: "Career Clarity",
      pricePaise: BigInt("9007199254740993"),
      expertProfile: {
        id: "cp-1",
        verificationStatus: "VERIFIED",
        deletedAt: null,
      },
    };

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      /safe range/,
    );
    expect(mockCreatePaymentIntent).not.toHaveBeenCalled();
  });

  it("rethrows a P2002 on any other unique unchanged, with no tombstone", async () => {
    const other = new Prisma.PrismaClientKnownRequestError("unique", {
      code: "P2002",
      clientVersion: "test",
      meta: { target: ["paymentIntent"] },
    });
    mockedPaymentCreate.mockRejectedValueOnce(other);

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toBe(other);
    expect(mockTombstone).not.toHaveBeenCalled();
  });
});

describe("the approval mint snapshots the buyer's saved GST state", () => {
  const buyer = (country: string, billingStateCode: string | null) => ({
    id: CUID,
    country,
    learnerProfile: { id: "learner-1", billingStateCode },
  });

  it.each([
    ["IN", "29", "29"],
    ["IN", "99", null],
    ["IN", null, null],
    ["GB", "29", "29"],
  ])(
    "a %s buyer with saved state %s mints with consumerStateCode %s",
    async (country, saved, expected) => {
      state.user = buyer(country, saved);
      await createApprovalPaymentIntent(mintParams());
      expect(mockedPaymentCreate.mock.calls[0][0].data.consumerStateCode).toBe(
        expected,
      );
    },
  );

  it("a re-mint writes the saved state only where the row has none", async () => {
    state.user = buyer("IN", "29");
    state.appointmentPayments = [
      taxedRow({ id: "pay-dead", paymentStatus: PaymentStatus.EXPIRED }),
    ];

    await createApprovalPaymentIntent(mintParams());

    const marker = mockedPaymentUpdate.mock.calls[0][0].data.paymentIntent;
    expect(mockedPaymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay-dead", paymentIntent: marker, consumerStateCode: null },
      data: { consumerStateCode: "29" },
    });
  });
});

describe("approval routes thread the appointment (source contract)", () => {
  const read = (rel: string) =>
    fs.readFileSync(path.join(process.cwd(), rel), "utf8");

  // The consultation route mints through the one shared post-commit block,
  // which threads the request-time appointment.
  it("the shared approval mint passes the request-time appointment", () => {
    const src = read("lib/booking/approve-request.ts");
    const fn = src.slice(
      src.indexOf("export async function mintApprovalPaymentAfterCommit"),
    );
    expect(fn).toContain("appointmentId: row.appointment?.id ?? undefined");
    expect(
      read("app/api/bookings/consultations/[consultationId]/route.ts"),
    ).toContain("mintApprovalPaymentAfterCommit({");
  });

  it('the metadata builder no longer carries the "pending" sentinel', () => {
    // Defect 17 — a behavioural assertion above proves the key is absent, but
    // the sentinel could come back as a different literal on the same line and
    // still pass it. Pin the source too so the revert is unmistakable.
    const src = read("lib/payments/operations/approval-payment.ts");
    expect(src).not.toContain('?? "pending"');
    expect(src).not.toContain('|| "pending"');
  });

  it("every approval mint site names appointmentId explicitly", () => {
    // The twin-prone default (leaving it unset) may only survive where no
    // appointment exists yet; the call sites must at least name the param.
    for (const rel of [
      "lib/booking/approve-request.ts",
      "app/api/trials/[trialId]/route.ts",
    ]) {
      expect(read(rel)).toMatch(/appointmentId:/);
    }
  });
});

// #1780 R-4 — both mint conflicts carry the registered business code.
it("types the exists and already-paid refusals with their codes", () => {
  expect(new ApprovalPaymentExistsError().code).toBe("PAYMENT_ALREADY_EXISTS");
  expect(new ApprovalAlreadyPaidError().code).toBe("ALREADY_PAID");
});

// Priced and invoiced as a GST-registered platform.
runAsRegisteredPlatform();

describe("a re-mint returns the credit the replaced order used", () => {
  const livePretaxRow = () => ({
    id: "pay-pretax",
    paymentStatus: PaymentStatus.PENDING,
    paymentIntent: "order_pretax",
    amountPaise: 500_000,
    expiresAt: new Date(Date.now() + 60_000),
  });

  it("returns it in the re-mint's own transaction, before the tombstone takes the old order", async () => {
    state.appointmentPayments = [livePretaxRow()];

    await createApprovalPaymentIntent(mintParams());

    expect(mockReverseCredits).toHaveBeenCalledTimes(1);
    const [paymentId, tx] = mockReverseCredits.mock.calls[0];
    expect(paymentId).toBe("pay-pretax");
    expect(tx).toHaveProperty("referralCreditUsage");
    expect(mockReverseCredits.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockedPaymentUpdate.mock.invocationCallOrder[0],
    );
    expect(mockReverseCredits.mock.invocationCallOrder[0]).toBeLessThan(
      mockTx.paymentCreate.mock.invocationCallOrder[0],
    );
  });

  it("returns nothing when the re-mint CAS loses", async () => {
    state.appointmentPayments = [livePretaxRow()];
    state.remintCasCount = 0;
    state.remintFreshRow = {
      paymentStatus: PaymentStatus.SUCCEEDED,
      paymentIntent: "order_pretax",
      amountPaise: 500_000,
    };

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      /already been paid/,
    );
    expect(mockReverseCredits).not.toHaveBeenCalled();
  });
});

describe("a full-price re-mint drops the old order's discount code", () => {
  const codedRow = (paymentStatus: PaymentStatus) => ({
    id: "pay-coded",
    paymentStatus,
    paymentIntent: "order_coded",
    amountPaise: 450_000,
    discountCodeId: "code-1",
    expiresAt:
      paymentStatus === PaymentStatus.PENDING
        ? new Date(Date.now() + 60_000)
        : null,
  });
  const clearCall = () =>
    mockedPaymentUpdate.mock.calls.find(
      ([q]) => q.data && "discountCodeId" in q.data,
    )?.[0];

  it("returns a still-PENDING order's use on the CAS win and clears the code from the row", async () => {
    state.appointmentPayments = [codedRow(PaymentStatus.PENDING)];

    await createApprovalPaymentIntent(mintParams());

    expect(mockedPaymentUpdate.mock.calls[0][0].where).toMatchObject({
      id: "pay-coded",
      paymentStatus: PaymentStatus.PENDING,
      discountCodeId: "code-1",
    });
    expect(mockReturnDiscountUse).toHaveBeenCalledTimes(1);
    expect(mockReturnDiscountUse.mock.calls[0][1]).toBe("pay-coded");
    expect(mockReturnDiscountUse.mock.calls[0][0]).toHaveProperty("payment");
    const clear = clearCall();
    expect(clear).toMatchObject({
      where: { id: "pay-coded", discountCodeId: "code-1" },
      data: { discountCodeId: null },
    });
    expect(clear?.where.paymentIntent).toMatch(/^premint_/);
    expect(mockReturnDiscountUse.mock.invocationCallOrder[0]).toBeLessThan(
      mockTx.paymentCreate.mock.invocationCallOrder[0],
    );
  });

  it("clears the code from a dead row without returning the use its exit already gave back", async () => {
    state.appointmentPayments = [codedRow(PaymentStatus.EXPIRED)];

    await createApprovalPaymentIntent(mintParams());

    expect(mockReturnDiscountUse).not.toHaveBeenCalled();
    expect(clearCall()).toMatchObject({ data: { discountCodeId: null } });
  });

  it("does nothing to the code when the re-mint CAS loses", async () => {
    state.appointmentPayments = [codedRow(PaymentStatus.PENDING)];
    state.remintCasCount = 0;
    state.remintFreshRow = {
      paymentStatus: PaymentStatus.SUCCEEDED,
      paymentIntent: "order_coded",
      amountPaise: 450_000,
    };

    await expect(createApprovalPaymentIntent(mintParams())).rejects.toThrow(
      /already been paid/,
    );
    expect(mockReturnDiscountUse).not.toHaveBeenCalled();
    expect(clearCall()).toBeUndefined();
  });
});

describe("a full-price re-mint drops the old order's welcome discount", () => {
  it.each([PaymentStatus.PENDING, PaymentStatus.EXPIRED])(
    "clears welcomeDiscountPaise in the re-mint CAS itself (%s row)",
    async (paymentStatus) => {
      state.appointmentPayments = [
        {
          id: "pay-welcome",
          paymentStatus,
          paymentIntent: "order_welcome",
          amountPaise: 450_000,
          welcomeDiscountPaise: 50_000,
          expiresAt:
            paymentStatus === PaymentStatus.PENDING
              ? new Date(Date.now() + 60_000)
              : null,
        },
      ];

      await createApprovalPaymentIntent(mintParams());

      const [{ where, data }] = mockedPaymentUpdate.mock.calls[0];
      expect(where).toMatchObject({ id: "pay-welcome", paymentStatus });
      expect(data).toHaveProperty("welcomeDiscountPaise", null);
    },
  );
});
