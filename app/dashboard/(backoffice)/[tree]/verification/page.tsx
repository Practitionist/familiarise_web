import { requireBackofficePage } from "@/lib/auth-guard";
import { VerificationPageClient } from "./VerificationPageClient";

/** The verification queues: expert applications and organizations. */
export default async function BackofficeVerificationPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  await requireBackofficePage("users.verify", (await params).tree);
  return <VerificationPageClient />;
}
