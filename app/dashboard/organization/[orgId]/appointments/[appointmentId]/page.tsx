import { isReleasedForReschedule } from "@/utils/scheduling-engine/types";
import { orgEventMove } from "@/lib/appointments/org-event-move";
import { orgRescheduleTarget } from "@/lib/appointments/org-reschedule";
import { orgOwnedAppointmentWhere } from "@/lib/api/scope/list-appointments";
import { notFound } from "next/navigation";

import prisma from "@/lib/prisma";
import { requireOrgAccess } from "@/lib/auth-helpers";
import {
  hasAnyOrgPermission,
  hasOrgPermission,
} from "@/lib/auth/org-permissions";
import {
  expertHasLeftOrg,
  canActForOrg,
  isOrgFundedByOrg,
  mayCancelForOrg,
} from "@/lib/booking/org-actor";
import { onOrgPlanWhere } from "@/lib/enterprise/hosted-sessions";
import {
  bookingAttendance,
  hostedAmong,
  maskStatus,
  maskVerdict,
  openIn,
  readOpenVerdicts,
  sessionAttendance,
} from "@/lib/booking/payer-attendance";
import { RESCHEDULABLE_FROM } from "@/lib/booking/transitions";
import {
  appointmentViewerSides,
  readAppointmentDetail,
  type TAppointmentDetail,
} from "@/lib/data/appointment-detail";
import {
  bookedSessionMinutes,
  isDeadOccurrence,
} from "@/lib/appointments/occurrences";
import { soldSessionMinutes } from "@/lib/booking/entitlement";
import { voidedSessionLabel } from "@/lib/labels/session-labels";
import {
  countBookingContent,
  readBookingProgram,
} from "@/lib/data/org-booking-facts";
import { operatorOpsHref } from "@/lib/backoffice/booking-href";

import DetailPageClient from "./DetailPageClient";
import { DelivererDetailClient } from "./DelivererDetailClient";
import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { SwitchableZoneProvider } from "@/lib/time/zoned-format";
import { OrgActorDetail, type OrgActorDetailProps } from "./OrgActorDetail";
import { orgActorStatusFacts } from "@/lib/appointments/org-actor-status";
import { moveSide } from "@/lib/appointments/move-side";

type Appointment = TAppointmentDetail["appointment"];

/** One session's length for the org's allocate picker; only a 1:1 booking is allocated. */
function allocateSessionMinutes(appointment: Appointment): number | null {
  if (appointment.consultation) {
    return (
      bookedSessionMinutes(appointment.occurrences) ??
      Math.round(appointment.consultation.consultationPlan.durationInHours * 60)
    );
  }
  if (appointment.mentorship) return soldSessionMinutes(appointment.mentorship);
  return null;
}

/** An organisation that pays for the booking and does not host it: the sessions whose verdict is not final. */
type PayerReading = { open: ReadonlySet<string>; now: Date };

/** A session of these has one learner, so how it went says whether they came. */
const ONE_LEARNER = new Set<string>(["CONSULTATION", "MENTORSHIP"]);

/** ADR 20 metadata only: what the Everyone list already shows, no content. */
function toMetadata(
  stored: Appointment,
  payer: PayerReading | null,
): OrgActorDetailProps["meta"] {
  const appointment = payer
    ? {
        ...stored,
        parkedSessions: 0,
        occurrences: stored.occurrences.map((o) => maskVerdict(o, payer.open)),
      }
    : stored;
  const booking = appointment.consultation ?? appointment.mentorship;
  const plan =
    appointment.consultation?.consultationPlan ??
    appointment.mentorship?.mentorshipPlan ??
    appointment.webinar?.webinarPlan ??
    appointment.class?.classPlan ??
    appointment.trial?.mentorshipPlan ??
    null;
  const written =
    appointment.consultation?.status ??
    appointment.mentorship?.status ??
    appointment.webinar?.status ??
    appointment.class?.status ??
    appointment.trial?.status ??
    null;
  const status = (
    payer && written
      ? maskStatus(written, appointment.appointmentType, payer.open)
      : written
  ) as OrgActorDetailProps["meta"]["status"];
  const open = appointment.rescheduleRequests[0];
  const live = stored.occurrences.filter((o) => !isDeadOccurrence(o));
  return {
    title: plan?.title ?? "Session",
    kind: appointment.appointmentType,
    status,
    ...(payer && {
      attendance: bookingAttendance(
        appointment.appointmentType,
        live,
        payer.open,
        payer.now,
      ),
    }),
    source: booking?.bookingSource ?? null,
    ...orgActorStatusFacts(appointment, new Date()),
    // The live proposal, so the badge reads "Being moved" here as on every page.
    reschedule: open
      ? {
          by: moveSide(open.initiatorRole),
          proposedStartsAt: open.proposedTimes[0]?.startsAt ?? null,
          originalStartsAt: null,
          releasedFirst: stored.occurrences.some(isReleasedForReschedule),
          expiresAt: open.expiresAt,
        }
      : null,
    expertName: plan?.expertProfile?.user?.name ?? null,
    expertProfileId: plan?.expertProfileId ?? null,
    sessionMinutes: allocateSessionMinutes(appointment),
    learnerUserId:
      booking?.requestedBy?.userId ??
      appointment.trial?.learnerProfile?.userId ??
      null,
    learnerName:
      booking?.requestedBy?.user?.name ??
      appointment.trial?.learnerProfile?.user?.name ??
      null,
    sessions: appointment.occurrences
      .filter((o) => !isDeadOccurrence(o))
      .map((o) => ({
        id: o.id,
        startsAt: o.startsAt,
        endsAt: o.endsAt,
        voidedAs:
          o.completionStatus === "VOIDED"
            ? voidedSessionLabel(o.outcome)
            : null,
        ...(payer &&
          ONE_LEARNER.has(appointment.appointmentType) && {
            attendance: sessionAttendance(o, payer.open),
          }),
      })),
  };
}

/**
 * One org appointment. Three views, checked in order (#1527 §7.3):
 *
 *   1. The attendee — the full learner detail, as before.
 *   2. The deliverer — experts used to 404 on sessions they delivered; they
 *      now get the expert detail, kept inside the org dashboard.
 *   3. Operators — `operations.read` sees the ADR 20 metadata the Everyone list
 *      shows; the funding org's payer-side actors may also cancel or ask to
 *      reschedule a 1:1 booking from it (`canActForOrg`), and the organisation
 *      that owns the plan cancels any booking on it (`catalog.manage`),
 *      a trial included.
 *
 * Both ids come from the URL and neither constrains the other, so the page
 * first proves membership, then that the appointment is THIS org's, and only
 * then which of the three the caller is (#1029). Every branch fails closed
 * with notFound(), which never confirms that an appointment exists.
 */
export default async function OrgAppointmentDetailPage({
  params,
}: {
  params: Promise<{ orgId: string; appointmentId: string }>;
}) {
  const { orgId, appointmentId } = await params;

  // #1527 decision 6 — a SUSPENDED member may open their OWN session
  // (branches 1–2, read-only); the operator branch needs an ACTIVE grant.
  const access = await requireOrgAccess(orgId, {
    readOnly: true,
    allowSuspended: true,
  });
  if (access.error) {
    notFound();
  }
  const suspended = access.member.status === "SUSPENDED";

  const userId = access.session.user.id;

  const [detail, profile, expertProfile, viewerZone] = await Promise.all([
    readAppointmentDetail(appointmentId),
    prisma.learnerProfile.findUnique({
      where: { userId },
      select: { id: true },
    }),
    prisma.expertProfile.findUnique({
      where: { userId },
      select: { id: true },
    }),
    // One zone for the server render and hydration (#418, #1527 QA).
    getViewerZone(),
  ]);
  if (!detail) notFound();

  const { appointment } = detail;

  // Belongs to THIS org: tagged to it, or owned by it on the list's grounds
  // (the operator branch below needs ownership, not the tag alone).
  const ownedByOrg =
    (await prisma.appointment.count({
      where: { id: appointmentId, ...orgOwnedAppointmentWhere(orgId) },
    })) > 0;
  // The organisation that owns a trial's plan sees it as the list shows it, and may end it.
  const onOrgTrial = appointment.trial?.mentorshipPlan.organizationId === orgId;
  if (appointment.organizationId !== orgId && !ownedByOrg && !onOrgTrial) {
    notFound();
  }

  // 1. The caller is on it. Mirrors the learner detail page's participation
  // test: requester, trial learner, or a live seat holder.
  const owns =
    profile !== null &&
    (appointment.consultation?.requestedBy?.id === profile.id ||
      appointment.mentorship?.requestedBy?.id === profile.id ||
      appointment.trial?.learnerProfile?.id === profile.id ||
      appointment.participants.some((seat) => seat.userId === userId));
  if (owns) {
    return (
      <SwitchableZoneProvider zone={viewerZone.zone}>
        <DetailPageClient
          orgId={orgId}
          appointmentId={appointmentId}
          learnerId={profile.id}
          readOnly={suspended}
        />
      </SwitchableZoneProvider>
    );
  }

  // 2. The caller delivers it (plan expert or accepted collaborator).
  if (expertProfile && appointmentViewerSides(userId, detail).asExpert) {
    return (
      <SwitchableZoneProvider zone={viewerZone.zone}>
        <DelivererDetailClient
          orgId={orgId}
          appointmentId={appointmentId}
          expertId={expertProfile.id}
          readOnly={suspended}
        />
      </SwitchableZoneProvider>
    );
  }

  // 3. Operators read metadata; the funding org's payer-side actors may act —
  // MANAGER reschedules, cancel (it refunds) stays OWNER/MAINTAINER (#1527).
  if (suspended || !(ownedByOrg || onOrgTrial)) notFound();
  const role = access.member.role;
  const mayCancel = canActForOrg(role, "cancel");
  const mayReschedule = canActForOrg(role, "reschedule");
  if (
    !mayCancel &&
    !mayReschedule &&
    !hasOrgPermission({ role }, "operations.read")
  ) {
    notFound();
  }
  const mayAllocate = hasOrgPermission({ role }, "appointments.allocate");

  const booking = appointment.consultation ?? appointment.mentorship;
  const status = booking?.status ?? null;
  const onOrgPlan =
    (await prisma.appointment.count({
      where: { id: appointmentId, ...onOrgPlanWhere(orgId) },
    })) > 0;
  const fundedByOrg =
    booking !== null
      ? await isOrgFundedByOrg(
          {
            organizationId: appointment.organizationId,
            consultationId: appointment.consultation?.id ?? null,
            mentorshipId: appointment.mentorship?.id ?? null,
          },
          orgId,
        )
      : false;

  // A sponsor org schedules only an expert-approved booking with no confirmed time.
  const hasConfirmedLiveSession = appointment.occurrences.some(
    (o) => !o.isTentative && !isDeadOccurrence(o),
  );

  const awaitsTime =
    mayAllocate &&
    status === "APPROVED" &&
    fundedByOrg &&
    booking !== null &&
    !hasConfirmedLiveSession;
  const now = new Date();
  const hosted = await hostedAmong(prisma, orgId, [appointmentId]);
  const payer = hosted.has(appointmentId)
    ? null
    : {
        open: openIn(
          await readOpenVerdicts(prisma, { id: appointmentId }, now),
          appointmentId,
        ),
        now,
      };
  const meta = toMetadata(appointment, payer);
  // Nothing is left to move or cancel, which a button that comes or goes with the verdict would tell.
  const over =
    Boolean(meta.attendance) &&
    (booking === null || appointment.consultation !== null || meta.planEnded);
  const expertLeft =
    awaitsTime &&
    meta.expertProfileId !== null &&
    (await expertHasLeftOrg(orgId, meta.expertProfileId));

  // Each fact behind its own grant: the program's name for `programs.read`,
  // the counts of files and recordings for `operations.read`.
  const [program, shared] = await Promise.all([
    hasOrgPermission({ role }, "programs.read") && fundedByOrg
      ? readBookingProgram(orgId, appointmentId)
      : null,
    hasOrgPermission({ role }, "operations.read") && ownedByOrg
      ? countBookingContent(orgId, appointmentId)
      : null,
  ]);

  return (
    <OrgActorDetail
      orgId={orgId}
      paidByOrg={fundedByOrg}
      program={program}
      shared={shared}
      orgName={access.org.name}
      appointmentId={appointmentId}
      meta={meta}
      canCancel={
        !over &&
        mayCancelForOrg(access.member, {
          status,
          eventStatus:
            (appointment.webinar ?? appointment.class)?.status ?? null,
          trialStatus: appointment.trial?.status ?? null,
          fundedByOrg,
          onOrgPlan,
        })
      }
      reschedule={
        !over &&
        mayReschedule &&
        status !== null &&
        fundedByOrg &&
        RESCHEDULABLE_FROM.includes(status)
          ? orgRescheduleTarget(
              appointment.occurrences.filter(
                (o) => o.completionStatus === "SCHEDULED" && !o.isTentative,
              ),
              appointment.mentorship && {
                sessionsPerWeek:
                  appointment.mentorship.mentorshipPlan.sessionsPerWeek,
                durationInMonths:
                  appointment.mentorship.mentorshipPlan.durationInMonths,
                schedulingPeriodStartsAt:
                  appointment.mentorship.schedulingPeriodStartsAt,
                schedulingTimezone: appointment.mentorship.schedulingTimezone,
              },
              new Date(),
              appointment.rescheduleRequests.length > 0,
            )
          : null
      }
      // The gate the move routes read: a plan of this organisation, moved by its operators.
      eventMove={
        onOrgPlan &&
        hasAnyOrgPermission(access.member, [
          "catalog.manage",
          "appointments.actForOrg.reschedule",
        ])
          ? orgEventMove(appointment, new Date())
          : null
      }
      canAllocate={awaitsTime && !expertLeft}
      expertLeft={expertLeft}
      isMentorship={appointment.mentorship !== null}
      trialId={appointment.trial?.id ?? null}
      // Branches 1 and 2 returned every party, so an operator here is not one.
      opsHref={operatorOpsHref(access.session.user, false, appointmentId)}
    />
  );
}
