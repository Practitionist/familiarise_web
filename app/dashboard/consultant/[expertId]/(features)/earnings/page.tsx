import {
  HydrationBoundary,
  QueryClient,
  dehydrate,
} from "@tanstack/react-query";

import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import { buildExpertEarningsPagePayloads } from "@/lib/data/expert-earnings-analytics";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { readExpertPayoutSetup } from "@/lib/data/expert-payout-setup";

import { EARNINGS_FETCH_CAP } from "@/lib/dashboard/earnings-state";

import { payoutSetupQueryKey } from "../settings/get-paid/payout-setup-keys";
import { EarningsTabs } from "./EarningsTabs";
import { PayoutStatusChip } from "./PayoutStatusChip";

type PageProps = {
  params: Promise<{ expertId: string }>;
};

/**
 * /dashboard/consultant/[expertId]/earnings — Summary · Activity · Analytics.
 *
 * This route was a client component until Analytics folded into it (ADR 19).
 * It is a server component now so the Analytics panel keeps the SSR prefetch it
 * had as its own page; since PR-Y (#1675) the Summary panel is seeded the same
 * way, so the tiles paint on first render.
 */
export default async function EarningsPage({ params }: Readonly<PageProps>) {
  const { expertId } = await params;
  // Ownership is enforced HERE, not by the layout: the layout is a client
  // component, so its check runs after this server render has already read
  // and streamed the data. See lib/auth/personal-dashboard-access.ts.
  await requirePersonalProfileAccess("expert", expertId);
  const queryClient = new QueryClient();

  // Keys MUST match the panels' useQuery keys exactly or hydration won't
  // apply. Both earnings seeds come from one pass over the reads they share.
  // A failed read degrades to a client-side fetch rather than crashing the page.
  const earnings = await buildExpertEarningsPagePayloads(expertId, {
    limit: EARNINGS_FETCH_CAP,
  }).catch(() => null);
  if (earnings) {
    // Mirrors EarningsSummaryPanel's fetch: the same cap, personal scope, and
    // the server-only flag the client cannot read.
    queryClient.setQueryData(["consultant-earnings", expertId], {
      ...earnings.summary,
      livePayoutsEnabled: ENABLE_LIVE_PAYOUTS,
    });
    queryClient.setQueryData(
      ["consultant-earnings-analytics", expertId],
      earnings.analytics,
    );
  }
  // #1527 — the header's payout-status chip reads the Get-paid seed. The
  // Analytics tab fetches its session list itself when opened.
  await queryClient
    .prefetchQuery({
      queryKey: payoutSetupQueryKey(expertId),
      queryFn: () => readExpertPayoutSetup(expertId),
    })
    .catch(() => undefined);

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <DashboardHeader
        title="Earnings & payouts"
        subtitle="When you get paid, and what each offering earns"
        actions={<PayoutStatusChip expertId={expertId} />}
      />
      <EarningsTabs expertId={expertId} />
    </HydrationBoundary>
  );
}
