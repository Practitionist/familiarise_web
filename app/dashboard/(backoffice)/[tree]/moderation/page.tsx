import type { Metadata } from "next";

import { requireBackofficePage } from "@/lib/auth-guard";

import { ModerationPageClient } from "./ModerationPageClient";

export const metadata: Metadata = { title: "Moderation — Familiarise" };

/** Moderation, for both trees: reports and reported products. */
export default async function BackofficeModerationPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // The page gate: hiding the sidebar item is not access control.
  await requireBackofficePage("moderation.manage", (await params).tree);
  return <ModerationPageClient />;
}
