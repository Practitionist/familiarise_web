import {
  HydrationBoundary,
  QueryClient,
  dehydrate,
} from "@tanstack/react-query";
import { notFound } from "next/navigation";
import { Suspense } from "react";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import {
  getOrgAppointments,
  getOrgMemberAppointments,
} from "@/lib/data/org-appointments";
import { readOrgPendingRequests } from "@/lib/data/org-pending-requests";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Skeleton } from "@/components/ui/skeleton";
import StreamProvider from "@/providers/StreamProvider";

import { AppointmentsPageClient } from "./AppointmentsPageClient";
import {
  MyAppointmentsClient,
  type MyAppointmentItem,
} from "./MyAppointmentsClient";
import { PayerRequestsView } from "./PayerRequestsView";
import { SponsoredSeatsSection } from "./SponsoredSeatsSection";
import { AppointmentTabs, type AppointmentTab } from "./AppointmentTabs";

/** Which tab the URL asks for, falling back to "mine" when not allowed. */
function resolveTab(
  sp: { tab?: string; scope?: string },
  available: AppointmentTab[],
): AppointmentTab {
  // `?scope=everyone` predates the tabs; old links keep working.
  const requested = sp.tab ?? sp.scope;
  return available.find((t) => t === requested) ?? "mine";
}

/** The tab body's own skeleton; the header stays put above it. */
function TabBodySkeleton() {
  return (
    <div
      className="space-y-3"
      aria-busy="true"
      aria-label="Loading appointments"
    >
      {[0, 1, 2].map((i) => (
        <Skeleton key={i} className="h-16 w-full rounded-lg" />
      ))}
    </div>
  );
}

/** One tab's server read + list. */
async function AppointmentsTabBody({
  tab,
  orgId,
  page,
  userId,
  canSponsor,
}: Readonly<{
  tab: AppointmentTab;
  orgId: string;
  page: number;
  userId: string;
  canSponsor: boolean;
}>) {
  if (tab === "everyone") {
    const queryClient = new QueryClient();
    // #890 — prefetch only the default page; filtered/paged views diverge by
    // queryKey and fall back to the client fetch. The trailing `undefined` is
    // the appointmentType filter and MUST be present: the client's key carries
    // that slot, and ["...", 1] wouldn't match ["...", 1, undefined].
    await Promise.allSettled([
      queryClient.prefetchQuery({
        queryKey: ["org-appointments", orgId, page, undefined],
        queryFn: () => getOrgAppointments(orgId, { page }),
      }),
    ]);

    return (
      <HydrationBoundary state={dehydrate(queryClient)}>
        <AppointmentsPageClient orgId={orgId} />
        {/* #1852 — seats this org funds in sessions hosted elsewhere. */}
        {canSponsor && <SponsoredSeatsSection orgId={orgId} />}
      </HydrationBoundary>
    );
  }

  if (tab === "unscheduled") {
    const requests = await readOrgPendingRequests(orgId);
    return <PayerRequestsView orgId={orgId} requests={requests} />;
  }

  const { items, total, perPage } = await getOrgMemberAppointments(
    orgId,
    userId,
    { page },
  );

  return (
    // Video-only Stream client, scoped to this subtree so Join has a
    // connected client without connecting video on every org route.
    <StreamProvider userId={userId} enableChat={false} enableVideo={true}>
      <MyAppointmentsClient
        orgId={orgId}
        viewerId={userId}
        items={items as unknown as MyAppointmentItem[]}
        total={total}
        page={page}
        perPage={perPage}
      />
    </StreamProvider>
  );
}

/**
 * /dashboard/organization/[orgId]/appointments — Mine · Everyone · Unscheduled.
 *
 * "Mine" is the member's own participation (attending or delivering);
 * "Everyone" is the org-wide operations feed (`operations.read`);
 * "Unscheduled" is the payer admins' view of org-funded requests nobody has
 * put times on yet (#1527 Q7, moved from Requests).
 *
 * Access floors at active membership: a pure learner must see their own
 * sessions. A viewer asking for a tab they can't use is quietly served
 * "Mine" — no error page for a URL they could only have reached by editing it.
 */
export default async function OrgAppointmentsPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<{ tab?: string; scope?: string; page?: string }>;
}) {
  const { orgId } = await params;
  const sp = await searchParams;

  // Floor at active membership — requireOrgAccess rejects non-members, and we
  // keep the URL tree honest with a 404 rather than leaking the shell.
  // #1527 decision 6 — a SUSPENDED member keeps "Mine" (sessions already
  // booked) and nothing else: no grant-gated tab is offered below.
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    allowSuspended: true,
  });
  if (access.error) {
    notFound();
  }

  const role = access.member.role;
  const active = access.member.status === "ACTIVE";
  const available: AppointmentTab[] = ["mine"];
  if (active && hasOrgPermission({ role }, "operations.read")) {
    available.push("everyone");
  }
  // #1527 decision 8 — MANAGER reads Unscheduled too.
  if (active && hasOrgPermission({ role }, "appointments.unscheduled.read")) {
    available.push("unscheduled");
  }
  const tab = resolveTab(sp, available);

  const rawPage = Number(sp.page ?? "1");
  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;

  const descriptions: Record<AppointmentTab, string> = {
    mine: `Sessions you're attending or delivering under ${access.org.name}.`,
    everyone: `All bookings made under ${access.org.name}.`,
    unscheduled: `Bookings ${access.org.name} funded that are still waiting on times.`,
  };
  const header = (
    <DashboardHeader
      title="Appointments"
      description={descriptions[tab]}
      actions={<AppointmentTabs active={tab} available={available} />}
    />
  );

  return (
    <>
      {header}
      <DashboardContent>
        {/* #1527 QA wave 3 — Next keeps the previous tab on screen while a
            search-param navigation's server render runs (no loading.tsx), so
            "Everyone" looked dead. A boundary keyed per tab swaps in a
            skeleton the moment the header lands. */}
        <Suspense key={tab} fallback={<TabBodySkeleton />}>
          <AppointmentsTabBody
            tab={tab}
            orgId={orgId}
            page={page}
            userId={access.session.user.id}
            canSponsor={access.org.canSponsor}
          />
        </Suspense>
      </DashboardContent>
    </>
  );
}
