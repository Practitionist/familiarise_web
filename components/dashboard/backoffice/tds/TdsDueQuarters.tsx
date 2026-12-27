"use client";

import {
  plural,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Button } from "@/components/ui/button";
import {
  QUARTER_LABELS,
  tdsQuarterSchema,
  type TdsDueQuarter,
} from "@/lib/backoffice/tds-schemas";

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

/**
 * What is waiting to be filed: every quarter that has ended and still holds
 * tax held back with no filing recorded, oldest first.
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
  /** Absent for a viewer who may not record a filing. */
  onRecord?: (period: FilingPeriod) => void;
}>) {
  const due = quarters ?? [];
  return (
    <ListPanel
      title="Not filed yet"
      loading={isLoading}
      failed={isError || (!isLoading && !quarters)}
      onRetry={onRetry}
      errorTitle="The quarters still to be filed could not be loaded"
      isEmpty={due.length === 0}
      empty={
        <EmptyState
          title="Every finished quarter is filed"
          description="A quarter shows here once it ends with tax we held back and have not filed."
        />
      }
    >
      {due.map((quarter) => (
        <ListRow
          roomy
          key={periodKey(quarter)}
          title={periodLabel(quarter)}
          detail={`${rupees(quarter.tdsPaise)} held back, in ${plural(quarter.recordCount, "record")} not filed`}
          actions={
            <>
              <Button variant="ghost" onClick={() => onView(quarter)}>
                Look at it
              </Button>
              {onRecord && (
                <Button variant="outline" onClick={() => onRecord(quarter)}>
                  Say it’s filed
                </Button>
              )}
            </>
          }
        />
      ))}
    </ListPanel>
  );
}
