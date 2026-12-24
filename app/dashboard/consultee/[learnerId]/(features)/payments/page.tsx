import { Suspense } from "react";
import { notFound } from "next/navigation";
import {
  HydrationBoundary,
  QueryClient,
  dehydrate,
} from "@tanstack/react-query";
import prisma from "@/lib/prisma";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import {
  readLearnerPayments,
  type PaymentHistoryFilter,
  type PaymentHistoryRange,
} from "@/lib/data/learner-payments";
import { PageSkeleton } from "@/components/dashboard/DashboardSkeletons";
import { PaymentsTab } from "./PaymentsTab";
import { learnerPaymentsKey } from "./payments-query";

type SearchParams = Record<string, string | string[] | undefined>;

type PageProps = {
  params: Promise<{ learnerId: string }>;
  searchParams: Promise<SearchParams>;
};

/**
 * /dashboard/consultee/[learnerId]/payments — Needs you · History · Credits.
 *
 * #1675 X1 — this was the only money surface with no SSR seed. The page now
 * reads through the same `lib/data` function the API route answers with and
 * hydrates react-query, so the first paint carries the rows and the client
 * query only revalidates. #1527 — the seeded page is the one the URL names.
 */
export default async function PaymentsPage({
  params,
  searchParams,
}: Readonly<PageProps>) {
  const { learnerId } = await params;
  // Ownership is enforced HERE, not by the layout: the layout is a client
  // component, so its check runs after this server render has already read
  // and streamed the data. See lib/auth/personal-dashboard-access.ts.
  const access = await requirePersonalProfileAccess("learner", learnerId);
  // The owner's payments are the session user's; only an inspecting operator
  // needs the profile row to find whose payments to read.
  let userId = access.userId;
  if (access.isInspecting) {
    const profile = await prisma.learnerProfile.findUnique({
      where: { id: learnerId },
      select: { userId: true },
    });
    if (!profile) notFound();
    userId = profile.userId;
  }

  return (
    <Suspense fallback={<PageSkeleton />}>
      <SeededPayments
        learnerId={learnerId}
        userId={userId}
        searchParams={await searchParams}
      />
    </Suspense>
  );
}

async function SeededPayments({
  learnerId,
  userId,
  searchParams,
}: Readonly<{
  learnerId: string;
  userId: string;
  searchParams: SearchParams;
}>) {
  const first = (key: string) => {
    const value = searchParams[key];
    return (Array.isArray(value) ? value[0] : value) ?? null;
  };
  // The same parse the client's useListParams runs (hooks/useListParams is a
  // client module, so it cannot be called here), so the keys match.
  const rawPage = Number.parseInt(first("page") ?? "1", 10);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const status = first("status") || null;
  const range = first("range") || null;
  const queryClient = new QueryClient();
  // Personal pin (ADR 19): org-funded transactions belong to the org
  // dashboard's money views. prefetchQuery swallows a failed read, so the
  // client falls back to its own fetch and its error state.
  await queryClient.prefetchQuery({
    queryKey: learnerPaymentsKey(learnerId, page, status, range),
    queryFn: () =>
      readLearnerPayments({
        learnerId,
        userId,
        orgScope: { kind: "personal" },
        query: {
          page,
          status: status as PaymentHistoryFilter | null,
          range: range as PaymentHistoryRange | null,
        },
      }),
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <PaymentsTab learnerId={learnerId} />
    </HydrationBoundary>
  );
}
