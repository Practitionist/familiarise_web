import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";

import { PayoutsPageClient } from "./PayoutsPageClient";

/** Reads the server-only switch for bank transfers, so the page never says money is moving when it isn't. */
export default async function OrgPayoutsPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;
  return (
    <PayoutsPageClient orgId={orgId} livePayoutsEnabled={ENABLE_LIVE_PAYOUTS} />
  );
}
