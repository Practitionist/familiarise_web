import { createHash } from "node:crypto";
import type { Db } from "@/lib/prisma";
import {
  MAX_MEETING_EXTENSIONS,
  MEETING_EXTENSION_SECONDS,
} from "@/lib/meetings/duration-cap";
import { MINIMUM_BOOKING_LEAD_TIME_MS } from "@/lib/payments/constants";
import { MAX_BOOKING_HORIZON_MS } from "@/lib/booking/lead-time";
import { byCodeUnit } from "@/lib/scheduling/code-unit-order";
import { requestHoldDeadline } from "@/lib/dashboard/money-state";
import { NO_ROW_ID } from "@/schemas/common/id";

/**
 * #1319 PR 9 — the change marker behind the availability grid's conditional GET.
 *
 * ADR 16 settled that slot freshness is polled, not pushed, so every open
 * calendar re-asks `/api/scheduling/availability-with-allocation/[expertId]`
 * once a minute and almost always gets back the answer it already has. This
 * module answers "has anything the response depends on changed?" in ONE
 * indexed read, so the unchanged case can be a 304 instead of the 8–18
 * statements the full grid costs (see docs/booking/20-availability-grid-cost.md).
 *
 * Deliberately raw SQL, against the ORM-first rule. The marker is only worth
 * having if it is CHEAPER than what it replaces, and cost here is round trips,
 * not rows: measured against the shared Supabase instance every statement costs
 * ~30 ms of round trip, PG_POOL_MAX=1 serialises them on Netlify, and
 * Promise.all buys nothing (measured, #1117). Expressed through the ORM this is
 * ten aggregates — ten round trips, i.e. slower than the query it is meant to
 * skip. As one statement it is one round trip.
 */

/**
 * Bump when the response SHAPE changes (new field, different bucketing). Every
 * previously issued ETag then misses and the next poll repaints.
 */
const MARKER_VERSION = "av10";

export interface AvailabilityGridMarker {
  /** Null when no such expert — the caller must fall through to its 404. */
  profileUpdatedAt: Date | null;
  /** Set when the expert is soft-deleted: the caller answers 404, never 304. */
  expertDeletedAt: Date | null;
  /** Weekly + custom availability rows for this expert. */
  availabilityUpdatedAt: Date | null;
  /**
   * Weekly + custom row COUNT. A delete of an older row leaves max(updatedAt)
   * unchanged, so without this the grid could 304 on a calendar that lost a
   * window (review of #1334).
   */
  availabilityRowCount: number;
  /**
   * Payments reaching this calendar. A capture that flips PENDING → SUCCEEDED
   * writes the payment row; the slot/request rows usually move too, but this
   * keeps the marker honest when only the payment does.
   */
  paymentsUpdatedAt: Date | null;
  /** Booked slot rows in the window reaching this expert (and the learner, if given). */
  slotsUpdatedAt: Date | null;
  /**
   * COUNT of those in-window slot rows. A reschedule that moves a run out of
   * the window in place leaves max(updatedAt) over the survivors untouched;
   * the count is what moves the tag (#1697 item 1).
   */
  slotRowCount: number;
  /** Minutes granted past booked ends, in seconds: an extension writes the room, never the slot row. */
  extendedSeconds?: number;
  /**
   * Co-host seats held by this expert (and the learner, if given). Accepting (or losing) a co-host
   * seat changes which appointments the grid counts as busy without touching
   * any appointment row, so membership needs its own arm — otherwise the grid
   * could 304 across the very change that added busy times to it.
   */
  collaboratorsUpdatedAt: Date | null;
  /**
   * Seat rows of this expert (and the learner, if given) on the window's
   * appointments. A free seat given up or taken back writes no other row.
   */
  participantsUpdatedAt?: Date | null;
  /** Parent request rows — status flips that start or stop occupying. */
  requestsUpdatedAt: Date | null;
  /**
   * Earliest still-future hold deadline among those appointments: a PENDING
   * payment's `expiresAt`, an unpaid trial's `paymentDueAt` or the end of an
   * unanswered request's hold window.
   * The clock fold: when now() passes it the row drops out of the subquery and
   * this value moves to the next hold, so a lapsing hold changes the ETag even
   * though no row was written. Null when nothing is pending.
   */
  nextHoldExpiry: Date | null;
  /**
   * The times the expert has proposed for a move in the window that can still be
   * accepted, read only for a grid that shows them: how many, and their requests'
   * last write. One that lapses by the clock leaves the count.
   */
  proposedTimeCount?: number;
  proposalsUpdatedAt?: Date | null;
  /**
   * Item 2 — the primary expert's active scheduleType and userId,
   * returned alongside the ETag probe so the availability route only loads the
   * active availability window relation (weekly OR custom) on a cache miss.
   */
  scheduleType?: "WEEKLY" | "CUSTOM" | null;
  expertUserId?: string | null;
}

/** The half-open window the grid was asked for; the marker is scoped to it. */
export interface AvailabilityGridWindow {
  startsAt: Date;
  endsAt: Date;
}

/**
 * One statement, one round trip. Every expert-scoped arm is an index probe
 * (`AppointmentOccurrence_expertProfileId_startsAt_endsAt_idx`,
 * `AppointmentOccurrence_appointmentId_idx`, `AppointmentParticipant_userId_status_idx`,
 * the four `*Plan_expertProfileId_idx`, `Payment_expiresAt_paymentStatus_idx`).
 *
 * `reach` is the set of appointments that can paint a cell on THIS window:
 * the ones the occupancy query reaches — the denormalized expertProfileId,
 * the expert's own seat, the learner's seat when given,
 * the expert's plan ownership (the same five arms as
 * `buildOccupiedAppointmentFilter`) and ACCEPTED co-host seats, the last two
 * for a learner who is an expert too (`calendars`) —
 * intersected with "has an occurrence overlapping [startsAt, endsAt)".
 *
 * Window-scoped as of item 1: scoped to the expert alone, one
 * booking flipped the ETag of every open calendar for that expert and
 * they all re-demanded full grids at once, serialised on a pool of one. Now
 * a booking six months out leaves this week's tag alone.
 *
 * An absent id is `NO_ROW_ID`: an index probe that matches nothing, which
 * keeps this one SQL string rather than two.
 */
export interface AvailabilityGridMarkerOptions {
  webinarId?: string | null;
  classId?: string | null;
  /** Set when the grid shows the times this expert has proposed for a move: the clock that answer reads them by. */
  proposalsAt?: Date;
}

/** How long an unanswered request holds its time, in seconds. */
function requestHoldSeconds(kind: "CONSULTATION" | "MENTORSHIP"): number {
  return (requestHoldDeadline(kind, new Date(0))?.getTime() ?? 0) / 1000;
}

export async function readAvailabilityGridMarker(
  db: Db,
  expertId: string,
  learnerUserId: string | null,
  window: AvailabilityGridWindow,
  options?: AvailabilityGridMarkerOptions,
): Promise<AvailabilityGridMarker | null> {
  const learnerKey = learnerUserId ?? NO_ROW_ID;
  // An extended session reaches past its booked end, by this much at most.
  const extendedInto = new Date(
    window.startsAt.getTime() -
      MAX_MEETING_EXTENSIONS * MEETING_EXTENSION_SECONDS * 1000,
  );
  const webinarKey = options?.webinarId ?? NO_ROW_ID;
  const classKey = options?.classId ?? NO_ROW_ID;
  const proposalsAt = options?.proposalsAt ?? new Date(0);
  const proposerKey = options?.proposalsAt ? expertId : NO_ROW_ID;
  const consultationHold = requestHoldSeconds("CONSULTATION");
  const mentorshipHold = requestHoldSeconds("MENTORSHIP");
  const rows = await db.$queryRaw<AvailabilityGridMarker[]>`
    WITH event_cohosts AS (
      SELECT cb."expertProfileId" AS id
        FROM "Collaborator" cb
        JOIN "Webinar" w ON w."webinarPlanId" = cb."webinarPlanId"
       WHERE w.id = ${webinarKey}
         AND cb.status::text = 'ACCEPTED'
      UNION
      SELECT cb."expertProfileId" AS id
        FROM "Collaborator" cb
        JOIN "Class" cl ON cl."classPlanId" = cb."classPlanId"
       WHERE cl.id = ${classKey}
         AND cb.status::text = 'ACCEPTED'
    ),
    expert AS (
      SELECT id, "userId", "updatedAt"
        FROM "ExpertProfile"
       WHERE id = ${expertId}
      UNION
      SELECT cp.id, cp."userId", cp."updatedAt"
        FROM "ExpertProfile" cp
        JOIN event_cohosts ec ON ec.id = cp.id
    ),
    -- A learner who is an expert is busy on their own calendar too. Their
    -- published hours do not shape this grid, so those reads stay on expert.
    calendars AS (
      SELECT e.id, e."userId" FROM expert e
      UNION
      SELECT v.id, v."userId" FROM "ExpertProfile" v WHERE v."userId" = ${learnerKey}
    ),
    candidates AS (
      SELECT s."appointmentId" AS id
        FROM "AppointmentOccurrence" s
        JOIN calendars c ON c.id = s."expertProfileId"
       WHERE s."startsAt" < ${window.endsAt}
         AND s."endsAt" > ${extendedInto}
      UNION
      SELECT p."appointmentId"
        FROM "AppointmentParticipant" p
        JOIN expert c ON c."userId" = p."userId"
      UNION
      SELECT p."appointmentId"
        FROM "AppointmentParticipant" p
       WHERE p."userId" = ${learnerKey}
      UNION
      SELECT a.id
        FROM "Appointment" a
        JOIN "Consultation" c ON c.id = a."consultationId"
        JOIN "ConsultationPlan" cp ON cp.id = c."consultationPlanId"
        JOIN calendars co ON co.id = cp."expertProfileId"
      UNION
      SELECT a.id
        FROM "Appointment" a
        JOIN "Mentorship" sb ON sb.id = a."mentorshipId"
        JOIN "MentorshipPlan" sp ON sp.id = sb."mentorshipPlanId"
        JOIN calendars co ON co.id = sp."expertProfileId"
      UNION
      SELECT a.id
        FROM "Appointment" a
        JOIN "Webinar" w ON w.id = a."webinarId"
        JOIN "WebinarPlan" wp ON wp.id = w."webinarPlanId"
        JOIN calendars co ON co.id = wp."expertProfileId"
      UNION
      SELECT a.id
        FROM "Appointment" a
        JOIN "Class" cl ON cl.id = a."classId"
        JOIN "ClassPlan" clp ON clp.id = cl."classPlanId"
        JOIN calendars co ON co.id = clp."expertProfileId"
      UNION
      SELECT ts."appointmentId"
        FROM "Trial" ts
        JOIN calendars co ON co.id = ts."expertProfileId"
       WHERE ts."appointmentId" IS NOT NULL
      UNION
      -- Co-host commitments: webinar/class appointments on plans where this
      -- expert, an event co-host or the learner holds an ACCEPTED seat. Co-hosts are
      -- not slot participants (AE-2 #784), so none of the arms above reach them.
      -- Enum compared as text: Prisma raw SQL has no enum literal binding for this type.
      SELECT a.id
        FROM "Appointment" a
        JOIN "Webinar" w ON w.id = a."webinarId"
        JOIN "Collaborator" cb ON cb."webinarPlanId" = w."webinarPlanId"
        JOIN calendars co ON co.id = cb."expertProfileId"
       WHERE cb.status::text = 'ACCEPTED'
      UNION
      SELECT a.id
        FROM "Appointment" a
        JOIN "Class" c ON c.id = a."classId"
        JOIN "Collaborator" cb ON cb."classPlanId" = c."classPlanId"
        JOIN calendars co ON co.id = cb."expertProfileId"
       WHERE cb.status::text = 'ACCEPTED'
      UNION
      -- An extra session of a co-hosted class is a booking of its own.
      SELECT x.id
        FROM "Appointment" x
        JOIN "Appointment" a ON a.id = x."extraOfAppointmentId"
        JOIN "Class" c ON c.id = a."classId"
        JOIN "Collaborator" cb ON cb."classPlanId" = c."classPlanId"
        JOIN calendars co ON co.id = cb."expertProfileId"
       WHERE cb.status::text = 'ACCEPTED'
    ),
    reach AS (
      SELECT k.id
        FROM candidates k
       WHERE EXISTS (
         SELECT 1
           FROM "AppointmentOccurrence" o
           LEFT JOIN "Meeting" m ON m."appointmentOccurrenceId" = o.id
          WHERE o."appointmentId" = k.id
            AND o."startsAt" < ${window.endsAt}
            AND o."endsAt" > ${extendedInto}
            AND o."endsAt" + make_interval(secs => coalesce(m."extendedSeconds", 0)) > ${window.startsAt}
       )
    ),
    -- Times proposed for a move hold nothing and write no occurrence row.
    proposed AS (
      SELECT rr."updatedAt"
        FROM "RescheduleRequest" rr
        JOIN "RescheduleProposedTime" t ON t."rescheduleRequestId" = rr.id
       WHERE rr.status = 'PENDING_REVIEW'
         AND rr."initiatorRole" = 'EXPERT'
         AND rr."expiresAt" > ${proposalsAt}
         AND t."startsAt" < ${window.endsAt}
         AND t."endsAt" > ${window.startsAt}
         AND EXISTS (
           SELECT 1 FROM "AppointmentOccurrence" o
            WHERE o."appointmentId" = rr."appointmentId"
              AND o."expertProfileId" = ${proposerKey})
    ),
    window_slots AS (
      SELECT o."updatedAt", m."extendedSeconds"
        FROM "AppointmentOccurrence" o
        JOIN reach r ON r.id = o."appointmentId"
        LEFT JOIN "Meeting" m ON m."appointmentOccurrenceId" = o.id
       WHERE o."startsAt" < ${window.endsAt}
         AND o."endsAt" > ${extendedInto}
         AND o."endsAt" + make_interval(secs => coalesce(m."extendedSeconds", 0)) > ${window.startsAt}
    )
    SELECT
      CASE
        WHEN EXISTS (SELECT 1 FROM expert c WHERE c.id = ${expertId})
        THEN (SELECT max(c."updatedAt") FROM expert c)
        ELSE NULL
      END AS "profileUpdatedAt",
      (SELECT cp."deletedAt" FROM "ExpertProfile" cp WHERE cp.id = ${expertId}) AS "expertDeletedAt",
      (SELECT cp."scheduleType"::text FROM "ExpertProfile" cp WHERE cp.id = ${expertId}) AS "scheduleType",
      (SELECT cp."userId" FROM "ExpertProfile" cp WHERE cp.id = ${expertId}) AS "expertUserId",
      (SELECT max(t) FROM (
          SELECT max(w."updatedAt") AS t
            FROM "AvailabilityWindowWeekly" w
            JOIN expert co ON co.id = w."expertProfileId"
          UNION ALL
          SELECT max(cu."updatedAt")
            FROM "AvailabilityWindowCustom" cu
            JOIN expert co ON co.id = cu."expertProfileId"
       ) a) AS "availabilityUpdatedAt",
      (SELECT (SELECT count(*) FROM "AvailabilityWindowWeekly" w
                 JOIN expert co ON co.id = w."expertProfileId")
            + (SELECT count(*) FROM "AvailabilityWindowCustom" cu
                 JOIN expert co ON co.id = cu."expertProfileId"))::int
        AS "availabilityRowCount",
      (SELECT max(p."updatedAt")
         FROM "Payment" p
         JOIN reach r ON r.id = p."appointmentId") AS "paymentsUpdatedAt",
      (SELECT max(ws."updatedAt") FROM window_slots ws) AS "slotsUpdatedAt",
      (SELECT count(*) FROM window_slots ws)::int AS "slotRowCount",
      (SELECT coalesce(sum(ws."extendedSeconds"), 0) FROM window_slots ws)::int AS "extendedSeconds",
      (SELECT count(*) FROM proposed)::int AS "proposedTimeCount",
      (SELECT max(pr."updatedAt") FROM proposed pr) AS "proposalsUpdatedAt",
      (SELECT max(cb."updatedAt")
         FROM "Collaborator" cb
         JOIN calendars co ON co.id = cb."expertProfileId") AS "collaboratorsUpdatedAt",
      (SELECT max(p."updatedAt")
         FROM "AppointmentParticipant" p
         JOIN reach r ON r.id = p."appointmentId"
        WHERE p."userId" = ${learnerKey}
           OR p."userId" IN (SELECT c."userId" FROM expert c)) AS "participantsUpdatedAt",
      (SELECT max(t) FROM (
          SELECT max(c."updatedAt") AS t
            FROM "Consultation" c
            JOIN "Appointment" a ON a."consultationId" = c.id
            JOIN reach r ON r.id = a.id
          UNION ALL
          SELECT max(sb."updatedAt")
            FROM "Mentorship" sb
            JOIN "Appointment" a ON a."mentorshipId" = sb.id
            JOIN reach r ON r.id = a.id
          UNION ALL
          SELECT max(w."updatedAt")
            FROM "Webinar" w
            JOIN "Appointment" a ON a."webinarId" = w.id
            JOIN reach r ON r.id = a.id
          UNION ALL
          SELECT max(cl."updatedAt")
            FROM "Class" cl
            JOIN "Appointment" a ON a."classId" = cl.id
            JOIN reach r ON r.id = a.id
          UNION ALL
          SELECT max(ts."updatedAt")
            FROM "Trial" ts
            JOIN reach r ON r.id = ts."appointmentId"
       ) b) AS "requestsUpdatedAt",
      (SELECT min(t) FROM (
          SELECT min(p."expiresAt") AS t
            FROM "Payment" p
            JOIN reach r ON r.id = p."appointmentId"
           WHERE p."paymentStatus" = 'PENDING'
             AND p."expiresAt" > now()
          UNION ALL
          SELECT min(ts."paymentDueAt")
            FROM "Trial" ts
            JOIN reach r ON r.id = ts."appointmentId"
           WHERE ts.status::text = 'AWAITING_PAYMENT'
             AND ts."paymentDueAt" > now()
          UNION ALL
          -- The unanswered arms of buildDeadHoldFilter: a booking being moved keeps its time.
          SELECT min(d."releasesAt")
            FROM (
              SELECT a.id, c."requestedAt" + make_interval(secs => ${consultationHold}::float8) AS "releasesAt"
                FROM "Consultation" c
                JOIN "Appointment" a ON a."consultationId" = c.id
                JOIN reach r ON r.id = a.id
               WHERE c.status::text = 'PENDING'
                 AND c."bookingSource"::text = 'REQUEST_SUBMITTED'
              UNION ALL
              SELECT a.id, sb."requestedAt" + make_interval(secs => ${mentorshipHold}::float8)
                FROM "Mentorship" sb
                JOIN "Appointment" a ON a."mentorshipId" = sb.id
                JOIN reach r ON r.id = a.id
               WHERE sb.status::text = 'PENDING'
                 AND sb."bookingSource"::text = 'REQUEST_SUBMITTED'
            ) d
           WHERE d."releasesAt" > now()
             AND NOT EXISTS (
               SELECT 1 FROM "RescheduleRequest" rr
                WHERE rr."appointmentId" = d.id
                  AND rr.status::text = 'PENDING_REVIEW')
             AND NOT EXISTS (
               SELECT 1 FROM "AppointmentOccurrence" o
                WHERE o."appointmentId" = d.id
                  AND o."isTentative"
                  AND o."completionStatus"::text = 'RESCHEDULED'
                  AND o."deletedAt" IS NULL)
       ) h) AS "nextHoldExpiry"
  `;

  const row = rows[0];
  // An expert that does not exist has no profile timestamp. Returning null
  // keeps the route's 404 reachable instead of 304ing a body that never was.
  return row?.profileUpdatedAt ? row : null;
}

/** Everything about the REQUEST that changes the body for the same marker. */
export interface AvailabilityGridEtagKey {
  expertId: string;
  /** Parsed, so `startDate` and `startDateInUtc` hash identically. */
  startIso: string;
  endIso: string;
  timezone: string;
  /** Resolved, not requested — this is what actually shapes the payload. */
  includeAppointmentDetails: boolean;
  learnerUserId: string | null;
  /** The caller's own class and webinar seats are left out of the busy time. */
  overOwnSeats?: boolean;
  webinarId?: string | null;
  classId?: string | null;
  /** {@link leadTimeBucket} at request time: moves when a cell enters the lead time. */
  leadBucket: number;
  /** The purpose's lead time (`leadMsFor`): a different lead paints different cells. */
  leadMs: number;
  /** {@link mentorshipQuotaFold} when the quota overlay was asked for. */
  quotaFold?: string | null;
  /** The moving event's own appointment, left out of the busy time. */
  excludedAppointmentId?: string | null;
  /** {@link horizonBucket} when the window reaches past the booking horizon. */
  horizonBucket?: number | null;
  /** The answer also carries co-hosts' closed time beyond the host's hours. */
  coHostClosed?: boolean;
  /** The answer also names the times this expert has proposed for a move. */
  proposals?: boolean;
}

const THIRTY_MIN_MS = 30 * 60 * 1000;

/**
 * The 30-minute bucket `now + lead time` falls in. A grid cell flips to "too
 * soon" when that instant crosses its start, so the tag has to move with it.
 */
export function leadTimeBucket(
  nowMs: number,
  leadMs: number = MINIMUM_BOOKING_LEAD_TIME_MS,
): number {
  return Math.ceil((nowMs + leadMs) / THIRTY_MIN_MS);
}

/**
 * The 30-minute bucket `now + the booking horizon` falls in. A cell stops
 * being "too far ahead" when that instant reaches its start.
 */
export function horizonBucket(nowMs: number): number {
  return Math.floor((nowMs + MAX_BOOKING_HORIZON_MS) / THIRTY_MIN_MS);
}

/**
 * The quota overlay depends on every occurrence of the mentorship, not only
 * the window's, on the scheduling-zone day its cycle window ends on, and on
 * the sessions a reschedule is releasing. Those inputs, folded into one tag
 * component from an aggregate so a 304 never loads the occurrence list.
 */
export function mentorshipQuotaFold(input: {
  mentorshipId: string;
  mentorshipUpdatedAt: Date;
  occurrenceCount: number;
  occurrencesUpdatedAt: Date | null;
  todayKey: string;
  releasingIds?: readonly string[];
}): string {
  return [
    input.mentorshipId,
    input.mentorshipUpdatedAt.toISOString(),
    String(input.occurrenceCount),
    String(input.occurrencesUpdatedAt?.getTime() ?? 0),
    input.todayKey,
    [...(input.releasingIds ?? [])].sort(byCodeUnit).join(","),
  ].join("/");
}

/**
 * A strong ETag (no `W/`): the bytes really are identical, not just equivalent.
 * Hashed rather than concatenated so the header stays short and leaks no
 * timestamps about an expert's booking activity to an anonymous caller —
 * this route is public.
 */
export function availabilityGridEtag(
  marker: AvailabilityGridMarker,
  key: AvailabilityGridEtagKey,
): string {
  const iso = (d: Date | null) => (d ? d.toISOString() : "-");
  const material = [
    MARKER_VERSION,
    key.expertId,
    key.startIso,
    key.endIso,
    key.timezone,
    key.includeAppointmentDetails ? "d1" : "d0",
    key.learnerUserId ?? "",
    key.overOwnSeats ? "s1" : "s0",
    key.webinarId ?? "",
    key.classId ?? "",
    String(key.leadBucket),
    String(key.leadMs),
    key.quotaFold ?? "",
    iso(marker.profileUpdatedAt),
    iso(marker.expertDeletedAt ?? null),
    iso(marker.availabilityUpdatedAt),
    String(marker.availabilityRowCount ?? 0),
    iso(marker.slotsUpdatedAt),
    String(marker.slotRowCount ?? 0),
    iso(marker.collaboratorsUpdatedAt),
    iso(marker.paymentsUpdatedAt ?? null),
    iso(marker.requestsUpdatedAt),
    iso(marker.nextHoldExpiry),
    iso(marker.participantsUpdatedAt ?? null),
    // Appended only when set, so every other request keeps its tag.
    ...(key.excludedAppointmentId ? [`x:${key.excludedAppointmentId}`] : []),
    ...(marker.extendedSeconds ? [`e:${marker.extendedSeconds}`] : []),
    ...(key.coHostClosed ? ["c:1"] : []),
    ...(key.proposals
      ? [
          `p:${marker.proposedTimeCount ?? 0}/${iso(marker.proposalsUpdatedAt ?? null)}`,
        ]
      : []),
    ...(typeof key.horizonBucket === "number"
      ? [`h:${key.horizonBucket}`]
      : []),
  ].join(" ");
  return `"${createHash("sha256").update(material).digest("base64url")}"`;
}

function stripWeakAndQuotes(token: string): string {
  return token.trim().replace(/^W\//i, "").replace(/^"|"$/g, "");
}

function stripWeakAndCdnSuffix(token: string): string {
  return stripWeakAndQuotes(token).replace(/-(?:df|gzip|br)$/i, "");
}

/**
 * RFC 9110 §13.1.2 — the header is a comma-separated list, may be `*`, and its
 * entries may be weak. A weak match is enough to skip the body.
 * #1723 — also strips proxy/CDN content-encoding suffixes (`-df`, `-gzip`, `-br`)
 * appended inside client ETag quotes when compressing responses, while keeping
 * the server's `currentEtag` intact (only `^W/` and surrounding quotes removed).
 */
export function ifNoneMatchSatisfied(
  header: string | null,
  currentEtag: string,
): boolean {
  if (!header) return false;
  const target = stripWeakAndQuotes(currentEtag);
  return header.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return (
      trimmed === "*" ||
      stripWeakAndQuotes(trimmed) === target ||
      stripWeakAndCdnSuffix(trimmed) === target
    );
  });
}
