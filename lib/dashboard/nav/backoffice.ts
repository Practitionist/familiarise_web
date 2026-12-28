import { buildBackofficeNav } from "@/lib/dashboard/backoffice-nav";
import type { BackofficeCapability } from "@/lib/backoffice/capability";

import type { DashboardNav } from "./types";

const MOBILE_TABS = ["home", "support", "appointments", "users"];

/** Adapts `buildBackofficeNav` to the shared shell. */
export function buildBackofficeDashboardNav(
  cap: BackofficeCapability,
): DashboardNav {
  const groups = buildBackofficeNav(cap);
  const paths = new Set(groups.flatMap((g) => g.items.map((i) => i.path)));
  return {
    basePath: cap.basePath,
    groups,
    // Staff answer requests rather than file them: the Help menu shows only
    // the public Help Center.
    support: null,
    mobileTabs: MOBILE_TABS.filter((p) => paths.has(p)),
  };
}
