/** The extra charges a case may waive: a member's, for a session past their sponsor's limit, on the payments the case is about. */
import type { Prisma, SupportCase } from "@prisma/client";
import { z } from "zod";

import { WAIVED_REASONS } from "@/lib/payments/billing/overage-transitions";
import type { PrismaLike } from "@/lib/prisma";
import { WAIVE_CHARGE_ACTION } from "./staff-refund-limits";
import { bookingPaymentWhere, financialPaymentScope } from "./case-payment";

type ChargesCase = Pick<
  SupportCase,
  | "id"
  | "ownershipScope"
  | "requesterUserId"
  | "organizationId"
  | "appointmentId"
>;

const UNPAID = {
  chargeStatus: { in: ["PENDING", "FAILED"] },
} satisfies Prisma.OverageEventWhereInput;

/** Those of the case's booking, or of a payment named on the case: the booking's own, or the member's for the charge. */
async function caseChargesWhere(
  db: Pick<PrismaLike, "supportCaseSubject">,
  supportCase: ChargesCase,
): Promise<Prisma.OverageEventWhereInput> {
  const subjects = await db.supportCaseSubject.findMany({
    where: { caseId: supportCase.id, subjectType: "PAYMENT" },
    select: { subjectId: true },
  });
  const named = { id: { in: subjects.map((s) => s.subjectId) } };
  const booking = bookingPaymentWhere(supportCase);
  return {
    overageBehavior: "CHARGE_MEMBER",
    bookingUtilization: {
      payment: {
        deletedAt: null,
        AND: [
          financialPaymentScope(supportCase),
          {
            OR: [
              named,
              { childPayments: { some: named } },
              ...(booking ? [booking] : []),
            ],
          },
        ],
      },
    },
  };
}

/** The one of them with this id that is not paid, or null. */
export async function unpaidCaseCharge(
  db: Pick<PrismaLike, "supportCaseSubject" | "overageEvent">,
  supportCase: ChargesCase,
  overageEventId: string,
) {
  return db.overageEvent.findFirst({
    where: {
      AND: [
        await caseChargesWhere(db, supportCase),
        { ...UNPAID, id: overageEventId },
      ],
    },
    select: { id: true, marginalPaise: true, paymentId: true },
  });
}

const isDone = (after: unknown): boolean =>
  z.object({ status: z.literal("SUCCEEDED") }).safeParse(after).success;

/** What the case page shows: each charge still asked, and each one our team waived with why. */
export async function readCaseCharges(
  db: Pick<PrismaLike, "supportCaseSubject" | "overageEvent" | "opsActionLog">,
  supportCase: ChargesCase,
): Promise<
  {
    id: string;
    amountPaise: number;
    waivedAt: Date | null;
    reason: string | null;
  }[]
> {
  const rows = await db.overageEvent.findMany({
    where: {
      AND: [
        await caseChargesWhere(db, supportCase),
        {
          OR: [
            UNPAID,
            {
              chargeStatus: "REVERSED",
              chargeFailureReason: { in: WAIVED_REASONS },
            },
          ],
        },
      ],
    },
    orderBy: { id: "asc" },
    select: {
      id: true,
      marginalPaise: true,
      chargeStatus: true,
      reversedAt: true,
    },
  });
  const waived = rows.filter((row) => row.chargeStatus === "REVERSED");
  const log = waived.length
    ? await db.opsActionLog.findMany({
        where: {
          action: WAIVE_CHARGE_ACTION,
          targetKind: "OverageEvent",
          targetId: { in: waived.map((row) => row.id) },
          OR: ["SUCCEEDED", "REQUESTED"].map((status) => ({
            after: { path: ["status"], equals: status },
          })),
        },
        // A row whose last write failed after the waiver stays "REQUESTED" and still says why.
        orderBy: [{ createdAt: "desc" }],
        select: { targetId: true, reason: true, after: true },
      })
    : [];
  const reasonOf = (id: string): string | null => {
    const own = log.filter((entry) => entry.targetId === id);
    const done = own.find((entry) => isDone(entry.after));
    return (done ?? own[0])?.reason ?? null;
  };
  return rows.map((row) => ({
    id: row.id,
    amountPaise: row.marginalPaise,
    waivedAt: row.chargeStatus === "REVERSED" ? row.reversedAt : null,
    reason: row.chargeStatus === "REVERSED" ? reasonOf(row.id) : null,
  }));
}
