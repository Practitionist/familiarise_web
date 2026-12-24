/**
 * Who counts as "the host side" of a session: the plan's consultant plus every
 * collaborator on a webinar or class, whatever their tier. A crew member
 * keeping the room alive still delivers the session.
 */

import type { Prisma } from "@prisma/client";

import { governingBooking } from "./extra-sessions";

const OWNER = {
  expertProfile: { select: { userId: true } },
} satisfies Prisma.ConsultationPlanSelect;

// Every period a collaborator ever held on the team. The trigger
// collaborator_transition_guard stamps acceptedAt and endedAt, and the CHECK
// collaborator_period_is_coherent ties them to the status.
const COLLABORATOR_PERIODS = {
  where: { acceptedAt: { not: null } },
  select: {
    status: true,
    acceptedAt: true,
    endedAt: true,
    expertProfile: { select: { userId: true, deletedAt: true } },
  },
} satisfies Prisma.WebinarPlan$collaboratorsArgs;

const KIND_HOSTS_SELECT = {
  consultation: { select: { consultationPlan: { select: OWNER } } },
  mentorship: { select: { mentorshipPlan: { select: OWNER } } },
  trial: { select: { mentorshipPlan: { select: OWNER } } },
  webinar: {
    select: {
      webinarPlan: {
        select: { ...OWNER, collaborators: COLLABORATOR_PERIODS },
      },
    },
  },
  class: {
    select: {
      classPlan: {
        select: { ...OWNER, collaborators: COLLABORATOR_PERIODS },
      },
    },
  },
} satisfies Prisma.AppointmentSelect;

/** Select on `Appointment`; feed the row to {@link sessionHostUserIds}. */
export const SESSION_HOSTS_SELECT = {
  ...KIND_HOSTS_SELECT,
  // An extra session is hosted by its class's or mentorship's side.
  extraOf: { select: KIND_HOSTS_SELECT },
} satisfies Prisma.AppointmentSelect;

type KindHostsRow = Prisma.AppointmentGetPayload<{
  select: typeof KIND_HOSTS_SELECT;
}>;
/** An extra's parent is only ever a class or a mentorship, so a reader may leave the other kinds out. */
export type SessionHostsRow = KindHostsRow & {
  extraOf?: Partial<KindHostsRow> | null;
};

type CollaboratorPeriod = NonNullable<
  SessionHostsRow["class"]
>["classPlan"]["collaborators"][number];

function hostSide(
  appointment: SessionHostsRow,
  counts: (period: CollaboratorPeriod) => boolean,
): string[] {
  const row = governingBooking<Partial<KindHostsRow>, SessionHostsRow>(
    appointment,
  );
  const plan = row.webinar?.webinarPlan ?? row.class?.classPlan ?? null;
  return [
    ...new Set(
      [
        row.consultation?.consultationPlan.expertProfile.userId,
        row.mentorship?.mentorshipPlan.expertProfile.userId,
        row.trial?.mentorshipPlan.expertProfile.userId,
        plan?.expertProfile?.userId,
        ...(plan?.collaborators ?? [])
          .filter(counts)
          .map((c) => c.expertProfile.userId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ];
}

/**
 * The host side a session had: the owner plus every collaborator whose accepted
 * period overlaps the booked window at all. A removal or an erased profile after
 * the session does not change who delivered it.
 */
export function sessionHostUserIds(
  row: SessionHostsRow,
  booked: { startsAt: Date; endsAt: Date },
): string[] {
  return hostSide(
    row,
    (c) =>
      c.acceptedAt !== null &&
      c.acceptedAt < booked.endsAt &&
      (c.endedAt === null || c.endedAt > booked.startsAt),
  );
}

/** Today's roster, for a permission check: the owner plus each collaborator accepted now whose profile is live. */
export function currentSessionHostUserIds(row: SessionHostsRow): string[] {
  return hostSide(
    row,
    (c) => c.status === "ACCEPTED" && c.expertProfile.deletedAt === null,
  );
}
