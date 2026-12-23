/** The relay's store on real Postgres, limited to the rows of one test's recipients. */
import type { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import type { FailedEmailStore } from "../../jobs/email/retry-failed-emails";

/** Reads and writes only rows whose recipient ends with `domain`; batches are never due. */
export function scopedRelayStore(domain: string) {
  const scope = (where: Prisma.EmailOutboxWhereInput | undefined) => ({
    AND: [where ?? {}, { recipient: { endsWith: domain } }],
  });
  const store: FailedEmailStore = {
    user: prisma.user,
    emailSuppression: prisma.emailSuppression,
    emailSendingStop: prisma.emailSendingStop,
    $queryRaw: prisma.$queryRaw.bind(prisma),
    $transaction: (fn) =>
      prisma.$transaction((tx) =>
        fn({
          $queryRaw: tx.$queryRaw.bind(tx),
          emailOutbox: {
            updateMany: (args) =>
              tx.emailOutbox.updateMany({ ...args, where: scope(args.where) }),
          },
          emailBatchOutbox: tx.emailBatchOutbox,
        }),
      ),
    emailOutbox: {
      findMany: (args) =>
        prisma.emailOutbox.findMany({ ...args, where: scope(args.where) }),
      updateMany: (args) =>
        prisma.emailOutbox.updateMany({ ...args, where: scope(args.where) }),
    },
    emailBatchOutbox: {
      findMany: async () => [],
      updateMany: (args) => prisma.emailBatchOutbox.updateMany(args),
    },
  };
  return { store, scope };
}
