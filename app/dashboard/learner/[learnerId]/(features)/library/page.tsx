import { LibraryPage } from "@/components/dashboard/library/LibraryPage";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import prisma from "@/lib/prisma";

/** Library › Digital products | Session recordings | Session documents. */
export default async function LearnerLibraryRoute({
  params,
  searchParams,
}: Readonly<{
  params: Promise<{ learnerId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}>) {
  const { learnerId } = await params;
  const access = await requirePersonalProfileAccess("learner", learnerId);
  // An inspecting operator reads the profile owner's purchases, not their own.
  const buyerId = access.isInspecting
    ? ((
        await prisma.learnerProfile.findUnique({
          where: { id: learnerId },
          select: { userId: true },
        })
      )?.userId ?? null)
    : access.userId;
  return (
    <LibraryPage
      title="Library"
      basePath={`/dashboard/learner/${learnerId}/library`}
      tabs={["purchases", "recordings", "documents"]}
      owner={{
        kind: "personal",
        buyerId,
        learner: {
          learnerId,
          readerId: access.userId,
          skipSeed: access.isInspecting,
        },
      }}
      searchParams={await searchParams}
    />
  );
}
