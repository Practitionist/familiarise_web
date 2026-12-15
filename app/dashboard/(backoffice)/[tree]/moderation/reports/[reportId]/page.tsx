import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ReportDecision } from "@/components/dashboard/backoffice/moderation/ReportDecision";
import { requireBackofficePage } from "@/lib/auth-guard";
import prisma from "@/lib/prisma";
import { isId } from "@/schemas/common/id";

export const metadata: Metadata = { title: "Report — Familiarise" };

/** One report at its own URL; an id that names no report is the tree's not-found. */
export default async function BackofficeReportPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; reportId: string }> }>) {
  const { tree, reportId } = await params;
  await requireBackofficePage("moderation.manage", tree);
  if (!isId(reportId)) notFound();
  const report = await prisma.moderationReport.findUnique({
    where: { id: reportId },
    select: { id: true },
  });
  if (!report) notFound();
  return <ReportDecision reportId={report.id} />;
}
