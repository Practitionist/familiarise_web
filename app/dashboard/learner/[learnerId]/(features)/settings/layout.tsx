"use client";

import { useQuery } from "@tanstack/react-query";
import { useParams, usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { SettingsLayout } from "@/components/dashboard/SettingsLayout";
import { createLearnerQueries } from "@/lib/dashboard-queries";
import { useUser } from "../../UserContext";
import { isLearningProfileEmpty, learnerSettingsGroups } from "./settings";

/** Settings uses a grouped hub and a dedicated URL for each permitted form. */
export default function LearnerSettingsLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const { learnerId } = useParams<{ learnerId: string }>();
  const { userDetails } = useUser();
  const ownsProfile = userDetails?.learnerProfileId === learnerId;
  const basePath = `/dashboard/learner/${learnerId}/settings`;
  // Only the owner's own front page says where the learning profile stands.
  const pathname = usePathname();
  const { data: profile } = useQuery({
    ...createLearnerQueries(learnerId).settings,
    enabled: ownsProfile && pathname === basePath,
  });
  const empty =
    ownsProfile && profile !== undefined && isLearningProfileEmpty(profile);
  const groups = learnerSettingsGroups(learnerId, ownsProfile).map((group) => ({
    ...group,
    sections: group.sections.map((section) => ({
      ...section,
      status:
        section.key === "profile" && empty
          ? { label: "Not filled in yet", tone: "neutral" as const }
          : undefined,
    })),
  }));
  return (
    <SettingsLayout
      title="Settings"
      description={
        ownsProfile
          ? "Your account, notifications and learning profile"
          : undefined
      }
      groups={groups}
      basePath={basePath}
      wide
    >
      {children}
    </SettingsLayout>
  );
}
