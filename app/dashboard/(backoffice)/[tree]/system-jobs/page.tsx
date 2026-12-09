import type { Metadata } from "next";

import { IncidentsTab } from "@/components/dashboard/backoffice/system-health/IncidentsTab";
import { RunEnvironmentFilter } from "@/components/dashboard/backoffice/system-health/RunEnvironmentFilter";
import { SystemBacklog } from "@/components/dashboard/backoffice/system-health/SystemBacklog";
import { SystemHealthBanners } from "@/components/dashboard/backoffice/system-health/SystemHealthBanners";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { SystemJobsPanel } from "@/components/dashboard/SystemJobsPanel";
import { UrlTabs } from "@/components/dashboard/UrlTabs";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";
import { jobLines, problemLines } from "@/lib/backoffice/job-health";
import {
  defaultMetricsEnvironment,
  metricsEnvironmentSchema,
  readJobRunMetrics,
  type MetricsEnvironment,
} from "@/lib/backoffice/job-run-metrics";
import {
  fleetSwitchView,
  readFleetSwitchValue,
  type FleetSwitchView,
} from "@/lib/cron/fleet-switch-read";
import { systemJobRows } from "@/lib/cron/job-catalog";

export const metadata: Metadata = { title: "System health — Familiarise" };

async function metricsOrNull(environment: MetricsEnvironment) {
  try {
    return await readJobRunMetrics(environment);
  } catch (err) {
    console.warn(
      "[system-health] run metrics read failed:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/** The page waits this long for the schedule switch, then renders without it. */
const FLEET_READ_BUDGET_MS = 1_500;

/** The schedule switch the scheduler reads, or null when it cannot be read in time: the page then claims nothing. */
async function fleetSwitchOrNull(): Promise<FleetSwitchView | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      readFleetSwitchValue(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("timed out")),
          FLEET_READ_BUDGET_MS,
        );
      }),
    ]);
    return fleetSwitchView(value);
  } catch (err) {
    console.warn(
      "[system-health] schedule switch read failed:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Job problems, the stuck-work backlog, declared incidents and every job, one tab each. */
export default async function BackofficeSystemHealthPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ tree: string }>;
  searchParams: Promise<{ env?: string | string[] }>;
}>) {
  const { cap } = await requireBackofficePage(
    "systemJobs.manage",
    (await params).tree,
  );
  const ownEnvironment = defaultMetricsEnvironment();
  const environment = metricsEnvironmentSchema
    .catch(ownEnvironment)
    .parse((await searchParams).env);
  const [metrics, fleet] = await Promise.all([
    metricsOrNull(environment),
    fleetSwitchOrNull(),
  ]);
  // Paused or held: nothing runs on its own, so a job past its budget is not a problem.
  const schedulePaused = fleet !== null && !fleet.netlifyTickerRuns;
  const jobs = systemJobRows();
  const problems = problemLines(jobLines(jobs, metrics, schedulePaused)).length;
  return (
    <>
      <PageHeader
        title="System health"
        actions={
          // Production reads its own runs; another deploy may look at any.
          ownEnvironment !== "production" && (
            <RunEnvironmentFilter
              environment={environment}
              environments={metricsEnvironmentSchema.options}
            />
          )
        }
      />
      <DashboardContent>
        <SystemHealthBanners fleet={fleet} />
        <UrlTabs
          defaultValue="problems"
          tabs={[
            {
              value: "problems",
              label: problems > 0 ? `Problems (${problems})` : "Problems",
              content: (
                <SystemJobsPanel
                  view="problems"
                  jobs={jobs}
                  metrics={metrics}
                  environment={environment}
                  schedulePaused={schedulePaused}
                />
              ),
            },
            { value: "backlog", label: "Backlog", content: <SystemBacklog /> },
            {
              value: "incidents",
              label: "Incidents",
              content: (
                <IncidentsTab canDeclare={can(cap, "incidents.declare")} />
              ),
            },
            {
              value: "jobs",
              label: "All jobs",
              content: (
                <SystemJobsPanel
                  view="all"
                  jobs={jobs}
                  metrics={metrics}
                  environment={environment}
                  schedulePaused={schedulePaused}
                />
              ),
            },
          ]}
        />
      </DashboardContent>
    </>
  );
}
