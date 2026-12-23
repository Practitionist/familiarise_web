/**
 * @jest-environment node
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

const withSerializableRetry = jest.fn(async (fn: () => unknown) => fn());
jest.mock("@/lib/referrals/referral-notify", () => ({
  readCreditsApplied: jest.fn(async () => null),
  prepareCreditsAppliedEmail: jest.fn(),
  stageCreditsApplied: jest.fn(async () => ({})),
  stageReferralReward: jest.fn(async () => ({})),
}));
jest.mock("../../lib/db/serializable-retry", () => ({
  __esModule: true,
  withSerializableRetry: (fn: () => unknown) => withSerializableRetry(fn),
}));

jest.mock("../../lib/booking/allocation/host-time-locks", () => ({
  lockHostTimeInTx: jest.fn(async () => undefined),
}));

jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: jest.fn(),
  captureMessage: jest.fn(),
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
const webhookAppointmentCreate = jest.fn();
const consultationCreate = jest.fn();
const webhookTx = {
  $executeRaw: jest.fn(async () => 0),
  $queryRaw: jest.fn(async () => [{ prior: "0" }]),
  // #1439 — the confirmation stamp is a CAS, so the tx writer is updateMany.
  payment: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  consultationPlan: { findUnique: jest.fn() },
  consultation: {
    create: consultationCreate,
    updateMany: jest.fn(),
    findUnique: jest.fn(),
  },
  appointment: {
    create: webhookAppointmentCreate,
    findUnique: jest.fn(),
    update: jest.fn(),
  },
  appointmentOccurrence: {
    findMany: jest.fn(),
    findFirst: jest.fn(),
    updateMany: jest.fn(),
    update: jest.fn(),
  },
  // The capture recheck reads whether the payer is an expert too.
  expertProfile: { findUnique: jest.fn().mockResolvedValue(null) },
  // #1319 A9 / #1554 — the creators write the roster in the same tx and the
  // #827 recheck reads it back.
  appointmentParticipant: {
    createMany: jest.fn().mockResolvedValue({ count: 2 }),
    updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    findMany: jest.fn().mockResolvedValue([]),
  },
  chatChannelDirtyMark: { createMany: jest.fn() },
  // #1583 A-P1-06 — the legacy creator now opens the request's timeline.
  bookingStatusHistory: { create: jest.fn().mockResolvedValue({}) },
};

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: async (fn: (tx: unknown) => unknown) => fn(webhookTx),
    payment: { update: jest.fn().mockResolvedValue({}) },
    appointment: { findUnique: jest.fn().mockResolvedValue(null) },
    class: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    webinar: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  },
}));

jest.mock("../../lib/payments/operations/refund", () => ({
  __esModule: true,
  refundPayment: jest.fn().mockResolvedValue({ id: "rfnd" }),
}));
jest.mock("../../lib/payments/payouts", () => ({
  __esModule: true,
  createEarningsFromPayment: jest.fn(),
  planEarningsForPayment: jest.fn(async () => null),
  resolvePaymentForEarnings: jest.fn(async () => null),
  reverseEarningsForPayment: jest.fn(),
}));
jest.mock("../../lib/email", () => ({
  __esModule: true,
  sendPaymentSuccessEmail: jest.fn(),
  sendPaymentFailedEmail: jest.fn(),
  stageRenderFailure: jest.fn(),
}));
jest.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyPaymentSuccess: jest.fn(),
  notifyPaymentFailed: jest.fn(),
  notifyAppointmentBooked: jest.fn(),
}));
jest.mock("../../lib/referrals/service", () => ({
  __esModule: true,
}));
jest.mock("../../lib/stream-logger", () => ({
  __esModule: true,
  streamLogger: { info: jest.fn(), error: jest.fn() },
}));
jest.mock("../../lib/enterprise/system-events", () => {
  return {
    __esModule: true,
    recordSystemError: () => Promise.resolve(),
    recordSystemErrorSafe: () => Promise.resolve(),
  };
});
jest.mock("../../schemas/webhooks/metadata", () => ({
  __esModule: true,
  normalizeLegacySlotKeys: (m: unknown) => m,
  validateWebhookMetadata: jest.fn(),
}));
jest.mock("../../lib/events/capacity", () => ({
  __esModule: true,
  getWebinarCapacity: jest.fn(),
  getClassCapacity: jest.fn(),
}));

// Checkout-side guards that talk to the world rather than to `tx`.
jest.mock("../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: jest.fn().mockResolvedValue(true),
}));
jest.mock("../../lib/payments/utils/slot-validation", () => ({
  __esModule: true,
  validateSlotTiming: jest.fn().mockReturnValue(null),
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

function nestedAtoms(create: jest.Mock): SlotAtom[] {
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
  (validateWebhookMetadata as jest.Mock).mockReturnValue(METADATA);

  await handlePaymentSuccess(
    "order1",
    METADATA as unknown as Record<string, string>,
    10000,
  );

  expect(webhookAppointmentCreate).toHaveBeenCalledTimes(1);
  return nestedAtoms(webhookAppointmentCreate);
}

const checkoutParticipantCreateMany = jest.fn().mockResolvedValue({ count: 2 });

async function runCheckoutCreator(): Promise<SlotAtom[]> {
  const historyCreate = jest.fn().mockResolvedValue({});
  checkoutParticipantCreateMany.mockClear();
  const checkoutAppointmentCreate = jest
    .fn()
    .mockResolvedValue({ id: "appt-2" });
  const tx = {
    consultationPlan: {
      findUnique: jest.fn().mockResolvedValue({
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
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
    },
    consultation: { create: jest.fn().mockResolvedValue({ id: "cons-2" }) },
    appointment: { create: checkoutAppointmentCreate },
    appointmentParticipant: {
      createMany: checkoutParticipantCreateMany,
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    },
    chatChannelDirtyMark: { createMany: jest.fn() },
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
