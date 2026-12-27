"use client";

import { useQuery } from "@tanstack/react-query";
import { Download, Loader2 } from "lucide-react";
import { useState } from "react";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ExportCsvButton } from "@/components/dashboard/backoffice/ExportCsvButton";
import {
  Figures,
  ListTools,
  plural,
  rupees,
} from "@/components/dashboard/backoffice/money/money-parts";
import {
  MONEY_PAGE_SIZE,
  useMoneyList,
  type MoneyListParams,
} from "@/components/dashboard/backoffice/money/useMoneyList";
import {
  ListPanel,
  ListRow,
} from "@/components/dashboard/backoffice/record-parts";
import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import {
  DEDUCTEE_KIND_LABEL,
  maskedPan,
  tdsFilingLabel,
} from "@/lib/backoffice/tds-display";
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

import {
  RecordFilingDialog,
  TDS_QUARTER_QUERY_KEY,
  TDS_QUERY_KEY,
  type FilingPeriod,
} from "./RecordFilingDialog";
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

/** Said under the list when the quarter holds more payees than one read takes. */
const cappedNotice = (deductees: number) =>
  `This shows the first ${deductees.toLocaleString("en-IN")} people and organisations of the quarter, and search covers only these.`;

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
  if (isError)
    return (
      <p role="alert" className="text-sm text-rose-700">
        The quarter’s totals could not be loaded.{" "}
        <button type="button" className="underline" onClick={onRetry}>
          Try again
        </button>
      </p>
    );
  if (!summary || summary.totalRecords === 0) return null;
  const unfiled = summary.unfiledRecords;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="text-sm text-muted-foreground">
        {plural(
          summary.totalExperts,
          "person or organisation",
          "people and organisations",
        )}{" "}
        · {rupees(summary.totalAmountCredited)} earned ·{" "}
        {rupees(summary.totalTDSDeducted)} held back ·{" "}
        {unfiled > 0 ? `${plural(unfiled, "record")} not filed` : "all filed"}
      </p>
      {onRecord && (
        <Button variant="outline" onClick={onRecord}>
          {unfiled > 0 ? "Say it’s filed" : "Change the filing"}
        </Button>
      )}
    </div>
  );
}

/** The masked PAN and, for an expert, whether it was checked. */
function panWords(row: TdsQuarterRow): string {
  const pan = maskedPan(row.panLast4);
  if (!pan) return "no PAN on file";
  if (row.isPanVerified === null) return `PAN ${pan}`;
  return `PAN ${pan}, ${row.isPanVerified ? "checked" : "not checked"}`;
}

/** One payee's quarter: what they earned, what was held back and the papers for it. */
function DeducteeRow({
  row,
  href,
}: Readonly<{ row: TdsQuarterRow; href: string | undefined }>) {
  const papers = [
    row.challans.length > 0 && `Challan ${row.challans.join(", ")}`,
    row.certificates.length > 0 && `Certificate ${row.certificates.join(", ")}`,
  ].filter(Boolean);
  return (
    <ListRow
      roomy
      href={href}
      title={
        row.name ??
        (row.kind === "EXPERT" ? "Removed user" : "Unnamed organisation")
      }
      detail={
        <>
          <span className="block">
            {DEDUCTEE_KIND_LABEL[row.kind]}
            {row.email && ` · ${row.email}`} · {panWords(row)}
            {row.sections.length > 0 && ` · section ${row.sections.join(", ")}`}
          </span>
          {papers.length > 0 && (
            <span className="block">{papers.join(" · ")}</span>
          )}
        </>
      }
      meta={
        <Figures
          amount={rupees(row.tdsPaise)}
          hint={`of ${rupees(row.creditedPaise)}`}
        >
          <StatusBadge
            label={tdsFilingLabel(row)}
            tone={row.unfiledCount === 0 ? "success" : "warning"}
          />
        </Figures>
      }
    />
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
        title: "The download didn’t finish",
        description: "Part of the year could not be loaded. Try again.",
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
      Download the year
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

  const hrefOf = (row: TdsQuarterRow): string | undefined => {
    if (row.kind === "EXPERT")
      return canOpenUsers && row.userId
        ? `${basePath}/users/${encodeURIComponent(row.userId)}`
        : undefined;
    return canOpenOrganizations && row.organizationId
      ? `${basePath}/organizations/${encodeURIComponent(row.organizationId)}`
      : undefined;
  };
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
    <>
      <TdsDueQuarters
        quarters={due.data?.quarters}
        isLoading={due.isPending}
        isError={due.isError}
        onRetry={() => void due.refetch()}
        onView={viewQuarter}
        onRecord={canManage ? setFiling : undefined}
      />
      <div>
        <ListPanel
          title={periodLabel(period)}
          filters={
            <div className="space-y-3">
              <ListTools
                filters={
                  <FilterBar
                    search={{
                      label: "Search people and organisations",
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
                }
                download={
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
                }
              />
              <QuarterTotals
                summary={quarters.find((q) => q.quarter === quarter)}
                isLoading={summary.isPending}
                isError={summary.isError}
                onRetry={() => void summary.refetch({ cancelRefetch: false })}
                onRecord={canManage ? () => setFiling(period) : undefined}
              />
            </div>
          }
          loading={deductees.isLoading || otherQuarter}
          failed={deductees.isError}
          onRetry={() => void deductees.refetch()}
          errorTitle="The quarter could not be loaded"
          isEmpty={deductees.rows.length === 0}
          empty={
            list.q ? (
              <NoResults onClear={clearSearch} />
            ) : (
              <EmptyState
                title="No tax was held back in this quarter"
                description="It shows here once a payout in the quarter has tax taken off."
              />
            )
          }
          pagination={
            otherQuarter
              ? undefined
              : {
                  page: list.page,
                  pageSize: MONEY_PAGE_SIZE,
                  total: deductees.total,
                  onPageChange: list.setPage,
                }
          }
        >
          {deductees.rows.map((row) => (
            <DeducteeRow key={row.id} row={row} href={hrefOf(row)} />
          ))}
        </ListPanel>
        {!otherQuarter &&
          answered !== undefined &&
          answered.cappedDeductees !== null && (
            <p className="mt-3 px-1 text-[13px] text-muted-foreground">
              {cappedNotice(answered.cappedDeductees)}
            </p>
          )}
      </div>
      {filing && (
        <RecordFilingDialog
          key={`${filing.financialYear}-${filing.quarter}`}
          period={filing}
          onClose={() => setFiling(null)}
        />
      )}
    </>
  );
}
