"use client";

import { useSearchParams } from "next/navigation";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import {
  ClassSeriesDoors,
  useClassSeries,
} from "@/components/dashboard/backoffice/money/ClassSeriesDoors";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import type { ClassSeriesView } from "@/lib/backoffice/class-series-types";
import { eventStatusBadge } from "@/lib/labels/session-labels";
import { OperatorTime } from "@/lib/time/operator-time";
import { recordListCrumb } from "@/lib/dashboard/backoffice-record-crumbs";

/**
 * One class series at its own URL: its title, how far through its sessions it
 * is and when the next one starts, then every action on the series.
 */
export function ClassSeriesPage({
  series,
}: Readonly<{ series: ClassSeriesView }>) {
  const { basePath } = useBackofficeCapability();
  // The list's own params ride through the booking's URL and back.
  const carried = useSearchParams().toString();
  const listQuery = carried ? `?${carried}` : "";
  const view = useClassSeries(series.classId, series).data ?? series;
  const next = view.upcoming[0];

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumbs={[
          recordListCrumb(
            "booking",
            basePath,
            `${basePath}/appointments${listQuery}`,
          ),
          {
            label: view.title,
            href: `${basePath}/appointments/${encodeURIComponent(view.appointmentId)}${listQuery}`,
          },
          { label: "Class series" },
        ]}
        title={view.title}
        meta={
          <>
            <StatusBadge {...eventStatusBadge(view.status)} />
            <span>
              {view.series.delivered} of {view.series.N} sessions delivered
            </span>
            <span>
              {next ? (
                <>
                  Next session <OperatorTime value={next.startsAt} />
                </>
              ) : (
                "No session ahead"
              )}
            </span>
            <CopyId value={view.classId} label="Class ID" />
          </>
        }
      />
      <ClassSeriesDoors classId={series.classId} initial={series} />
    </div>
  );
}
