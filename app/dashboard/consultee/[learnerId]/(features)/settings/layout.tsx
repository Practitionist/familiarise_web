"use client";

import { useParams } from "next/navigation";
import type { ReactNode } from "react";
import { SettingsLayout } from "@/components/dashboard/SettingsLayout";
import { useUser } from "../../UserContext";
import { learnerSettingsGroups } from "./settings";

/** Settings uses a grouped hub and a dedicated URL for each permitted form. */
export default function LearnerSettingsLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  const { learnerId } = useParams<{ learnerId: string }>();
  const { userDetails } = useUser();
  const ownsProfile = userDetails?.learnerProfileId === learnerId;
  const basePath = `/dashboard/consultee/${learnerId}/settings`;
  return (
    <SettingsLayout
      title="Settings"
      description={
        ownsProfile
          ? "Your account, notifications and learning profile"
          : undefined
      }
      groups={learnerSettingsGroups(learnerId, ownsProfile)}
      basePath={basePath}
    >
      {children}
    </SettingsLayout>
  );
}
