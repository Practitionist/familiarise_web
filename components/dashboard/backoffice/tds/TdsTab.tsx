"use client";

import { useQuery } from "@tanstack/react-query";
import { Download, Loader2 } from "lucide-react";
import { useMemo, useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { Button } from "@/components/ui/button";
import { ResponsiveTable } from "@/components/ui/responsive-table";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  financialYearSchema,
  getCurrentFY,
  getCurrentQuarter,
  QUARTER_LABELS,
  quarterlySummarySchema,
  recentFinancialYears,
  TDS_QUARTERS,
  tdsDueQuartersSchema,
  tdsQuarterPageSchema,
  tdsQuarterSchema,
  type TdsQuarter,
  type TdsQuarterRow,
  type TdsQuarterSummary,
} from "@/lib/backoffice/tds-schemas";
import { formatCurrencyAmount } from "@/utils/formatting";

import {
  RecordFilingDialog,
  TDS_QUARTER_QUERY_KEY,
  TDS_QUERY_KEY,
  type FilingPeriod,
} from "./RecordFilingDialog";
import { tdsQuarterColumns } from "./tds-columns";
import { periodLabel, TdsDueQuarters } from "./TdsDueQuarters";
import { downloadYearSummary } from "./year-summary-export";

const TDS_ENDPOINT = "/api/admin/tds";
const FILTER_KEYS = ["fy", "quarter"] as const;

interface Period {
  financialYear: string;
  quarter: TdsQuarter;
}

/** The quarter the URL names; an absent or malformed half is the one open in India now. */
function periodOf(
  filters: Record<string, string | null>,
  now: Date = new Date(),
): Period {
  const fy = financialYearSchema.safeParse(filters.fy);
  const quarter = tdsQuarterSchema.safeParse(filters.quarter ?? undefined);
  return {
    financialYear: fy.success ? fy.data : getCurrentFY(now),
    quarter: quarter.success ? quarter.data : getCurrentQuarter(now),
  };
}

/** Said under the table when the quarter holds more deductees than one read takes. */
const cappedNotice = (deductees: number) =>
  `Showing the first ${deductees.toLocaleString("en-IN")} deductees of this quarter. Search covers only these.`;

/** The quarter view's filters for what the URL holds; the CSV export sends the same. */
function tdsRequest(list: MoneyListParams): URLSearchParams {
  const { financialYear, quarter } = periodOf(list.filters);
  const params = new URLSearchParams({
    view: "quarter",
    fy: financialYear,
    quarter: String(quarter),
  });
  if (list.q) params.set("q", list.q);
  return params;
}

const tdsPaging = (page: number): Record<string, string> => ({
  page: String(page),
  pageSize: String(MONEY_PAGE_SIZE),
});

// A deductee has no page of its own.
const noRowHref = () => undefined;

const QUARTER_OPTIONS = TDS_QUARTERS.map((quarter) => ({
  value: String(quarter),
  label: QUARTER_LABELS[quarter],
}));

/** The recent years, and the URL's own year when it is older than those. */
function yearOptions(selected: string) {
  const years = new Set([...recentFinancialYears(), selected]);
  return [...years]
    .sort((a, b) => b.localeCompare(a))
    .map((fy) => ({ value: fy, label: `FY ${fy}` }));
}

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** The picked quarter's totals from the year's summary, and the action that records its filing. */
function QuarterTotals({
  summary,
  isLoading,
  isError,
  onRetry,
  onRecord,
}: Readonly<{
  summary: TdsQuarterSummary | undefined;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
  /** Absent for a viewer who may not record a filing. */
  onRecord?: () => void;
}>) {
  if (isLoading) return <Skeleton className="h-5 w-72" />;
  if (isError) {
    return (
      <ErrorState
        title="Couldn't load the quarter's totals"
        onRetry={onRetry}
      />
    );
  }
  if (!summary || summary.totalRecords === 0) return null;
  const unfiled = summary.unfiledRecords;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-muted-foreground">
        {plural(summary.totalConsultants, "deductee", "deductees")} ·{" "}
        {formatCurrencyAmount(summary.totalAmountCredited, "INR")} credited ·{" "}
        {formatCurrencyAmount(summary.totalTDSDeducted, "INR")} withheld ·{" "}
        {unfiled > 0
          ? `${plural(unfiled, "record", "records")} not filed`
          : "Filed"}
      </p>
      {onRecord && (
        <Button
          size="sm"
          variant={unfiled > 0 ? "default" : "outline"}
          onClick={onRecord}
        >
          {unfiled > 0 ? "Record filing" : "Update filing"}
        </Button>
      )}
    </div>
  );
}

/** Saves the year's one-line-per-deductee file for the deductees the search matches. */
function YearSummaryButton({
  financialYear,
  q,
  disabled,
}: Readonly<{ financialYear: string; q: string; disabled: boolean }>) {
  const { toast } = useToast();
  const [exporting, setExporting] = useState(false);
  const exportYear = async () => {
    setExporting(true);
    try {
      await downloadYearSummary(financialYear, q);
    } catch {
      toast({
        title: "The export did not finish",
        description: "A page of the year summary could not load. Try again.",
        variant: "destructive",
      });
    } finally {
      setExporting(false);
    }
  };
  return (
    <Button
      type="button"
      variant="outline"
      onClick={() => void exportYear()}
      disabled={disabled || exporting}
    >
      {exporting ? (
        <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
      ) : (
        <Download className="mr-2 h-4 w-4" aria-hidden />
      )}
      Export year summary
    </Button>
  );
}

/**
 * TDS withheld from payouts: the quarters waiting to be filed first, then one
 * quarter's deductees, picked by financial year and quarter in the URL.
 */
export function TdsTab() {
  const { basePath, can } = useBackofficeCapability();
  // Recording a filing is an admin action, taken from the admin tree.
  const canManage = can("tds.read") && basePath.startsWith("/dashboard/admin");
  const canOpenUsers = can("users.read");
  const canOpenOrganizations = can("organizations.manage");
  const [filing, setFiling] = useState<FilingPeriod | null>(null);

  const deductees = useMoneyList({
    endpoint: TDS_ENDPOINT,
    queryKey: TDS_QUARTER_QUERY_KEY,
    filterKeys: FILTER_KEYS,
    schema: tdsQuarterPageSchema,
    failure: "Failed to fetch the quarter's TDS",
    toRequest: tdsRequest,
    toPaging: tdsPaging,
    rowsOf: (page) => page.rows,
    totalOf: (page) => page.total,
    rowHref: noRowHref,
  });
  const { list } = deductees;
  const period = periodOf(list.filters);
  const { financialYear, quarter } = period;

  // Pending, not loading: a retry paused offline has no data and must not read as zero.
  const summary = useQuery({
    queryKey: [TDS_QUERY_KEY, "summary", financialYear],
    queryFn: async () =>
      readListBody(
        await fetch(`${TDS_ENDPOINT}?fy=${financialYear}`),
        quarterlySummarySchema,
        "Failed to fetch TDS summary",
      ),
  });
  const due = useQuery({
    queryKey: [TDS_QUERY_KEY, "due"],
    queryFn: async () =>
      readListBody(
        await fetch(`${TDS_ENDPOINT}?view=due`),
        tdsDueQuartersSchema,
        "Failed to fetch the quarters waiting to be filed",
      ),
  });

  const columns = useMemo(
    () => tdsQuarterColumns({ basePath, canOpenUsers, canOpenOrganizations }),
    [basePath, canOpenUsers, canOpenOrganizations],
  );
  // Another quarter's rows kept while this one loads would sit under this quarter's name.
  const answered = deductees.page;
  const otherQuarter =
    answered !== undefined &&
    (answered.financialYear !== financialYear || answered.quarter !== quarter);
  const quarters = summary.data?.quarters ?? [];
  const yearHasRecords = quarters.some((q) => q.totalRecords > 0);
  const clearSearch = () => list.setQ("");
  const viewQuarter = (to: FilingPeriod) =>
    list.setParams({
      q: "",
      filters: { fy: to.financialYear, quarter: String(to.quarter) },
    });

  return (
    <div className="space-y-6">
      <TdsDueQuarters
        quarters={due.data?.quarters}
        isLoading={due.isPending}
        isError={due.isError}
        onRetry={() => void due.refetch()}
        onView={viewQuarter}
        onRecord={canManage ? setFiling : undefined}
      />
      <section className="space-y-4" aria-label={periodLabel(period)}>
        <ResponsiveTable<TdsQuarterRow>
          toolbar={
            <div className="space-y-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <FilterBar
                  search={{
                    label: "Search deductees",
                    placeholder: "Name, email or last 4 of the PAN",
                    value: list.q,
                    onChange: list.setQ,
                  }}
                  selects={[
                    {
                      key: "fy",
                      label: "Financial year",
                      value: financialYear,
                      options: yearOptions(financialYear),
                      onChange: (value) => list.setFilter("fy", value),
                    },
                    {
                      key: "quarter",
                      label: "Quarter",
                      value: String(quarter),
                      options: QUARTER_OPTIONS,
                      onChange: (value) => list.setFilter("quarter", value),
                    },
                  ]}
                  canClear={Boolean(list.q)}
                  onClear={clearSearch}
                />
                <div className="flex flex-wrap gap-2">
                  <ExportCsvButton
                    endpoint={TDS_ENDPOINT}
                    filters={deductees.filterParams}
                  />
                  <YearSummaryButton
                    financialYear={financialYear}
                    q={list.q}
                    disabled={!yearHasRecords}
                  />
                </div>
              </div>
              <QuarterTotals
                summary={quarters.find((q) => q.quarter === quarter)}
                isLoading={summary.isPending}
                isError={summary.isError}
                onRetry={() => void summary.refetch({ cancelRefetch: false })}
                onRecord={canManage ? () => setFiling(period) : undefined}
              />
            </div>
          }
          columns={columns}
          rows={otherQuarter ? [] : deductees.rows}
          getRowId={(row) => row.id}
          currentRowId={deductees.currentRowId}
          isLoading={deductees.isLoading || otherQuarter}
          error={deductees.isError}
          onRetry={() => void deductees.refetch()}
          breakpoint="lg"
          empty={
            list.q ? (
              <NoResults onClear={clearSearch} />
            ) : (
              <EmptyState title="No TDS was withheld in this quarter" />
            )
          }
        />
        {!otherQuarter && deductees.total > 0 && (
          <TablePagination
            page={list.page}
            pageSize={MONEY_PAGE_SIZE}
            total={deductees.total}
            onPageChange={list.setPage}
          />
        )}
        {!otherQuarter &&
          answered !== undefined &&
          answered.cappedDeductees !== null && (
            <p className="text-xs text-muted-foreground">
              {cappedNotice(answered.cappedDeductees)}
            </p>
          )}
      </section>
      {filing && (
        <RecordFilingDialog
          key={`${filing.financialYear}-${filing.quarter}`}
          period={filing}
          onClose={() => setFiling(null)}
        />
      )}
    </div>
  );
}
