"use client";

/**
 * Back-office (admin / staff) adapter onto the shared DashboardShell. The
 * sidebar hides below md like every other shell, and the mobile tabs + Menu
 * sheet reach every item.
 *
 * Access is enforced upstream in the server layout; this component is chrome
 * only. The nav and role label come from the capability context the layout
 * provides; identity arrives as server-resolved props (no useSession
 * first-render null → no hydration mismatch on the displayed name).
 */

import { useMemo } from "react";
import { usePathname } from "next/navigation";
import { UserRound } from "lucide-react";

import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { ContextSwitcher } from "@/components/dashboard/ContextSwitcher";
import { useDashboardBreadcrumbs } from "@/components/dashboard/breadcrumbs";
import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { useBackofficeNavCounts } from "@/components/dashboard/backoffice/useBackofficeNavCounts";
import { usePrefetchNavPaths } from "@/hooks/usePrefetchNavPaths";
import { signOutEverywhere } from "@/lib/auth/sign-out";
import { backofficeLandingHref } from "@/lib/backoffice/capability";
import { buildBackofficeDashboardNav } from "@/lib/dashboard/nav/backoffice";
import { flattenNav } from "@/lib/dashboard/nav/types";

/** The payment and dispute detail pages' lists live on the Money hub. */
const LIST_HOMES = {
  payments: "money/payments",
  disputes: "money/disputes",
} as const;

export interface OperatorDashboardShellProps {
  userName: string | null;
  userImage: string | null;
  /** ENABLE_TDS_ADMIN_VIEW, read by the server layout. */
  showTds?: boolean;
  /** Whether Approvals has a use, read by the server layout. */
  showApprovals?: boolean;
  children: React.ReactNode;
}

export function OperatorDashboardShell({
  userName,
  userImage,
  showTds = false,
  showApprovals = false,
  children,
}: Readonly<OperatorDashboardShellProps>) {
  const cap = useBackofficeCapability();
  const nav = useMemo(
    () => buildBackofficeDashboardNav(cap, { showTds, showApprovals }),
    [cap, showTds, showApprovals],
  );
  const roleLabel = cap.tree === "admin" ? "Admin" : "Staff";
  const pathname = usePathname() ?? "";
  // Queue badges on the nav and the mobile tabs. Home reads the detail body
  // for its tiles, so on Home the badges come from that one request.
  const { data: navCounts } = useBackofficeNavCounts({
    detail: cap.tree === "admin" && pathname === backofficeLandingHref(cap),
  });
  const badges = navCounts?.counts;
  const prefetchPaths = useMemo(
    () => [
      backofficeLandingHref(cap),
      ...nav.mobileTabs.map((p) => `${nav.basePath}/${p}`),
    ],
    [cap, nav],
  );
  usePrefetchNavPaths(prefetchPaths);

  // Crumb labels come from the nav itself: the last segment of each item
  // path maps to the item's name ("money/payments" → "Payments").
  const pageLabels = useMemo(() => {
    const labels: Record<string, string> = { money: "Money" };
    for (const item of flattenNav(nav)) {
      const segments = item.path.split("/");
      labels[segments.at(-1) as string] = item.name;
    }
    return labels;
  }, [nav]);

  const breadcrumbs = useDashboardBreadcrumbs({
    pathname,
    basePath: nav.basePath,
    pageLabels,
    listHrefs: LIST_HOMES,
  });

  const displayName = userName || "Operator";

  return (
    <DashboardShell
      kind="backoffice"
      nav={nav}
      badges={badges}
      switcher={<ContextSwitcher />}
      account={{
        name: displayName,
        image: userImage,
        roleLabel,
        // The avatar menu's "Settings": the operator's own profile page, in
        // the tree they are viewing. The sidebar has no item for it.
        settingsHref: `${nav.basePath}/settings`,
      }}
      onSignOut={() => void signOutEverywhere()}
      contextBar={{
        identity: {
          name: displayName,
          image: userImage,
          FallbackIcon: UserRound,
        },
        breadcrumbs,
      }}
      pathname={pathname}
    >
      {children}
    </DashboardShell>
  );
}
