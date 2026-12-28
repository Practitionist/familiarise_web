import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";

import { PayoutPage } from "./PayoutPage";

export default async function OrgPayoutPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; payoutId: string }> }>) {
  const { orgId, payoutId } = await params;
  return (
    <PayoutPage
      orgId={orgId}
      payoutId={payoutId}
      livePayoutsEnabled={ENABLE_LIVE_PAYOUTS}
    />
  );
}
