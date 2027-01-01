/** How an admin knows who is asking when the person cannot use the account's mailbox. */
import { z } from "zod";

import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  IDENTITY_FACTS,
  type IdentityFact,
} from "@/lib/compliance/privacy-link";
import type { PrismaLike } from "@/lib/prisma";

const FACT_KINDS = [
  "last-booking-date",
  "booked-with",
  "booked-title",
  "last-payment-date",
  "last-payment-amount",
  "invoice-number",
  "last-sale-date",
  "last-sale-amount",
  "last-payout-date",
  "last-payout-amount",
] as const satisfies readonly IdentityFact[];

/** The kinds of fact the person got right, never what they said, and whether a video call was made. */
export const identityCheckShape = {
  facts: z.array(z.enum(FACT_KINDS)).max(FACT_KINDS.length).optional(),
  videoCallMade: z.boolean().optional(),
};

/** Refuses with `otherwise` unless two different facts and a video call were checked. */
export function assertFactsAndCall(
  body: { facts?: IdentityFact[]; videoCallMade?: boolean },
  otherwise: string,
): void {
  if (new Set(body.facts).size < 2 || !body.videoCallMade) {
    throw new OpsRefusal("IDENTITY_NOT_CHECKED", otherwise, 400);
  }
}

const NO_ORGANISATION = { organizationId: null };
const PAID_WITHOUT_ORGANISATION = {
  ...NO_ORGANISATION,
  hostOrganizationId: null,
};

/**
 * The kinds of fact about bookings, payments, sales and payouts no organisation is part of. An organisation lists
 * the others, so they don't tell a person from their former company. Its mailbox may still hold our
 * receipts about these, so facts alone never move an account a second time.
 */
export async function ownFactsOf(
  db: PrismaLike,
  userId: string,
): Promise<IdentityFact[]> {
  const [booking, payment, invoice, sale, payout] = await Promise.all([
    db.appointmentParticipant.findFirst({
      where: {
        userId,
        role: "LEARNER",
        ...NO_ORGANISATION,
        OR: [{ paymentId: null }, { payment: PAID_WITHOUT_ORGANISATION }],
        appointment: {
          ...NO_ORGANISATION,
          deletedAt: null,
          NOT: {
            OR: [
              { trial: { organizationId: { not: null } } },
              ...(
                [
                  ["consultation", "consultationPlan"],
                  ["mentorship", "mentorshipPlan"],
                  ["webinar", "webinarPlan"],
                  ["class", "classPlan"],
                ] as const
              ).map(([event, plan]) => ({
                [event]: { [plan]: { organizationId: { not: null } } },
              })),
            ],
          },
        },
      },
      select: { id: true },
    }),
    db.payment.findFirst({
      where: {
        userId,
        ...PAID_WITHOUT_ORGANISATION,
        paymentStatus: "SUCCEEDED",
        amountPaise: { gt: 0 },
        deletedAt: null,
      },
      select: { id: true },
    }),
    db.consumerInvoice.findFirst({
      where: { userId, payment: PAID_WITHOUT_ORGANISATION },
      select: { id: true },
    }),
    db.expertEarnings.findFirst({
      where: {
        expertProfile: { userId },
        payment: { ...PAID_WITHOUT_ORGANISATION, paymentStatus: "SUCCEEDED" },
      },
      select: { id: true },
    }),
    db.expertPayout.findFirst({
      where: {
        expertProfile: { userId },
        status: "COMPLETED",
        earnings: {
          some: {},
          every: { payment: PAID_WITHOUT_ORGANISATION },
        },
      },
      select: { id: true },
    }),
  ]);
  return [
    ...(booking
      ? (["last-booking-date", "booked-with", "booked-title"] as const)
      : []),
    ...(payment ? (["last-payment-date", "last-payment-amount"] as const) : []),
    ...(invoice ? (["invoice-number"] as const) : []),
    ...(sale ? (["last-sale-date", "last-sale-amount"] as const) : []),
    ...(payout ? (["last-payout-date", "last-payout-amount"] as const) : []),
  ];
}

/** For an account that is or was on a company's address: refuses facts an organisation can look up, and with `otherwise` when there are no others. */
export async function assertOwnFacts(
  db: PrismaLike,
  userId: string,
  facts: readonly IdentityFact[],
  otherwise: string,
): Promise<void> {
  const own = await ownFactsOf(db, userId);
  if (own.length < 2) {
    throw new OpsRefusal(
      "NO_FACTS_OF_THEIR_OWN",
      `This person has no booking, payment or sale without an organisation. ${otherwise}`,
    );
  }
  const shared = facts.filter((fact) => !own.includes(fact));
  if (shared.length > 0) {
    throw new OpsRefusal(
      "FACTS_NOT_THEIR_OWN",
      `An organisation can look this up too: ${shared.map((fact) => IDENTITY_FACTS[fact]).join(", ")}. Ask about a booking, payment or sale without one.`,
      400,
    );
  }
}
