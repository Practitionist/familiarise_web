"use client";

import { LinkTabs } from "@/components/dashboard/LinkTabs";

import { useOrgRole } from "./useOrgRole";

/** Offerings holds what the organisation sells, its files and who co-hosts it. */
export function OfferingsTabs({
  orgId,
  current,
}: Readonly<{ orgId: string; current: "offers" | "files" | "cohosts" }>) {
  const base = `/dashboard/organization/${orgId}/catalog`;
  return (
    <LinkTabs
      current={current === "offers" ? base : `${base}/${current}`}
      tabs={[
        { label: "What you offer", href: base },
        { label: "Files", href: `${base}/files` },
        { label: "Co-hosts", href: `${base}/cohosts` },
      ]}
    />
  );
}

/** Activity log holds what changed and, for `consent.read`, data permissions. */
export function ActivityLogTabs({
  orgId,
  current,
}: Readonly<{ orgId: string; current: "log" | "consent" }>) {
  const { can } = useOrgRole(orgId);
  const base = `/dashboard/organization/${orgId}/audit`;
  return (
    <LinkTabs
      current={current === "log" ? base : `${base}/consent`}
      tabs={[
        { label: "What changed", href: base },
        ...(can("consent.read")
          ? [{ label: "Data permissions", href: `${base}/consent` }]
          : []),
      ]}
    />
  );
}
