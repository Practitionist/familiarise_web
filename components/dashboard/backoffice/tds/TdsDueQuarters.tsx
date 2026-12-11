"use client";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/dashboard/ErrorState";
import {
  QUARTER_LABELS,
  tdsQuarterSchema,
  type TdsDueQuarter,
} from "@/lib/backoffice/tds-schemas";
import { formatCurrencyAmount } from "@/utils/formatting";

import type { FilingPeriod } from "./RecordFilingDialog";

const periodKey = (period: FilingPeriod) =>
  `${period.financialYear}-${period.quarter}`;

/** `FY 2026-27 Q2 (Jul–Sep)`. */
export function periodLabel(period: FilingPeriod): string {
  const quarter = tdsQuarterSchema.safeParse(period.quarter);
  const label = quarter.success
    ? QUARTER_LABELS[quarter.data]
    : `Q${period.quarter}`;
  return `FY ${period.financialYear} ${label}`;
}

function DueQuarter({
  due,
  onView,
  onRecord,
}: Readonly<{
  due: TdsDueQuarter;
  onView: (period: FilingPeriod) => void;
  /** Absent for a viewer who may not record a filing. */
  onRecord?: (period: FilingPeriod) => void;
}>) {
  const records = due.recordCount === 1 ? "record" : "records";
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 py-2">
      <p className="text-sm">
        <span className="font-medium">{periodLabel(due)}</span>
        <span className="text-muted-foreground">
          {" "}
          · {formatCurrencyAmount(due.tdsPaise, "INR")} withheld in{" "}
          {due.recordCount} {records} not filed
        </span>
      </p>
      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={() => onView(due)}>
          View quarter
        </Button>
        {onRecord && (
          <Button size="sm" onClick={() => onRecord(due)}>
            Record filing
          </Button>
        )}
      </div>
    </li>
  );
}

/**
 * What is waiting to be filed: every quarter that has ended and still holds
 * withholding with no filing recorded, oldest first.
 */
export function TdsDueQuarters({
  quarters,
  isLoading,
  isError,
  onRetry,
  onView,
  onRecord,
}: Readonly<{
  quarters: readonly TdsDueQuarter[] | undefined;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  onView: (period: FilingPeriod) => void;
  onRecord?: (period: FilingPeriod) => void;
}>) {
  if (isLoading) return <Skeleton className="h-10 w-full" />;
  if (isError || !quarters) {
    return (
      <ErrorState
        title="Couldn't load the quarters waiting to be filed"
        onRetry={onRetry}
      />
    );
  }
  if (quarters.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No closed quarter is waiting to be filed.
      </p>
    );
  }
  return (
    <section aria-labelledby="tds-due-heading">
      <h2 id="tds-due-heading" className="text-sm font-medium">
        Not yet filed
      </h2>
      <ul className="divide-y">
        {quarters.map((due) => (
          <DueQuarter
            key={periodKey(due)}
            due={due}
            onView={onView}
            onRecord={onRecord}
          />
        ))}
      </ul>
    </section>
  );
}
