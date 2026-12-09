import {
  buildBackofficeNav,
  type BackofficeNavOptions,
} from "@/lib/dashboard/backoffice-nav";
import type { BackofficeCapability } from "@/lib/backoffice/capability";

import type { DashboardNav } from "./types";

// Staff land on the Support inbox, so their tabs lead with it.
const MOBILE_TABS: Record<BackofficeCapability["tree"], string[]> = {
  admin: ["home", "support", "appointments", "money/payments"],
  staff: ["support", "appointments", "users", "moderation"],
};

/** Adapts `buildBackofficeNav` to the shared shell. */
export function buildBackofficeDashboardNav(
  cap: BackofficeCapability,
  options: BackofficeNavOptions = {},
): DashboardNav {
  const groups = buildBackofficeNav(cap, options);
  const paths = new Set(groups.flatMap((g) => g.items.map((i) => i.path)));
  return {
    basePath: cap.basePath,
    groups,
    // Staff answer requests rather than file them: the Help menu shows only
    // the public Help Center.
    support: null,
    mobileTabs: MOBILE_TABS[cap.tree].filter((p) => paths.has(p)),
  };
}
