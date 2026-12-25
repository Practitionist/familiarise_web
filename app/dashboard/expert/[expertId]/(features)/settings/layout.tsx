"use client";

import { useQuery } from "@tanstack/react-query";
import { useParams, usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { useServerUserId } from "@/components/dashboard/ServerUserId";
import { SettingsLayout } from "@/components/dashboard/SettingsLayout";
import { useSession } from "@/lib/auth-client";
import { fetchUserDetails } from "@/lib/user";
import { settingsSectionGroups, settingsSectionHref } from "./settings";
import { useExpertSettingsStatus } from "./use-expert-settings-status";

/** Settings uses a grouped hub and a dedicated URL for each permitted form. */
export default function ExpertSettingsLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const { expertId } = useParams<{ expertId: string }>();
  const basePath = `/dashboard/expert/${expertId}`;
  const { data: session } = useSession();
  const serverUserId = useServerUserId();
  const userId = session?.user?.id ?? serverUserId;
  // The dashboard layout already reads this key; an unread one counts as the owner.
  const { data: userDetails } = useQuery({
    queryKey: ["user-details", userId],
    queryFn: () => fetchUserDetails(userId!),
    enabled: !!userId,
    staleTime: 5 * 60 * 1000,
  });
  const ownsProfile = userDetails
    ? userDetails.expertProfileId === expertId
    : true;
  // The statuses are the signed-in expert's own, so only their hub asks for them.
  const pathname = usePathname();
  const hubPath = `${basePath}/settings`;
  const status = useExpertSettingsStatus(
    expertId,
    session?.user?.expertProfileId === expertId && pathname === hubPath,
  ).data;
  const states = new Map(Object.entries(status?.sections ?? {}));
  const groups = settingsSectionGroups(ownsProfile).map((group) => ({
    title: group.title,
    sections: group.sections.map((section) => ({
      key: section.key,
      label: section.label,
      description: section.description || undefined,
      show: section.show,
      href: settingsSectionHref(basePath, section),
      status: states.get(section.key),
    })),
  }));
  const sections = groups.flatMap((group) => group.sections);
  const needs = (status?.needs ?? []).flatMap((need) => {
    const section = sections.find((s) => s.key === need.section);
    if (!section) return [];
    return [
      {
        sectionKey: need.section,
        title: need.title,
        section: section.label,
        action: need.action,
        href: need.anchor ? `${section.href}#${need.anchor}` : section.href,
      },
    ];
  });

  return (
    <SettingsLayout
      title="Settings"
      description={
        ownsProfile
          ? "Your account, public profile and business settings"
          : undefined
      }
      groups={groups}
      basePath={hubPath}
      wide
      needs={needs}
    >
      {children}
    </SettingsLayout>
  );
}
