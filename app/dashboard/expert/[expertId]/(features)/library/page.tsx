import Link from "next/link";
import { redirect } from "next/navigation";

import { LibraryPage } from "@/components/dashboard/library/LibraryPage";
import { Panel } from "@/components/dashboard/Panel";
import { Button } from "@/components/ui/button";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { attendedTabRedirect } from "@/lib/dashboard/library-tabs";
import prisma from "@/lib/prisma";

/**
 * My purchases: the expert as a buyer. Attended sessions are in the learner
 * Library of the owner's learner profile, when they have one.
 */
export default async function ExpertPurchasesRoute({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ expertId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { expertId } = await params;
  await requirePersonalProfileAccess("expert", expertId);
  const owner = await prisma.expertProfile.findUnique({
    where: { id: expertId },
    select: {
      userId: true,
      user: { select: { learnerProfile: { select: { id: true } } } },
    },
    relationLoadStrategy: "join",
  });
  const learnerId = owner?.user.learnerProfile?.id ?? null;
  const query = await searchParams;
  const elsewhere = attendedTabRedirect(query, learnerId);
  if (elsewhere) redirect(elsewhere);
  return (
    <LibraryPage
      title="My purchases"
      basePath={`/dashboard/expert/${expertId}/library`}
      tabs={["purchases"]}
      owner={{
        kind: "personal",
        buyerId: owner?.userId ?? null,
        learner: null,
      }}
      searchParams={query}
      note={
        learnerId ? (
          <Panel padded>
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
              <p className="min-w-0 flex-1 basis-60">
                Sessions you attended are in your learner dashboard, with their
                recordings and files.
              </p>
              <Button asChild variant="outline" className="min-h-10">
                <Link href={`/dashboard/learner/${learnerId}/library`}>
                  Open learner library
                </Link>
              </Button>
            </div>
          </Panel>
        ) : null
      }
    />
  );
}
