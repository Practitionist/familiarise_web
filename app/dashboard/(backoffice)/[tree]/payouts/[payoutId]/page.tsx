import { PayoutPage } from "@/components/dashboard/backoffice/payouts/PayoutPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";

export default async function BackofficePayoutPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; payoutId: string }> }>) {
  const { tree, payoutId } = await params;
  await requireBackofficePage("payouts.read", tree);
  return (
    <PayoutPage payoutId={payoutId} livePayoutsEnabled={ENABLE_LIVE_PAYOUTS} />
  );
}
