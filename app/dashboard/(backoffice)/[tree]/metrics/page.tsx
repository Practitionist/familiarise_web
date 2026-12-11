import { requireBackofficePage } from "@/lib/auth-guard";
import MetricsPageClient from "./MetricsPageClient";

/** Metrics: whether support is keeping up, in both trees. */
export default async function Page({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  await requireBackofficePage("analytics.read", (await params).tree);
  return <MetricsPageClient />;
}
