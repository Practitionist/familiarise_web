"use client";

import { useQuery } from "@tanstack/react-query";
import { SettingsIcon } from "lucide-react";
import { use, type ReactNode } from "react";
import type { TExpertProfile } from "types/expert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DashboardErrorBoundary } from "@/components/DashboardErrorBoundary";
import { EmptyState } from "@/components/dashboard/DataCard";
import { DashboardContent } from "@/components/dashboard/PageScaffold";
import { SettingsBodySkeleton } from "@/components/dashboard/DashboardSkeletons";
import { fetchExpertData } from "../../utils/fetchHelpers";
import { expertSettingsQueryKey } from "./settings";

/**
 * Loads the expert profile a section edits and renders the four states
 * (skeleton, error, empty, data) once, so each section page is only its body.
 */
export function ExpertSettingsLoader({
  expertId,
  children,
  skeleton = <SettingsBodySkeleton />,
}: {
  expertId: string;
  children: (expert: TExpertProfile) => ReactNode;
  /** Shown while loading, in the shape of the section's body. */
  skeleton?: ReactNode;
}) {
  const {
    data: expert,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: expertSettingsQueryKey(expertId),
    queryFn: () => fetchExpertData(expertId),
    staleTime: 5 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: 2,
  });

  if (isLoading) return skeleton;

  if (error) {
    return (
      <Card>
        <CardContent className="py-6">
          <EmptyState
            icon={SettingsIcon}
            title="Couldn't load your profile"
            description={
              error.message || "Failed to load your profile. Please try again."
            }
            action={
              <Button
                type="button"
                variant="outline"
                onClick={() => void refetch()}
              >
                Retry
              </Button>
            }
          />
        </CardContent>
      </Card>
    );
  }

  if (!expert) {
    return (
      <Card>
        <CardContent className="py-6">
          <EmptyState
            icon={SettingsIcon}
            title="No profile yet"
            description="We could not find an expert profile for this account."
          />
        </CardContent>
      </Card>
    );
  }

  return <DashboardErrorBoundary>{children(expert)}</DashboardErrorBoundary>;
}

/**
 * A hub section page whose body edits the expert profile: resolves the
 * route param, pads the content and runs the loader above.
 */
export function ExpertSettingsSectionPage({
  params,
  children,
}: {
  params: Promise<{ expertId: string }>;
  children: (expert: TExpertProfile) => ReactNode;
}) {
  const { expertId } = use(params);
  return (
    <DashboardContent>
      <ExpertSettingsLoader expertId={expertId}>
        {children}
      </ExpertSettingsLoader>
    </DashboardContent>
  );
}
