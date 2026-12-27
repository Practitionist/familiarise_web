import { requireBackofficePage } from "@/lib/auth-guard";

import HomePageClient from "./HomePageClient";

export default async function BackofficeHomePage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // Sidebar hiding is not access control: the page gates itself.
  await requireBackofficePage("users.read", (await params).tree);
  return <HomePageClient />;
}
