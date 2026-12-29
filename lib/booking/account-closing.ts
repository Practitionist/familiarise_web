import { Prisma } from "@prisma/client";
import { z } from "zod";

import { OPEN_ERASURE_STATUSES } from "@/lib/backoffice/queue-predicates";
import { BookingRuleError } from "@/lib/booking/booking-rule-error";
import type { Tx } from "@/lib/prisma";

const AccountRowsSchema = z.array(z.object({ closing: z.boolean() }));

/**
 * Refuses a new booking for a learner whose account is erased or has an open erasure request.
 * Every booking door calls it in the transaction that writes the booking, after its host-time
 * locks: the share lock makes the erasure's first write wait for this commit and then count the
 * booking, or this read wait for the erasure and see it.
 */
export async function assertAccountTakesBookingsInTx(
  tx: Pick<Tx, "$queryRaw">,
  userId: string,
): Promise<void> {
  // An account row that is gone is the foreign key's to refuse.
  const [account] = AccountRowsSchema.parse(
    await tx.$queryRaw(
      Prisma.sql`SELECT (u."erasedAt" IS NOT NULL OR EXISTS (SELECT 1 FROM "ErasureRequest" r WHERE r."userId" = u."id" AND r."status"::text IN (${Prisma.join(OPEN_ERASURE_STATUSES)}))) AS "closing" FROM "User" u WHERE u."id" = ${userId} FOR SHARE OF u`,
    ),
  );
  if (account?.closing) {
    throw new BookingRuleError(
      "ACCOUNT_CLOSING",
      "This account is being deleted, so it can't take new bookings. To keep it, open Settings, then Account, or contact support. You have not been charged.",
    );
  }
}
