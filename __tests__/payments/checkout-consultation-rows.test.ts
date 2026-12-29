/**
 * @vitest-environment node
 */

/** Checkout writes a consultation as one held session with its real end, both people on it, and an opening history row. */

import { expect, it, vi } from "vitest";

vi.mock("../../lib/compliance/dpdp", () => ({
  checkConsent: vi.fn(async () => true),
}));
vi.mock("../../lib/payments/utils/slot-validation", () => ({
  validateSlotTiming: vi.fn(() => null),
}));

import { handleConsultationCheckout } from "../../lib/payments/checkout/handlers/consultation";
import type { Tx } from "../../lib/prisma";
import type { CheckoutInput } from "../../schemas/checkout";

const EXPERT_PROFILE = "expert-profile-1";
const EXPERT_USER = "expert-user-1";
const LEARNER_USER = "learner-user-1";
const START = new Date("2026-10-01T09:00:00.000Z");
const END = new Date("2026-10-01T11:00:00.000Z");

it("writes one two-hour session, seats both people and opens the history", async () => {
  const historyCreate = vi.fn().mockResolvedValue({});
  const seatBoth = vi.fn().mockResolvedValue({ count: 2 });
  const appointmentCreate = vi.fn().mockResolvedValue({ id: "appt-2" });
  const tx = {
    consultationPlan: {
      findUnique: vi.fn().mockResolvedValue({
        id: "plan-1",
        pricePaise: 10000,
        expertProfileId: EXPERT_PROFILE,
        expertProfile: { userId: EXPERT_USER, user: { id: EXPERT_USER } },
      }),
    },
    appointmentOccurrence: {
      findFirst: vi.fn().mockResolvedValue(null),
      count: vi.fn().mockResolvedValue(0),
    },
    consultation: { create: vi.fn().mockResolvedValue({ id: "cons-2" }) },
    appointment: { create: appointmentCreate },
    appointmentParticipant: {
      createMany: seatBoth,
      updateMany: vi.fn().mockResolvedValue({ count: 2 }),
    },
    chatChannelDirtyMark: { createMany: vi.fn() },
    bookingStatusHistory: { create: historyCreate },
  } as unknown as Tx;

  await handleConsultationCheckout(
    tx,
    {
      planId: "plan-1",
      startsAt: START.toISOString(),
      endsAt: END.toISOString(),
    } as unknown as CheckoutInput,
    "learner-profile-1",
    LEARNER_USER,
    false,
    null,
    "policy-1",
  );

  const { create } = appointmentCreate.mock.calls[0][0].data.occurrences;
  expect([create].flat()).toEqual([
    expect.objectContaining({
      ordinal: 1,
      startsAt: START,
      endsAt: END,
      expertProfileId: EXPERT_PROFILE,
      isTentative: true,
    }),
  ]);
  expect(
    seatBoth.mock.calls[0][0].data.map((p: { userId: string }) => p.userId),
  ).toEqual(expect.arrayContaining([EXPERT_USER, LEARNER_USER]));
  expect(historyCreate.mock.calls[0][0].data).toEqual(
    expect.objectContaining({
      entity: "CONSULTATION",
      entityId: "cons-2",
      fromStatus: "CREATED",
      toStatus: "PENDING",
      appointmentId: "appt-2",
      actorUserId: LEARNER_USER,
      organizationId: null,
    }),
  );
});
