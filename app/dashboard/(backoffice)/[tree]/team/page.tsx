import { requireBackofficePage } from "@/lib/auth-guard";
import { TeamPageClient } from "./TeamPageClient";

/** Everyone who can reach the back office. Staff may open it; only an admin is offered a change. */
export default async function BackofficeTeamPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // The page gates itself: the layout does not run again on client navigation.
  await requireBackofficePage("team.read", (await params).tree);
  return <TeamPageClient />;
}
