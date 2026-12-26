import { HydrationBoundary } from "@tanstack/react-query";

import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { PersonalLibrary } from "@/components/dashboard/library/PersonalLibrary";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { readDocumentLibrary } from "@/lib/data/document-library";
import { libraryKeys } from "@/lib/documents/query-keys";
import { parseLibraryQuery } from "@/lib/library/library-query";
import { seedLibraryPage } from "@/lib/library/library-seed";
import { getPersonalViewerZone } from "@/lib/time/viewer-zone-server";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

export default async function ExpertDocumentsRoute({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ expertId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { expertId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  const viewerZone = await getPersonalViewerZone("expert", expertId);
  const seed = await seedLibraryPage({
    name: "documents:expert",
    queryKey: libraryKeys.personal("documents", "expert", expertId),
    searchParams: await searchParams,
    // An inspecting operator's list is read by the route as the profile's owner.
    skip: access.isInspecting,
    read: () =>
      readDocumentLibrary({
        userId: access.userId,
        owner: { kind: "personal", side: "expert" },
        query: parseLibraryQuery(() => null),
      }),
  });
  return (
    <>
      <DashboardHeader
        title="Session documents"
        description="Files your learners share for review, your replies, and every earlier version."
      />
      <DashboardContent>
        <DisplayZoneProvider zone={viewerZone.zone}>
          <HydrationBoundary state={seed}>
            <PersonalLibrary
              tree="expert"
              profileId={expertId}
              artifact="documents"
            />
          </HydrationBoundary>
        </DisplayZoneProvider>
      </DashboardContent>
    </>
  );
}
