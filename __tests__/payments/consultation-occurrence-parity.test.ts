/**
 * @vitest-environment node
 */

/**
 * #1319 / #1071 — the two writers that can create a paid consultation must
 * produce the same rows.
 *
 * `handleConsultationCheckout` and the webhook capture fallback
 * (`createConsultation`, reached when a capture arrives with no
 * `appointmentId` on the payment) both write ONE occurrence row with the real
 * end (#1554) and seat both parties on AppointmentParticipant. The fallback
 * used to seat only the buyer, which the consultant-scoped conflict filter
 * could not see, so the allocator would double-book on it.
 *
 * Both call `buildOccurrenceForWindow`. This pins that they still agree, for
 * a two-hour booking, on every field a reader depends on.
 */

import { describe, expect, it, vi, type Mock } from "vitest";
const withSerializableRetry = vi.hoisted(() =>
  vi.fn(async (fn: () => unknown) => fn()),
);
vi.mock("@/lib/referrals/referral-notify", () => ({
  readCreditsApplied: vi.fn(async () => null),
  prepareCreditsAppliedEmail: vi.fn(),
  stageCreditsApplied: vi.fn(async function () {
    return {};
  }),
  stageReferralReward: vi.fn(async function () {
    return {};
  }),
}));
vi.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => withSerializableRetry(fn),
}));

vi.mock("../../lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: vi.fn(async () => undefined),
}));

vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

const CONSULTANT_USER = "consultant-user-1";
const CONSULTEE_USER = "user-1";
const CONSULTANT_PROFILE = "consultant-profile-1";
const START = new Date("2026-10-01T09:00:00.000Z");
const END = new Date("2026-10-01T11:00:00.000Z"); // exactly two hours

type SlotAtom = {
  ordinal: number;
  startsAt: Date;
  endsAt: Date;
  isTentative: boolean;
  expertProfileId: string;
};

// --- webhook-side transaction stub ------------------------------------------
const webhookAppointmentCreate = vi.hoisted(() => vi.fn());
const consultationCreate = vi.hoisted(() => vi.fn());
const webhookTx = vi.hoisted(() => ({
  $executeRaw: vi.fn(async () => 0),
  $queryRaw: vi.fn(async () => [{ prior: "0" }]),
  // #1439 — the confirmation stamp is a CAS, so the tx writer is updateMany.
  payment: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  consultationPlan: { findUnique: vi.fn() },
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
  // #1319 A9 / #1554 — the creators write the roster in the same tx and the
  // #827 recheck reads it back.
  appointmentParticipant: {
    createMany: vi.fn().mockResolvedValue({ count: 2 }),
    updateMany: vi.fn().mockResolvedValue({ count: 2 }),
    findMany: vi.fn().mockResolvedValue([]),
  },
  chatChannelDirtyMark: { createMany: vi.fn() },
  // #1583 A-P1-06 — the legacy creator now opens the request's timeline.
  bookingStatusHistory: { create: vi.fn().mockResolvedValue({}) },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => unknown) => fn(webhookTx),
    payment: { update: vi.fn().mockResolvedValue({}) },
    appointment: { findUnique: vi.fn().mockResolvedValue(null) },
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
vi.mock("../../lib/email", () => ({
  renderPaymentSuccessEmail: undefined,
  __esModule: true,
  sendPaymentSuccessEmail: vi.fn(),
  sendPaymentFailedEmail: vi.fn(),
  stageRenderFailure: vi.fn(),
}));
vi.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyPaymentSuccess: vi.fn(),
  notifyPaymentFailed: vi.fn(),
  notifyAppointmentBooked: vi.fn(),
}));
vi.mock("../../lib/referrals/service", () => ({
  __esModule: true,
}));
vi.mock("../../lib/stream-logger", () => ({
  __esModule: true,
  streamLogger: { info: vi.fn(), error: vi.fn() },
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
vi.mock("../../lib/events/capacity", () => ({
  __esModule: true,
  getWebinarCapacity: vi.fn(),
  getClassCapacity: vi.fn(),
}));

// Checkout-side guards that talk to the world rather than to `tx`.
vi.mock("../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../lib/payments/utils/slot-validation", () => ({
  __esModule: true,
  validateSlotTiming: vi.fn().mockReturnValue(null),
}));

import { handlePaymentSuccess } from "../../lib/payments/webhooks/handlers";
import { handleConsultationCheckout } from "../../lib/payments/checkout/handlers/consultation";
import { validateWebhookMetadata } from "../../schemas/webhooks/metadata";
import type { Tx } from "../../lib/prisma";
import type { CheckoutInput } from "../../schemas/checkout";

const METADATA = {
  appointmentType: "CONSULTATION",
  userId: CONSULTEE_USER,
  planId: "plan-1",
  startsAt: START.toISOString(),
  endsAt: END.toISOString(),
};

/** Materialise the nested `create` payload into rows the caller can read back. */
function materialise(atoms: SlotAtom[]) {
  return atoms.map((atom, i) => ({
    ...atom,
    id: `slot-${i}`,
    appointmentId: "appt-1",
    completionStatus: "SCHEDULED",
    deletedAt: null,
  }));
}

function nestedAtoms(create: Mock): SlotAtom[] {
  const nested = create.mock.calls[0][0].data.occurrences.create;
  return Array.isArray(nested) ? nested : [nested];
}

async function runWebhookCreator(): Promise<SlotAtom[]> {
  // `clearMocks` wipes implementations between tests, so every default the
  // webhook transaction needs is (re)installed here rather than at module scope.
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
  webhookTx.appointmentOccurrence.updateMany.mockResolvedValue({ count: 4 });
  webhookTx.appointmentOccurrence.update.mockResolvedValue({});
  webhookTx.payment.findUnique.mockResolvedValue({
    id: "pay1",
    paymentIntent: "order1",
    amountPaise: 10000,
    paymentStatus: "PENDING",
    userId: CONSULTEE_USER,
    currency: "INR",
    appointmentId: null, // LEGACY shape — no appointment made at checkout
    user: {
      id: CONSULTEE_USER,
      email: "b@x.com",
      name: "Buyer",
      learnerProfile: { id: "consultee-profile-1" },
    },
  });
  webhookTx.consultationPlan.findUnique.mockResolvedValue({
    expertProfileId: CONSULTANT_PROFILE,
    expertProfile: { userId: CONSULTANT_USER },
  });
  consultationCreate.mockResolvedValue({ id: "cons-1" });
  webhookAppointmentCreate.mockImplementation(async (args: unknown) => {
    const data = (args as { data: { occurrences: { create: SlotAtom[] } } })
      .data;
    return {
      id: "appt-1",
      occurrences: materialise(
        Array.isArray(data.occurrences.create)
          ? data.occurrences.create
          : [data.occurrences.create],
      ),
    };
  });
  webhookTx.appointment.findUnique.mockResolvedValue({
    id: "appt-1",
    consultation: { id: "cons-1" },
    mentorship: null,
    webinar: null,
    class: null,
    occurrences: [],
  });
  (validateWebhookMetadata as Mock).mockReturnValue(METADATA);

  await handlePaymentSuccess(
    "order1",
    METADATA as unknown as Record<string, string>,
    10000,
  );

  expect(webhookAppointmentCreate).toHaveBeenCalledTimes(1);
  return nestedAtoms(webhookAppointmentCreate);
}

const checkoutParticipantCreateMany = vi.fn().mockResolvedValue({ count: 2 });

async function runCheckoutCreator(): Promise<SlotAtom[]> {
  const historyCreate = vi.fn().mockResolvedValue({});
  checkoutParticipantCreateMany.mockClear();
  const checkoutAppointmentCreate = vi.fn().mockResolvedValue({ id: "appt-2" });
  const tx = {
    consultationPlan: {
      findUnique: vi.fn().mockResolvedValue({
        id: "plan-1",
        pricePaise: 10000,
        expertProfileId: CONSULTANT_PROFILE,
        expertProfile: {
          userId: CONSULTANT_USER,
          user: { id: CONSULTANT_USER },
        },
      }),
    },
    appointmentOccurrence: {
      findFirst: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
    },
    consultation: { create: vi.fn().mockResolvedValue({ id: "cons-2" }) },
    appointment: { create: checkoutAppointmentCreate },
    appointmentParticipant: {
      createMany: checkoutParticipantCreateMany,
      updateMany: vi.fn().mockResolvedValue({ count: 2 }),
    },
    chatChannelDirtyMark: { createMany: vi.fn() },
    // #1333 — the handler opens the timeline in the same tx as the create.
    bookingStatusHistory: { create: historyCreate },
  } as unknown as Tx;

  await handleConsultationCheckout(
    tx,
    {
      planId: "plan-1",
      startsAt: START.toISOString(),
      endsAt: END.toISOString(),
    } as unknown as CheckoutInput,
    "consultee-profile-1",
    CONSULTEE_USER,
    false,
    null,
    // #1499 — the policy version the caller resolved; this suite only asserts atoms.
    "policy-1",
  );

  expect(checkoutAppointmentCreate).toHaveBeenCalledTimes(1);
  // #1333 — the opening timeline row is written by the handler itself, in the
  // same tx, naming the appointment it just created and the buyer as actor.
  expect(historyCreate).toHaveBeenCalledTimes(1);
  expect(historyCreate.mock.calls[0][0].data).toEqual(
    expect.objectContaining({
      entity: "CONSULTATION",
      entityId: "cons-2",
      fromStatus: "CREATED",
      toStatus: "PENDING",
      appointmentId: "appt-2",
      actorUserId: CONSULTEE_USER,
      organizationId: null,
    }),
  );
  return nestedAtoms(checkoutAppointmentCreate);
}

/** Field-by-field shape assertions shared by both writers. */
function assertTwoHourAtomRun(atoms: SlotAtom[]) {
  // #1554 — one row per held call, carrying the real end.
  expect(atoms).toHaveLength(1);
  const [occurrence] = atoms;
  expect(occurrence.ordinal).toBe(1);
  expect(occurrence.startsAt.getTime()).toBe(START.getTime());
  expect(occurrence.endsAt.getTime()).toBe(END.getTime());
  expect(occurrence.expertProfileId).toBe(CONSULTANT_PROFILE);
  // Who attends is never on the row; the roster is the AppointmentParticipant
  // rows both creators write (asserted below).
  expect("user" in occurrence).toBe(false);
}

describe("#1319 — webhook and checkout consultation writers agree", () => {
  it("the webhook capture fallback writes one occurrence and seats both parties", async () => {
    const atoms = await runWebhookCreator();
    assertTwoHourAtomRun(atoms);
    const created = webhookAppointmentCreate.mock.calls[0][0] as {
      data: { participants: { create: Array<{ userId: string }> } };
    };
    expect(
      created.data.participants.create.map((p) => p.userId).sort(),
    ).toEqual([CONSULTANT_USER, CONSULTEE_USER].sort());
  });

  it("checkout writes the same occurrence and seats both parties", async () => {
    const atoms = await runCheckoutCreator();
    assertTwoHourAtomRun(atoms);
    const seated = checkoutParticipantCreateMany.mock.calls[0][0] as {
      data: Array<{ userId: string }>;
    };
    expect(seated.data.map((p) => p.userId).sort()).toEqual(
      [CONSULTANT_USER, CONSULTEE_USER].sort(),
    );
  });

  it("the two rows are identical apart from the tentative flag", async () => {
    const fromWebhook = await runWebhookCreator();
    const fromCheckout = await runCheckoutCreator();

    // Checkout births tentative and the capture webhook flips it; the fallback
    // only ever runs post-capture, so it births confirmed. Everything else has
    // to match exactly.
    expect(fromWebhook.map((a) => a.isTentative)).toEqual([false]);
    expect(fromCheckout.map((a) => a.isTentative)).toEqual([true]);

    const strip = (atoms: SlotAtom[]) =>
      atoms.map(({ isTentative: _isTentative, ...rest }) => rest);
    expect(strip(fromWebhook)).toEqual(strip(fromCheckout));
  });
});
