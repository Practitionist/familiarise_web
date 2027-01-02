"use client";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { LinkTabs } from "@/components/dashboard/LinkTabs";

/** The two parts of the activity log; only an administrator may read who opened money records, so staff see no tabs. */
export function ActivityLogTabs({
  current,
}: Readonly<{ current: "done" | "opened" }>) {
  const { basePath, can } = useBackofficeCapability();
  if (!can("compliance.manage")) return null;
  const href = {
    done: `${basePath}/money/audit`,
    opened: `${basePath}/money/audit?view=opened`,
  };
  return (
    <LinkTabs
      current={href[current]}
      tabs={[
        { label: "What was done", href: href.done },
        { label: "Who opened money records", href: href.opened },
      ]}
    />
  );
}
