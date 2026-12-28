"use client";

import { useParams, usePathname } from "next/navigation";
import type { ReactNode } from "react";

import { SettingsLayout } from "@/components/dashboard/SettingsLayout";
import { workspaceSettingsGroups } from "@/lib/dashboard/nav/workspace";

/** The front page draws itself; each form behind it has its own address. */
export default function WorkspaceSettingsLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const { orgWorkspaceId } = useParams<{ orgWorkspaceId: string }>();
  const basePath = `/dashboard/org-workspace/${orgWorkspaceId}/settings`;
  if (usePathname() === basePath) return children;
  return (
    <SettingsLayout
      title="Workspace settings"
      description="How this page works for you. Each organisation has its own settings."
      groups={workspaceSettingsGroups(orgWorkspaceId)}
      basePath={basePath}
    >
      {children}
    </SettingsLayout>
  );
}
