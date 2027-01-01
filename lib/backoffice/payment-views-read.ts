import type { Prisma } from "@prisma/client";

import type {
  PaymentViewPage,
  PaymentViewRow,
} from "@/lib/backoffice/payment-views-schema";
import { caseKeyOf } from "@/lib/support/case-key";
import prisma from "@/lib/prisma";
import { NO_ROW_ID, searchId } from "@/schemas/common/id";

const PERSON = { id: true, name: true, email: true } as const;

/** The one person a search names: their whole email, or their id. */
async function customerIdOf(search: string): Promise<string> {
  const id = searchId(search);
  if (id) return id;
  const user = await prisma.user.findFirst({
    where: { email: { in: [search, search.toLowerCase()] } },
    select: { id: true },
  });
  return user?.id ?? NO_ROW_ID;
}

/** One page of who opened whose payments, newest first. A name is read now, so an erased person has only the stand-in one. */
export async function readPaymentViews(args: {
  customer?: string;
  actorUserId?: string;
  skip: number;
  take: number;
}): Promise<PaymentViewPage> {
  const where: Prisma.PaymentViewLogWhereInput = {
    ...(args.customer && { customerUserId: await customerIdOf(args.customer) }),
    ...(args.actorUserId && {
      actorUserId: searchId(args.actorUserId) ?? NO_ROW_ID,
    }),
  };
  const [rows, total] = await Promise.all([
    prisma.paymentViewLog.findMany({
      where,
      orderBy: [{ viewedAt: "desc" }, { id: "desc" }],
      skip: args.skip,
      take: args.take,
    }),
    prisma.paymentViewLog.count({ where }),
  ]);
  const caseIds = rows.flatMap((r) => (r.caseId ? [r.caseId] : []));
  const [people, cases] = await Promise.all([
    prisma.user.findMany({
      where: {
        id: { in: rows.flatMap((r) => [r.actorUserId, r.customerUserId]) },
      },
      select: PERSON,
    }),
    caseIds.length > 0
      ? prisma.supportCase.findMany({
          where: { id: { in: caseIds } },
          select: { id: true, referenceNumber: true },
        })
      : [],
  ]);
  const person = new Map(people.map((p) => [p.id, p]));
  const caseOf = new Map(cases.map((c) => [c.id, c.referenceNumber]));
  const named = (id: string) =>
    person.get(id) ?? { id, name: null, email: null };
  return {
    total,
    views: rows.map((r): PaymentViewRow => ({
      id: r.id,
      viewedAt: r.viewedAt.toISOString(),
      screen: r.screen,
      staff: named(r.actorUserId),
      customer: named(r.customerUserId),
      supportCase:
        r.caseId && caseOf.has(r.caseId)
          ? {
              key: caseKeyOf({ kind: "case", id: r.caseId }),
              reference: caseOf.get(r.caseId) ?? null,
            }
          : null,
    })),
  };
}
