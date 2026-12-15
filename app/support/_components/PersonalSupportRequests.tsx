import { SupportRequestsPage } from "@/components/dashboard/shared/support/SupportRequestsPage";

/** The personal trees' Support cases route body, shared by both trees. */
export function PersonalSupportRequests({
  tree,
  profileId,
}: Readonly<{
  tree: "consultant" | "consultee";
  profileId: string;
}>) {
  return <SupportRequestsPage basePath={`/dashboard/${tree}/${profileId}`} />;
}
