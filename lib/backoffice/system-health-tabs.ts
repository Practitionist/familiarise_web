/**
 * The tabs of System health and who is shown each. Pure: no Prisma client.
 */

import type { BackofficeSurface } from "@/lib/auth/backoffice-permissions";

const SYSTEM_HEALTH_TABS = [
  "problems",
  "backlog",
  "incidents",
  "jobs",
] as const;
export type SystemHealthTab = (typeof SYSTEM_HEALTH_TABS)[number];

export const SYSTEM_HEALTH_TAB_LABEL: Record<SystemHealthTab, string> = {
  problems: "Problems",
  backlog: "Backlog",
  incidents: "Incidents",
  jobs: "All jobs",
};

/** The surface that controls jobs: the three job tabs, the run figures and the schedule switch. */
const JOB_SURFACE: BackofficeSurface = "systemJobs.manage";

/** The surface each tab's own read route requires, so a shown tab always loads. */
const TAB_SURFACE: Record<SystemHealthTab, BackofficeSurface> = {
  problems: JOB_SURFACE,
  backlog: JOB_SURFACE,
  incidents: "incidents.read",
  jobs: JOB_SURFACE,
};

type SurfaceCheck = (surface: BackofficeSurface) => boolean;

/** The tabs a viewer is shown, in page order; the first is the one the page opens on. */
export function systemHealthTabs(can: SurfaceCheck): SystemHealthTab[] {
  return SYSTEM_HEALTH_TABS.filter((tab) => can(TAB_SURFACE[tab]));
}

/** Whether a viewer may open the page at all: they are shown at least one tab. */
export function opensSystemHealth(can: SurfaceCheck): boolean {
  return systemHealthTabs(can).length > 0;
}

/** Whether any of the tabs reads job runs, so the page reads them only for a viewer shown one. */
export function showsJobTab(tabs: readonly SystemHealthTab[]): boolean {
  return tabs.some((tab) => TAB_SURFACE[tab] === JOB_SURFACE);
}
