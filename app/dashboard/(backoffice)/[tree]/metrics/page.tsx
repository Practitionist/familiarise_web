import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";
import MetricsPageClient from "./MetricsPageClient";

/** Metrics: support-queue health and the platform totals, in both trees. */
export default async function Page({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  const { cap } = await requireBackofficePage(
    "analytics.read",
    (await params).tree,
  );
  // The self-serve figures come from an admin-only read.
  return <MetricsPageClient showSelfServe={can(cap, "systemJobs.manage")} />;
}
