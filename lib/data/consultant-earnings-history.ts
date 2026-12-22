import "server-only";

import { EarningStatus, type Prisma } from "@prisma/client";

import type { KeysetCursor } from "@/lib/csv/keyset-export";
import { bucketOf, type EarningBucket } from "@/lib/dashboard/earnings-state";
import {
  toEarningRow,
  type ConsultantEarningRow,
} from "@/lib/data/consultant-earnings-analytics";
import { getConsultantEarningsAfter } from "@/lib/payments/payouts";

/**
 * One page of the expert's personal earnings, newest first, after `cursor`:
 * the rows and scope the Earnings page shows, for one bucket or created in one window.
 */
export async function readPersonalEarningsPage(
  expertProfileId: string,
  filter: { bucket?: EarningBucket; createdAt?: { gte: Date; lt: Date } },
  cursor: KeysetCursor | null,
  take: number,
): Promise<{ rows: ConsultantEarningRow[]; nextCursor: KeysetCursor | null }> {
  const where: Prisma.ExpertEarningsWhereInput & { expertProfileId: string } = {
    expertProfileId,
    payment: { organizationId: null },
  };
  if (filter.bucket) {
    where.status = {
      in: Object.values(EarningStatus).filter(
        (status) => bucketOf(status) === filter.bucket,
      ),
    };
  }
  if (filter.createdAt) where.createdAt = filter.createdAt;
  const page = await getConsultantEarningsAfter(where, cursor, take);
  return { rows: page.rows.map(toEarningRow), nextCursor: page.nextCursor };
}
