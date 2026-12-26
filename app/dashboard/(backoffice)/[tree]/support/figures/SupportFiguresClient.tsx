"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { Section } from "@/components/dashboard/Section";
import { Stat, StatRow, StatSkeleton } from "@/components/dashboard/Stat";
import {
  ResponsiveTable,
  type ResponsiveColumn,
} from "@/components/ui/responsive-table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useListParams } from "@/hooks/useListParams";
import {
  countLabel,
  durationWords,
  rateLabel,
} from "@/lib/backoffice/support-metrics-format";
import {
  DEFAULT_METRICS_PERIOD_DAYS,
  METRICS_COHORT_CAP,
  METRICS_PERIOD_DAYS,
  readMetricsPeriodDays,
  supportMetricsSchema,
  type MetricsPeriodDays,
  type SupportMetrics,
  type SupportMetricsPersonRow,
  type SupportMetricsSelfServe,
} from "@/lib/backoffice/support-metrics-schema";

const FILTER_KEYS = ["days"] as const;
const NONE = "—";
const SKELETON_KEYS = ["first", "second", "third", "fourth"] as const;

async function fetchMetrics(days: MetricsPeriodDays): Promise<SupportMetrics> {
  const res = await fetch(`/api/staff/metrics?days=${days}`);
  if (!res.ok) throw new Error("Failed to load metrics");
  return supportMetricsSchema.parse(await res.json());
}

const medianLabel = (ms: number | null) =>
  ms === null ? NONE : durationWords(ms);

/** What the first-reply rate left out, said only when it left something out. */
function firstReplyHint(firstReply: SupportMetrics["firstReply"]): string {
  const parts = ["Of the cases opened in this period"];
  if (firstReply.stillWithinTarget > 0) {
    parts.push(
      `${countLabel(firstReply.stillWithinTarget)} still within target`,
    );
  }
  if (firstReply.notJudged > 0) {
    parts.push(`${countLabel(firstReply.notJudged)} not judged`);
  }
  return parts.join(" · ");
}

/** How many cases the first-reply figures leave out because staff opened them. */
const staffOpenedLine = (cases: number) =>
  cases === 1
    ? "1 case opened by staff is not counted here."
    : `${countLabel(cases)} cases opened by staff are not counted here.`;

function FirstReplyHint({
  firstReply,
}: Readonly<{ firstReply: SupportMetrics["firstReply"] }>) {
  return (
    <>
      <span className="block">{firstReplyHint(firstReply)}</span>
      {firstReply.staffOpened > 0 && (
        <span className="block">{staffOpenedLine(firstReply.staffOpened)}</span>
      )}
    </>
  );
}

function resolutionHint(resolution: SupportMetrics["resolution"]): string {
  const base = "Of the cases resolved in this period";
  return resolution.notJudged > 0
    ? `${base} · ${countLabel(resolution.notJudged)} not judged`
    : base;
}

function StatSkeletons() {
  return (
    <StatRow>
      {SKELETON_KEYS.map((key) => (
        <StatSkeleton key={key} />
      ))}
    </StatRow>
  );
}

function PeriodSelect({
  days,
  onChange,
}: Readonly<{
  days: MetricsPeriodDays;
  onChange: (days: MetricsPeriodDays) => void;
}>) {
  return (
    <Select
      value={String(days)}
      onValueChange={(value) => onChange(readMetricsPeriodDays(value))}
    >
      <SelectTrigger className="sm:w-[160px]" aria-label="Period">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {METRICS_PERIOD_DAYS.map((option) => (
          <SelectItem key={option} value={String(option)}>
            Last {option} days
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function SupportFigures({ metrics }: Readonly<{ metrics: SupportMetrics }>) {
  const { firstReply, resolution, reopened } = metrics;
  if (metrics.opened === 0 && metrics.resolved === 0) {
    return <EmptyState title="No cases in this period." />;
  }
  return (
    <div className="space-y-4">
      <StatRow columns={2} stackOnPhone>
        <Stat
          label="First reply within target"
          value={rateLabel(firstReply.met, firstReply.judged) ?? NONE}
          hint={<FirstReplyHint firstReply={firstReply} />}
        />
        <Stat
          label="Resolved within target"
          value={rateLabel(resolution.met, resolution.judged) ?? NONE}
          hint={resolutionHint(resolution)}
        />
      </StatRow>
      <StatRow columns={3} stackOnPhone>
        <Stat
          label="Median first reply"
          value={medianLabel(firstReply.medianMs)}
          hint={`${countLabel(firstReply.replied)} cases replied to`}
        />
        <Stat
          label="Median time to resolve"
          value={medianLabel(resolution.medianMs)}
          hint="From reaching staff to resolved"
        />
        <Stat
          label="Reopened within 7 days"
          value={rateLabel(reopened.within7Days, reopened.resolutions) ?? NONE}
          hint="Of the resolutions made in this period"
        />
        <Stat label="Cases opened" value={countLabel(metrics.opened)} />
        <Stat label="Cases resolved" value={countLabel(metrics.resolved)} />
      </StatRow>
    </div>
  );
}

function SelfServeFigures({
  figures,
}: Readonly<{ figures: SupportMetricsSelfServe }>) {
  if (figures.flows === 0) {
    return <EmptyState title="No help flows in this period." />;
  }
  return (
    <StatRow columns={3} stackOnPhone>
      <Stat
        label="Solved without staff"
        value={rateLabel(figures.solved, figures.flows) ?? NONE}
        hint="Help flows that ended without a case"
      />
      <Stat
        label="Passed to staff"
        value={countLabel(figures.passedToStaff)}
        hint="Help flows that ended in a case"
      />
      <Stat
        label="Came back within 7 days"
        value={rateLabel(figures.cameBack, figures.people) ?? NONE}
        hint="People a help flow settled who contacted support again"
      />
    </StatRow>
  );
}

const personKey = (row: SupportMetricsPersonRow) =>
  row.operator?.id ?? "unassigned";

const PERSON_COLUMNS: ResponsiveColumn<SupportMetricsPersonRow>[] = [
  {
    key: "person",
    header: "Assigned to",
    primary: true,
    cell: (row) =>
      row.operator ? <PersonCell person={row.operator} /> : "Unassigned",
  },
  {
    key: "resolved",
    header: "Resolved",
    cell: (row) => countLabel(row.resolved),
  },
  {
    key: "medianFirstReply",
    header: "Median first reply",
    cell: (row) => medianLabel(row.medianFirstReplyMs),
  },
  {
    key: "replied",
    header: "Cases replied to",
    cell: (row) => countLabel(row.replied),
  },
];

function MetricsBody({ metrics }: Readonly<{ metrics: SupportMetrics }>) {
  return (
    <>
      {metrics.capped && (
        <p className="text-sm text-muted-foreground">
          This period has more than {countLabel(METRICS_COHORT_CAP)} cases or
          help flows, so the figures count the earliest{" "}
          {countLabel(METRICS_COHORT_CAP)}.
        </p>
      )}
      <Section title="Support cases">
        <SupportFigures metrics={metrics} />
      </Section>
      {metrics.selfServe && (
        <Section title="Self-serve help">
          <SelfServeFigures figures={metrics.selfServe} />
        </Section>
      )}
      {metrics.byPerson && (
        <Section
          title="By current assignee"
          description="Each case is counted under the person it is assigned to now."
        >
          <ResponsiveTable
            columns={PERSON_COLUMNS}
            rows={metrics.byPerson}
            getRowId={personKey}
            empty={<EmptyState title="No cases in this period." />}
          />
        </Section>
      )}
    </>
  );
}

/** Is support keeping up, over the period the URL names. */
export default function SupportFiguresClient() {
  const { basePath } = useBackofficeCapability();
  const list = useListParams({ filterKeys: FILTER_KEYS });
  const days = readMetricsPeriodDays(list.filters.days);
  const query = useQuery({
    queryKey: ["staff-metrics", days],
    queryFn: () => fetchMetrics(days),
    staleTime: 2 * 60 * 1000,
    placeholderData: keepPreviousData,
  });
  const setDays = (next: MetricsPeriodDays) =>
    list.setFilter(
      "days",
      next === DEFAULT_METRICS_PERIOD_DAYS ? null : String(next),
    );

  return (
    <>
      <PageHeader
        title="How support is doing"
        back={{ href: `${basePath}/support`, label: "Support" }}
        actions={<PeriodSelect days={days} onChange={setDays} />}
      />
      <DashboardContent>
        {query.isError && (
          <ErrorState
            title="These figures could not be loaded"
            onRetry={() => void query.refetch()}
          />
        )}
        {query.isLoading && <StatSkeletons />}
        {query.data && !query.isError && <MetricsBody metrics={query.data} />}
      </DashboardContent>
    </>
  );
}
