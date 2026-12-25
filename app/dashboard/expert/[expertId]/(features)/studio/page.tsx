import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { PenLine, Plus } from "lucide-react";

import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import {
  ArticlesPanel,
  FilesPanel,
  ProductsPanel,
  RecordingsPanel,
} from "@/components/dashboard/studio/StudioPanels";
import { Button } from "@/components/ui/button";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import prisma from "@/lib/prisma";
import { getPersonalViewerZone } from "@/lib/time/viewer-zone-server";

/** The profile owner's user id: the session's own, or the one an operator is viewing. */
async function ownerId(
  expertId: string,
  access: { userId: string; isInspecting: boolean },
) {
  if (!access.isInspecting) return access.userId;
  const profile = await prisma.expertProfile.findUnique({
    where: { id: expertId },
    select: { userId: true },
  });
  if (!profile) notFound();
  return profile.userId;
}

/** Studio overview: what changed lately across files, recordings, products and articles. */
export default async function StudioPage({
  params,
}: Readonly<{ params: Promise<{ expertId: string }> }>) {
  const { expertId } = await params;
  const access = await requirePersonalProfileAccess("expert", expertId);
  const [userId, { zone }] = await Promise.all([
    ownerId(expertId, access),
    getPersonalViewerZone("expert", expertId),
  ]);
  const base = `/dashboard/expert/${expertId}`;
  const panel = { base, zone, userId };
  return (
    <>
      <DashboardHeader
        title="Studio"
        description="What changed lately across your files, recordings, products and articles."
        actions={
          access.isInspecting ? undefined : (
            <>
              <Button asChild variant="outline" className="min-h-10">
                <Link href={`${base}/blog?new=1`}>
                  <PenLine className="h-4 w-4" aria-hidden />
                  New article
                </Link>
              </Button>
              <Button asChild className="min-h-10">
                <Link href={`${base}/offerings/digital-product/new`}>
                  <Plus className="h-4 w-4" aria-hidden />
                  New product
                </Link>
              </Button>
            </>
          )
        }
      />
      <DashboardContent>
        <Suspense fallback={<PanelRowsSkeleton />}>
          <FilesPanel {...panel} />
        </Suspense>
        <Suspense fallback={<PanelRowsSkeleton />}>
          <RecordingsPanel {...panel} />
        </Suspense>
        {access.isInspecting ? (
          <p className="text-sm text-muted-foreground">
            Only the expert can see their products and articles here. Staff
            review them under Moderation and Blog submissions.
          </p>
        ) : (
          <>
            <Suspense fallback={<PanelRowsSkeleton />}>
              <ProductsPanel base={base} expertId={expertId} />
            </Suspense>
            <Suspense fallback={<PanelRowsSkeleton />}>
              <ArticlesPanel {...panel} />
            </Suspense>
          </>
        )}
      </DashboardContent>
    </>
  );
}
