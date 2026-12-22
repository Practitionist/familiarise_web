import { notFound } from "next/navigation";
import {
  HydrationBoundary,
  QueryClient,
  dehydrate,
} from "@tanstack/react-query";
import prisma from "@/lib/prisma";
import {
  readAppointmentDetail,
  scopeAppointmentDetail,
  viewerMayWithdrawReschedule,
} from "@/lib/data/appointment-detail";
import { managesGroupPlanAsNamedExpert } from "@/lib/enterprise/membership-guards";
import DetailPageClient from "./DetailPageClient";
import { NoLongerRegistered } from "./NoLongerRegistered";
import { viewerSeatReleased } from "@/lib/appointments/presentation-input";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { getSession } from "@/lib/auth-server";
import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { SwitchableZoneProvider } from "@/lib/time/zoned-format";

type PageProps = {
  params: Promise<{ consulteeId: string; appointmentId: string }>;
};

export default async function AppointmentDetailPage({
  params,
}: Readonly<PageProps>) {
  const { consulteeId, appointmentId } = await params;
  // Ownership is enforced HERE, not by the layout: the layout is a client
  // component, so its check runs after this server render has already read
  // and streamed the data. See lib/auth/personal-dashboard-access.ts.
  const access = await requirePersonalProfileAccess("consultee", consulteeId);

  const [detail, profile] = await Promise.all([
    readAppointmentDetail(appointmentId),
    prisma.learnerProfile.findUnique({
      where: { id: consulteeId },
      select: { userId: true },
    }),
  ]);
  if (!detail || !profile) notFound();

  // Ownership: the route's consultee must be a party to this appointment
  // (requester, trial consultee, or slot participant). This binds the
  // appointment to the URL's consultee; binding that consultee to the SESSION
  // is the guard above — it used to cite the dashboard layout, which is a
  // client component and so had already been overtaken by this render.
  const { appointment } = detail;
  const owns =
    appointment.consultation?.requestedBy?.id === consulteeId ||
    appointment.mentorship?.requestedBy?.id === consulteeId ||
    appointment.trial?.learnerProfile?.id === consulteeId ||
    appointment.participants.some((seat) => seat.userId === profile.userId) ||
    // A payer whose seat was released (e.g. after a refund) still opens the
    // booking their payment links to; the rows are scoped to their own below.
    appointment.payments.some((p) => p.userId === profile.userId);
  if (!owns) notFound();
  // A released seat renders its own plain state, never the event it left.
  if (viewerSeatReleased(detail, profile.userId)) {
    return <NoLongerRegistered consulteeId={consulteeId} />;
  }

  // One zone for the server render and hydration (#418, #1527 QA).
  const viewerZone = await getViewerZone();
  const queryClient = new QueryClient();
  // The attending side: hydrate only this attendee's own payment rows, the
  // same shape the API route answers, or the first paint would show every
  // other attendee's money before the refetch replaced it.
  queryClient.setQueryData(
    ["appointment-detail", appointmentId],
    scopeAppointmentDetail(detail, {
      userId: profile.userId,
      managesGroupPlan: await managesGroupPlanAsNamedExpert(
        prisma,
        appointment,
        profile.userId,
      ),
      mayWithdrawReschedule: await viewerMayWithdrawReschedule(
        detail,
        await getSession(),
      ),
    }),
  );

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <SwitchableZoneProvider zone={viewerZone.zone}>
        <DetailPageClient
          consulteeId={consulteeId}
          appointmentId={appointmentId}
          operatorView={access.isInspecting}
        />
      </SwitchableZoneProvider>
    </HydrationBoundary>
  );
}
