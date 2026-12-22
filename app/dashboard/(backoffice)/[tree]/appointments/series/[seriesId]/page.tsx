import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { ClassSeriesPage } from "@/components/dashboard/backoffice/appointments/ClassSeriesPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { readClassSeries } from "@/lib/backoffice/class-series-read";
import { toPlain } from "@/lib/data/serialize";
import { isId } from "@/schemas/common/id";

export const metadata: Metadata = { title: "Class series — Familiarise" };

/** One class series at its own URL; an id that names no class is the tree's not-found. */
export default async function BackofficeClassSeriesPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; seriesId: string }> }>) {
  const { tree, seriesId } = await params;
  // The booking pages' gate and the series read's own.
  await requireBackofficePage(
    (holds) => holds("appointments.manage") && holds("classSeries.support"),
    tree,
  );
  if (!isId(seriesId)) notFound();
  const series = await readClassSeries(seriesId);
  if (!series) notFound();
  return <ClassSeriesPage series={toPlain(series)} />;
}
