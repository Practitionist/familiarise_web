/**
 * A person's support case about whether a session took place, as an organisation that only pays
 * for the session may know of it: not at all until every session it is about has a final verdict
 * (`lib/booking/payer-attendance.ts`), then with the outcome and never its words.
 */
import type { AppointmentsType, Prisma } from "@prisma/client";

import { ATTENDANCE_REPORT_REASONS } from "@/lib/booking/outcome-reports";
import {
  hostedAmong,
  openIn,
  readOpenVerdicts,
  sessionAttendance,
} from "@/lib/booking/payer-attendance";
import { voidedSessionLabel } from "@/lib/labels/session-labels";
import type { PrismaLike } from "@/lib/prisma";

/** Asked positively: a case with no category fails a negated filter. An organisation's own case is never one. */
const NO_SHOW_CASE: Prisma.SupportCaseWhereInput = {
  ownershipScope: "PERSONAL",
  OR: [
    { category: { in: ["NO_SHOW", "EXPERT_NO_SHOW"] } },
    // The subject can change after the report; what was reported stays on the case.
    { issueType: "EXPERT_NO_SHOW" },
    { flowReason: { in: ATTENDANCE_REPORT_REASONS } },
  ],
};

const SESSION = {
  id: true,
  startsAt: true,
  endsAt: true,
  completionStatus: true,
  outcome: true,
} satisfies Prisma.AppointmentOccurrenceSelect;
type Session = Prisma.AppointmentOccurrenceGetPayload<{
  select: typeof SESSION;
}>;

const ATTENDANCE_WORDS = {
  WAITING: null,
  ATTENDED: "Attended",
  ABSENT: "Missed",
} as const;

/** A final verdict in words; a group session's says nothing about one person unless it did not take place. */
function outcomeWords(
  kind: AppointmentsType,
  session: Session,
  open: ReadonlySet<string>,
): string | null {
  if (session.completionStatus === "VOIDED") {
    return voidedSessionLabel(session.outcome);
  }
  const attendance =
    kind === "CONSULTATION" || kind === "MENTORSHIP"
      ? sessionAttendance(session, open)
      : null;
  return attendance && ATTENDANCE_WORDS[attendance];
}

export interface PayerNoShowCases {
  /** Cases this organisation must not learn of yet: leave them out of every list and count. */
  hiddenIds: string[];
  /** The outcome of each settled case, by case id; null when no one session of it has words. */
  outcomes: ReadonlyMap<string, string | null>;
}

/** Reads the no-show cases among `cases` on bookings this organisation does not host. */
export async function readPayerNoShowCases(
  db: PrismaLike,
  orgId: string,
  cases: Prisma.SupportCaseWhereInput,
  now: Date,
): Promise<PayerNoShowCases> {
  const rows = await db.supportCase.findMany({
    relationLoadStrategy: "join",
    where: { AND: [cases, NO_SHOW_CASE] },
    select: {
      id: true,
      createdAt: true,
      occurrence: { select: SESSION },
      appointment: {
        select: {
          id: true,
          appointmentType: true,
          occurrences: {
            where: {
              deletedAt: null,
              isTentative: false,
              completionStatus: { notIn: ["CANCELLED", "RESCHEDULED"] },
            },
            orderBy: { startsAt: "asc" },
            select: SESSION,
          },
        },
      },
    },
  });
  const ids = [
    ...new Set(rows.flatMap((r) => (r.appointment ? [r.appointment.id] : []))),
  ];
  const hosted = await hostedAmong(db, orgId, ids);
  const paid = ids.filter((id) => !hosted.has(id));
  const verdicts =
    paid.length === 0
      ? new Map<string, ReadonlySet<string>>()
      : await readOpenVerdicts(db, { id: { in: paid } }, now);

  const hiddenIds: string[] = [];
  const outcomes = new Map<string, string | null>();
  for (const { id, createdAt, occurrence, appointment } of rows) {
    if (!appointment || hosted.has(appointment.id)) continue;
    const open = openIn(verdicts, appointment.id);
    const about = occurrence
      ? [occurrence]
      : sessionsBegunBy(createdAt, appointment.occurrences);
    if (about.some((s) => s.endsAt > now || open.has(s.id))) {
      hiddenIds.push(id);
      continue;
    }
    outcomes.set(
      id,
      about.length === 1
        ? outcomeWords(appointment.appointmentType, about[0], open)
        : null,
    );
  }
  return { hiddenIds, outcomes };
}

/** What a case that names no session can be about: those begun when it was filed, else any of the booking. */
function sessionsBegunBy(filedAt: Date, sessions: Session[]): Session[] {
  const begun = sessions.filter((s) => s.startsAt <= filedAt);
  return begun.length > 0 ? begun : sessions;
}
