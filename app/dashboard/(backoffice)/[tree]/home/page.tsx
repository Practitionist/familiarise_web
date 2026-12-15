import { redirect } from "next/navigation";

import { requireBackofficePage } from "@/lib/auth-guard";
import { backofficeLandingHref } from "@/lib/backoffice/capability";

import AdminHomePageClient from "./AdminHomePageClient";

export default async function AdminHomePage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // Sidebar hiding is not access control: the page gates itself.
  const { cap } = await requireBackofficePage(
    "users.read",
    (await params).tree,
  );
  // Home is admin's; the staff console opens on the Support inbox.
  if (cap.tree === "staff") redirect(backofficeLandingHref(cap));
  return <AdminHomePageClient />;
}
