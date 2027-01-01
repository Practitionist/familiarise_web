/**
 * A person's support case about whether a session took place, as an organisation that only pays
 * for the session may know of it: not at all until every session it is about has a final verdict
 * (`lib/booking/payer-attendance.ts`) and the case itself is settled, then with the outcome and
 * never its words.
 */
import type { AppointmentsType, Prisma } from "@prisma/client";

import {
  hostedAmong,
  NO_SHOW_CASE,
  NO_SHOW_CASE_SELECT,
  noShowCaseFiledAt,
  openIn,
  readOpenVerdicts,
  readStaffRulings,
  sessionAttendance,
  sessionsOfNoShowCase,
  type ReportedSession,
} from "@/lib/booking/payer-attendance";
import { voidedSessionLabel } from "@/lib/labels/session-labels";
import type { PrismaLike } from "@/lib/prisma";

const ATTENDANCE_WORDS = {
  WAITING: null,
  ATTENDED: "Attended",
  ABSENT: "Missed",
} as const;

/** A final verdict in words; a group session's says nothing about one person unless it did not take place. */
function outcomeWords(
  kind: AppointmentsType,
  session: ReportedSession,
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
  const read = await db.supportCase.findMany({
    relationLoadStrategy: "join",
    where: { AND: [cases, NO_SHOW_CASE] },
    select: { ...NO_SHOW_CASE_SELECT, id: true, status: true },
  });
  const rows = read.flatMap(({ appointment, ...c }) =>
    appointment ? [{ ...c, appointment }] : [],
  );
  const ids = [...new Set(rows.map((r) => r.appointment.id))];
  const hosted = await hostedAmong(db, orgId, ids);
  const paid = rows.filter((r) => !hosted.has(r.appointment.id));
  if (paid.length === 0) return { hiddenIds: [], outcomes: new Map() };
  const verdicts = await readOpenVerdicts(
    db,
    { id: { in: paid.map((r) => r.appointment.id) } },
    now,
  );

  const told = paid.map((row) => {
    const open = openIn(verdicts, row.appointment.id);
    const about = sessionsOfNoShowCase(row);
    return {
      row,
      about,
      open,
      final: about.every((s) => s.endsAt <= now && !open.has(s.id)),
      closed: row.status === "RESOLVED" || row.status === "CLOSED",
    };
  });
  const rulings = await readStaffRulings(
    db,
    told.flatMap((t) => (t.final && !t.closed ? t.about.map((s) => s.id) : [])),
  );

  const hiddenIds: string[] = [];
  const outcomes = new Map<string, string | null>();
  for (const { row, about, open, final, closed } of told) {
    const filedAt = noShowCaseFiledAt(row);
    // A result a person or the window confirmed after the complaint came in answers it.
    const answered = (s: ReportedSession) =>
      [s.outcomeConfirmedAt, rulings.get(s.id)].some(
        (at) => at && at >= filedAt,
      );
    const settled = closed || (about.length > 0 && about.every(answered));
    if (!final || !settled) {
      hiddenIds.push(row.id);
      continue;
    }
    outcomes.set(
      row.id,
      about.length === 1
        ? outcomeWords(row.appointment.appointmentType, about[0], open)
        : null,
    );
  }
  return { hiddenIds, outcomes };
}
