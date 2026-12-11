import type { Metadata } from "next";

import { NeedsAttentionInbox } from "@/components/dashboard/backoffice/NeedsAttentionInbox";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";
import { readNeedsAttention } from "@/lib/backoffice/needs-attention";

export const metadata: Metadata = { title: "Stuck work — Familiarise" };

/** Stuck work per queue, behind the System Jobs gate; an admin refunds a parked capture to source in place. */
export default async function BackofficeStuckWorkPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  const { cap } = await requireBackofficePage(
    "systemJobs.manage",
    (await params).tree,
  );
  const queues = await readNeedsAttention();
  return (
    <>
      <PageHeader
        title="Stuck work"
        description="Stuck items in each watched queue: the oldest and the newest, with the total. Act on them from the linked pages; a parked capture is refunded to source here."
      />
      <DashboardContent>
        <NeedsAttentionInbox
          queues={queues}
          basePath={cap.basePath}
          canRefund={can(cap, "refunds.manage")}
        />
      </DashboardContent>
    </>
  );
}
