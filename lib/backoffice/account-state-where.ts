import type { Prisma } from "@prisma/client";

import type { AccountState } from "@/lib/backoffice/account-status";
import { OPEN_ERASURE_WHERE } from "@/lib/backoffice/queue-predicates";

/** The accounts `accountStatusOf` gives `state`, as a list filter. */
export function accountStateWhere(
  state: AccountState,
  now: Date = new Date(),
): Prisma.UserWhereInput {
  const banned: Prisma.UserWhereInput = { banned: true, banExpires: null };
  const suspended: Prisma.UserWhereInput = {
    banned: true,
    banExpires: { gt: now },
  };
  const erasurePending: Prisma.UserWhereInput = {
    erasureRequests: { some: OPEN_ERASURE_WHERE },
  };
  switch (state) {
    case "ERASED":
      return { erasedAt: { not: null } };
    case "BANNED":
      return { erasedAt: null, ...banned };
    case "SUSPENDED":
      return { erasedAt: null, ...suspended };
    case "ERASURE_PENDING":
      return { erasedAt: null, ...erasurePending, NOT: [banned, suspended] };
    case "ACTIVE":
      return { erasedAt: null, NOT: [banned, suspended, erasurePending] };
  }
}
