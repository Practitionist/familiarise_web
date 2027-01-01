/** How an admin knows who is asking when the person cannot use the account's mailbox. */
import { z } from "zod";

import {
  companyOf,
  moveObjectedAt,
  needsOwnFacts,
} from "@/lib/auth/company-address-record";
import { OpsRefusal } from "@/lib/backoffice/ops-refusal-error";
import {
  IDENTITY_FACTS,
  type IdentityFact,
} from "@/lib/compliance/privacy-link";
import prisma, { type PrismaLike } from "@/lib/prisma";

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

/** How staff may find out who is asking about an account, and what it holds for that. */
export interface UsableFacts {
  /**
   * Only what no organisation is part of counts: the account is or was on a company's address. An
   * organisation lists the rest, so it doesn't tell a person from their former company. Its mailbox
   * may still hold our receipts about these, so facts alone never move an account a second time.
   */
  ownOnly: boolean;
  kinds: IdentityFact[];
}

const NO_ORGANISATION = { organizationId: null };
const PAID_WITHOUT_ORGANISATION = {
  ...NO_ORGANISATION,
  hostOrganizationId: null,
};
const NO_ORGANISATION_SELLS = {
  ...NO_ORGANISATION,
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
};

/** The one rule for which facts count, so the normal check and the exception without facts never overlap. */
export async function usableFactsOf(
  db: PrismaLike,
  account: { id: string; email: string },
): Promise<UsableFacts> {
  const ownOnly = await needsOwnFacts(db, account);
  const userId = account.id;
  const paid = ownOnly ? PAID_WITHOUT_ORGANISATION : {};
  const [booking, payment, invoice, sale, payout] = await Promise.all([
    db.appointmentParticipant.findFirst({
      where: {
        userId,
        role: "LEARNER",
        ...(ownOnly ? NO_ORGANISATION : {}),
        ...(ownOnly ? { OR: [{ paymentId: null }, { payment: paid }] } : {}),
        appointment: {
          deletedAt: null,
          ...(ownOnly ? NO_ORGANISATION_SELLS : {}),
        },
      },
      select: { id: true },
    }),
    db.payment.findFirst({
      where: {
        userId,
        ...paid,
        paymentStatus: "SUCCEEDED",
        amountPaise: { gt: 0 },
        deletedAt: null,
      },
      select: { id: true },
    }),
    db.consumerInvoice.findFirst({
      where: { userId, payment: paid },
      select: { id: true },
    }),
    db.expertEarnings.findFirst({
      where: {
        expertProfile: { userId },
        payment: { ...paid, paymentStatus: "SUCCEEDED" },
      },
      select: { id: true },
    }),
    db.expertPayout.findFirst({
      where: {
        expertProfile: { userId },
        status: "COMPLETED",
        earnings: {
          some: {},
          every: { payment: paid },
        },
      },
      select: { id: true },
    }),
  ]);
  const kinds: IdentityFact[] = [
    ...(booking
      ? (["last-booking-date", "booked-with", "booked-title"] as const)
      : []),
    ...(payment ? (["last-payment-date", "last-payment-amount"] as const) : []),
    ...(invoice ? (["invoice-number"] as const) : []),
    ...(sale ? (["last-sale-date", "last-sale-amount"] as const) : []),
    ...(payout ? (["last-payout-date", "last-payout-amount"] as const) : []),
  ];
  return { ownOnly, kinds };
}

/** Whether facts and a call can show who is asking; the exception without facts is open only when not. */
export const canNameFacts = ({ kinds }: UsableFacts): boolean =>
  kinds.length >= 2;

/** Refuses facts that don't count for this account, and with `otherwise` when it has too few. */
export async function assertUsableFacts(
  db: PrismaLike,
  account: { id: string; email: string },
  facts: readonly IdentityFact[],
  otherwise: string,
): Promise<void> {
  const usable = await usableFactsOf(db, account);
  const without = usable.ownOnly ? " without an organisation" : "";
  if (!canNameFacts(usable)) {
    throw new OpsRefusal(
      "NO_USABLE_FACTS",
      `This person has no booking, payment or sale${without}. ${otherwise}`,
    );
  }
  const wrong = facts.filter((fact) => !usable.kinds.includes(fact));
  if (wrong.length > 0) {
    const named = wrong.map((fact) => IDENTITY_FACTS[fact]).join(", ");
    throw new OpsRefusal(
      "FACTS_DO_NOT_COUNT",
      usable.ownOnly
        ? `An organisation can look this up too: ${named}. Ask about a booking, payment or sale without one.`
        : `The account holds nothing like this: ${named}.`,
      400,
    );
  }
}

/** What the person's page needs to check who is asking. */
export async function addressCheckOf(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true },
  });
  return {
    onCompanyAddress: user
      ? (await companyOf(prisma, user.email)) !== null
      : false,
    facts: user
      ? await usableFactsOf(prisma, user)
      : { ownOnly: false, kinds: [] },
    moveObjectedAt: await moveObjectedAt(prisma, userId),
  };
}
