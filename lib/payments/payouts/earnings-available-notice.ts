import type { Tx } from "@/lib/prisma";
import { istDateKey } from "@/lib/compliance/ist-period";
import { goHref } from "@/lib/dashboard/go";
import { stageEarningsAvailableBells } from "@/lib/novu/service";
import { getAppUrl } from "@/lib/url";

export interface ReleasedEarning {
  expertProfileId: string;
  expertSharePaise: number;
  refundedSharePaise: number;
  expertProfile: { userId: string };
}

/**
 * Stages one "earnings available" bell per expert whose earnings this release
 * claimed, summing each row's share less refunds; at most one per expert per IST day.
 */
export async function stageEarningsAvailableNotices(
  tx: Pick<Tx, "notificationOutbox" | "user">,
  released: ReadonlyArray<ReleasedEarning>,
  now: Date,
): Promise<void> {
  const byExpert = new Map<
    string,
    { userId: string; expertProfileId: string; amountPaise: number }
  >();
  for (const row of released) {
    const net = Math.max(0, row.expertSharePaise - row.refundedSharePaise);
    const entry = byExpert.get(row.expertProfileId) ?? {
      userId: row.expertProfile.userId,
      expertProfileId: row.expertProfileId,
      amountPaise: 0,
    };
    entry.amountPaise += net;
    byExpert.set(row.expertProfileId, entry);
  }
  const announced = [...byExpert.values()].filter((e) => e.amountPaise > 0);
  if (announced.length === 0) return;
  await stageEarningsAvailableBells(tx, announced, {
    dayKey: istDateKey(now),
    dashboardUrl: `${getAppUrl()}${goHref("expert", "earnings")}`,
  });
}
