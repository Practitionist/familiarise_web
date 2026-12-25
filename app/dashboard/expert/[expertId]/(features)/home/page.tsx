import { Suspense } from "react";
import {
  HydrationBoundary,
  QueryClient,
  dehydrate,
} from "@tanstack/react-query";
import HomePageClient from "./HomePageClient";
import { OperatorHomeHeader } from "./OperatorHomeHeader";
import { PersonalHomeSkeleton } from "@/components/dashboard/home/HomeSkeleton";
import { DashboardHeader } from "@/components/dashboard/PageScaffold";
import { NeedsYouCard } from "@/components/dashboard/NeedsYouCard";
import { getSession } from "@/lib/auth-server";
import { getExpertDashboard } from "@/lib/data/expert-dashboard";
import { getNeedsYouSummary } from "@/lib/data/needs-you";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { getPersonalViewerZone } from "@/lib/time/viewer-zone-server";

type PageProps = {
  params: Promise<{ expertId: string }>;
};

// The page stays FIRST in this file on purpose. The suspended sections below
// hold the reads, and __tests__/security/personal-dashboard-ssr-ownership.test.ts
// asserts the ownership guard appears ahead of them in source order. Runtime
// ordering is guaranteed regardless — the guard is awaited before the JSX
// naming those sections is returned, so neither can start early — but keeping
// the source in the same order keeps that invariant cheap to verify.
export default async function HomePage({ params }: Readonly<PageProps>) {
  const { expertId } = await params;
  // Ownership is enforced HERE, not by the layout: the layout is a client
  // component, so its check runs after this server render has already read
  // and streamed the data. See lib/auth/personal-dashboard-access.ts.
  //
  // This await deliberately stays OUTSIDE the Suspense boundaries. It is the
  // authorization gate, and streaming chrome before it resolves would paint
  // dashboard shell for someone who is about to be redirected.
  const access = await requirePersonalProfileAccess("expert", expertId);

  // Free: requirePersonalProfileAccess above already resolved this exact call,
  // and getSession is React.cache'd per render, so both share one entry.
  const session = await getSession();
  // An ADMIN/STAFF inspecting someone else's dashboard would otherwise be
  // greeted by their OWN name, since the session is the viewer's. Inspectors
  // get OperatorHomeHeader, which names the expert from the layout's cached profile.
  const firstName = session?.user?.name?.split(" ")[0];

  return (
    <>
      {/* Real text outside every boundary, so first paint does not wait on data. */}
      {access.isInspecting ? (
        <OperatorHomeHeader expertId={expertId} />
      ) : (
        <DashboardHeader
          title={firstName ? `Welcome back, ${firstName}` : "Welcome back"}
          subtitle="What needs you, and what's next."
        />
      )}
      <Suspense fallback={<PersonalHomeSkeleton withHeader={false} />}>
        <DashboardSection
          expertId={expertId}
          viewerIsOwner={!access.isInspecting}
          // Owner only: the summary counts the viewer's own memberships.
          // No skeleton, since the card is usually empty.
          elsewhere={
            access.isInspecting ? null : (
              <Suspense fallback={null}>
                <NeedsYouSection userId={access.userId} expertId={expertId} />
              </Suspense>
            )
          }
        />
      </Suspense>
    </>
  );
}

/** Requests waiting in other dashboards. A failed read hides the card, never the page. */
async function NeedsYouSection({
  userId,
  expertId,
}: Readonly<{ userId: string; expertId: string }>) {
  const needsYou = await getNeedsYouSummary(userId, expertId).catch(() => null);
  if (!needsYou) return null;
  return <NeedsYouCard summary={needsYou} />;
}

/**
 * Prefetches the dashboard under the client query's key. The prefetch and the
 * dehydrate stay together: dehydrate only captures what has resolved.
 */
async function DashboardSection({
  expertId,
  viewerIsOwner,
  elsewhere,
}: Readonly<{
  expertId: string;
  viewerIsOwner: boolean;
  elsewhere: React.ReactNode;
}>) {
  const queryClient = new QueryClient();
  // The Appointments page reads it the same way, so both show one clock time.
  const viewerZone = await getPersonalViewerZone("expert", expertId);
  // A failed read falls back to the client fetch and its own error state.
  await queryClient
    .prefetchQuery({
      queryKey: ["expert-dashboard", expertId],
      queryFn: () => getExpertDashboard(expertId),
    })
    .catch(() => undefined);

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <HomePageClient
        expertId={expertId}
        viewerZone={viewerZone}
        viewerIsOwner={viewerIsOwner}
        elsewhere={elsewhere}
      />
    </HydrationBoundary>
  );
}
