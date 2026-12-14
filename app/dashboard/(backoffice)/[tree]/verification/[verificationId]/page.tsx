import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { VerificationDecision } from "@/components/dashboard/backoffice/verification/VerificationDecision";
import { getVerificationItem } from "@/lib/api/operators";
import { requireBackofficePage } from "@/lib/auth-guard";
import { isId } from "@/schemas/common/id";

export const metadata: Metadata = { title: "Application — Familiarise" };

/** One expert application at its own URL; an id that names no application is the tree's not-found. */
export default async function BackofficeVerificationApplicationPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; verificationId: string }> }>) {
  const { tree, verificationId } = await params;
  await requireBackofficePage("users.verify", tree);
  if (!isId(verificationId)) notFound();
  const application = await getVerificationItem(verificationId);
  if (!application) notFound();
  // A fresh form per application: one applicant's marks and message never carry to the next.
  return (
    <VerificationDecision key={application.id} application={application} />
  );
}
