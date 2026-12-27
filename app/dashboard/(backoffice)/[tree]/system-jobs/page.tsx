import type { Metadata } from "next";
import type { ReactNode } from "react";

import { UrlSectionTabs } from "@/components/dashboard/backoffice/money/money-parts";
import { EmailPanel } from "@/components/dashboard/backoffice/system-health/EmailPanel";
import { IncidentsTab } from "@/components/dashboard/backoffice/system-health/IncidentsTab";
import { RunEnvironmentFilter } from "@/components/dashboard/backoffice/system-health/RunEnvironmentFilter";
import { SystemBacklog } from "@/components/dashboard/backoffice/system-health/SystemBacklog";
import { SystemHealthBanners } from "@/components/dashboard/backoffice/system-health/SystemHealthBanners";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { SystemJobsPanel } from "@/components/dashboard/SystemJobsPanel";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";
import { jobLines, problemLines } from "@/lib/backoffice/job-health";
import {
  defaultMetricsEnvironment,
  metricsEnvironmentSchema,
  readJobRunMetrics,
  type JobRunMetrics,
  type MetricsEnvironment,
} from "@/lib/backoffice/job-run-metrics";
import {
  opensSystemHealth,
  showsJobTab,
  SYSTEM_HEALTH_TAB_LABEL,
  systemHealthTabs,
  type SystemHealthTab,
} from "@/lib/backoffice/system-health-tabs";
import {
  fleetSwitchView,
  readFleetSwitchValue,
  type FleetSwitchView,
} from "@/lib/cron/fleet-switch-read";
import type { SystemJobRow } from "@/lib/cron/job-categories";
import { systemJobRows } from "@/lib/cron/job-catalog";
import { readSendingStopView } from "@/lib/email/sending-stop";
import type { SendingStopView } from "@/lib/email/sending-stop-copy";
import prisma from "@/lib/prisma";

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

/** Sending as System health shows it, or null when the read failed: the page then claims nothing. */
async function emailStopOrNull(): Promise<SendingStopView | null> {
  try {
    return await readSendingStopView(prisma, new Date());
  } catch (err) {
    console.warn(
      "[system-health] sending stop read failed:",
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/** What the job tabs, the banners and the Problems count read. */
interface JobHealth {
  ownEnvironment: MetricsEnvironment;
  environment: MetricsEnvironment;
  metrics: JobRunMetrics | null;
  fleet: FleetSwitchView | null;
  emailStop: SendingStopView | null;
  /** Paused or held: nothing runs on its own, so a job past its budget is not a problem. */
  schedulePaused: boolean;
  jobs: SystemJobRow[];
  problems: number;
}

/** The run figures and the schedule switch, read together so the Problems count and its table agree. */
async function readJobHealth(
  env: string | string[] | undefined,
): Promise<JobHealth> {
  const ownEnvironment = defaultMetricsEnvironment();
  const environment = metricsEnvironmentSchema.catch(ownEnvironment).parse(env);
  const [metrics, fleet, emailStop] = await Promise.all([
    metricsOrNull(environment),
    fleetSwitchOrNull(),
    emailStopOrNull(),
  ]);
  const schedulePaused = fleet !== null && !fleet.netlifyTickerRuns;
  const jobs = systemJobRows();
  const problems = problemLines(jobLines(jobs, metrics, schedulePaused)).length;
  return {
    ownEnvironment,
    environment,
    metrics,
    fleet,
    emailStop,
    schedulePaused,
    jobs,
    problems,
  };
}

/** How many wait on a tab, where the page already knows it. */
function tabCount(tab: SystemHealthTab, health: JobHealth | null) {
  if (tab === "problems") return health?.problems;
  return tab === "jobs" ? health?.jobs.length : undefined;
}

/** One tab's body. A job tab is shown only to a viewer the job figures were read for. */
function TabBody({
  tab,
  health,
  canDeclare,
}: Readonly<{
  tab: SystemHealthTab;
  health: JobHealth | null;
  canDeclare: boolean;
}>) {
  if (tab === "incidents") return <IncidentsTab canDeclare={canDeclare} />;
  if (!health) return null;
  if (tab === "backlog") return <SystemBacklog />;
  return (
    <>
      <SystemJobsPanel
        view={tab === "jobs" ? "all" : "problems"}
        jobs={health.jobs}
        metrics={health.metrics}
        environment={health.environment}
        schedulePaused={health.schedulePaused}
      />
      {tab === "problems" && health.emailStop && (
        <EmailPanel view={health.emailStop} />
      )}
    </>
  );
}

/** Production reads its own runs; another deploy may look at any. */
function environmentLinks(health: JobHealth | null): ReactNode {
  if (!health || health.ownEnvironment === "production") return null;
  return (
    <RunEnvironmentFilter
      environment={health.environment}
      environments={metricsEnvironmentSchema.options}
    />
  );
}

/**
 * Job problems, stuck work, declared outages and every job, one tab each. A viewer is shown the tabs their role may read, and the job
 * figures and the schedule switch are read only for a viewer shown a job tab.
 */
export default async function BackofficeSystemHealthPage({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ tree: string }>;
  searchParams: Promise<{ env?: string | string[] }>;
}>) {
  const { cap } = await requireBackofficePage(
    opensSystemHealth,
    (await params).tree,
  );
  const tabs = systemHealthTabs((surface) => can(cap, surface));
  const health = showsJobTab(tabs)
    ? await readJobHealth((await searchParams).env)
    : null;
  const canDeclare = can(cap, "incidents.declare");
  return (
    <>
      {/* A viewer with no job tab is shown the outages alone, under that name. */}
      <PageHeader
        title={health ? "System health" : "Outages"}
        description={
          health
            ? "What runs by itself, what got stuck, and when our side broke."
            : "Times our side broke, and what we did for the people in a session."
        }
        actions={environmentLinks(health)}
      />
      <DashboardContent>
        {health && (
          <SystemHealthBanners
            fleet={health.fleet}
            emailStop={health.emailStop}
          />
        )}
        <UrlSectionTabs
          tabs={tabs.map((tab) => ({
            value: tab,
            label: SYSTEM_HEALTH_TAB_LABEL[tab],
            count: tabCount(tab, health),
            content: (
              <TabBody tab={tab} health={health} canDeclare={canDeclare} />
            ),
          }))}
        />
      </DashboardContent>
    </>
  );
}
