import { notFound } from "next/navigation";
import {
  HydrationBoundary,
  QueryClient,
  dehydrate,
} from "@tanstack/react-query";
import {
  readAppointmentDetail,
  scopeAppointmentDetail,
  viewerMayWithdrawReschedule,
} from "@/lib/data/appointment-detail";
import { managesGroupPlanAsNamedExpert } from "@/lib/enterprise/membership-guards";
import { organisationLeftByNamedExpert } from "@/lib/booking/org-actor";
import prisma from "@/lib/prisma";
import DetailPageClient from "./DetailPageClient";
import { requirePersonalProfileAccess } from "@/lib/auth/personal-dashboard-access";
import { getSession } from "@/lib/auth-server";
import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { SwitchableZoneProvider } from "@/lib/time/zoned-format";

type PageProps = {
  params: Promise<{ expertId: string; appointmentId: string }>;
};

export default async function AppointmentDetailPage({
  params,
}: Readonly<PageProps>) {
  const { expertId, appointmentId } = await params;
  // Ownership is enforced HERE, not by the layout: the layout is a client
  // component, so its check runs after this server render has already read
  // and streamed the data. See lib/auth/personal-dashboard-access.ts.
  //
  // Deliberately sequential, NOT Promise.all: the guard must SETTLE before
  // the detail read starts. Firing both concurrently would run the query
  // against someone else's rows before the ownership check resolves — the
  // exact bug this file's comment and the ssr-ownership guard test pin
  // against. The round trip this costs is the price of the invariant.
  const access = await requirePersonalProfileAccess("expert", expertId);

  const detail = await readAppointmentDetail(appointmentId);

  if (!detail) notFound();

  // Ownership: the route's expert must own the plan or be an ACCEPTED
  // collaborator. This check binds the appointment to the URL's expert;
  // binding that expert to the SESSION is the guard above — it used to
  // cite the dashboard layout, which is a client component and so had already
  // been overtaken by this render.
  const { appointment } = detail;
  const planOwnerIds = [
    appointment.consultation?.consultationPlan?.expertProfile?.id,
    appointment.mentorship?.mentorshipPlan?.expertProfile?.id,
    appointment.webinar?.webinarPlan?.expertProfile?.id,
    appointment.class?.classPlan?.expertProfile?.id,
    appointment.trial?.mentorshipPlan?.expertProfile?.id,
    ...(appointment.webinar?.webinarPlan?.collaborators ?? []).map(
      (c) => c.expertProfile?.id,
    ),
    ...(appointment.class?.classPlan?.collaborators ?? []).map(
      (c) => c.expertProfile?.id,
    ),
  ];
  if (!planOwnerIds.includes(expertId)) notFound();

  const managesGroupPlan = await managesGroupPlanAsNamedExpert(
    prisma,
    appointment,
    access.userId,
  );
  // Read only for an expert the rule above turned down; anyone else has left nothing.
  const leftOrganisation = managesGroupPlan
    ? null
    : await organisationLeftByNamedExpert(prisma, appointment, access.userId);

  // One zone for the server render and hydration (#418, #1527 QA).
  const viewerZone = await getViewerZone();
  const queryClient = new QueryClient();
  // The same shape the API route answers: the expert who manages the plan
  // reads every seat, but a receipt pointer travels only on rows the viewer
  // paid (or to staff).
  queryClient.setQueryData(
    ["appointment-detail", appointmentId],
    scopeAppointmentDetail(detail, {
      userId: access.userId,
      privileged: access.isInspecting,
      managesGroupPlan,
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
          expertId={expertId}
          appointmentId={appointmentId}
          operatorView={access.isInspecting}
          leftOrganisation={leftOrganisation}
        />
      </SwitchableZoneProvider>
    </HydrationBoundary>
  );
}
