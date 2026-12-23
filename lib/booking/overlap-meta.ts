import { THIRTY_MIN_MS } from "@/utils/scheduling-engine/intervals";

/** #997 Phase 2 — tooltip display metadata for a booked slot. Only computed
 * (and only ever returned) when the caller is the owning consultant/staff —
 * this route is otherwise PUBLIC/unauthenticated (consultee browsing), so
 * participant names must never leak onto that path. */
export interface OverlapAppointmentMeta {
  id: string;
  type: string;
  title: string;
  with?: string;
  /** The grid owner's own webinar or class that is not published yet: its placed sessions hold time. */
  draft?: true;
}

interface OccurrenceForOverlapMeta {
  id: string;
  startsAt: Date;
  endsAt: Date;
  isTentative?: boolean | null;
  completionStatus?: string | null;
}

type EventPlanMeta = {
  title?: string | null;
  expertProfileId?: string | null;
} | null;

/** Minimal shape the overlap-metadata builder needs — a subset of the
 * detail-mode Prisma appointment include. */
export interface AppointmentForOverlapMeta {
  id: string;
  appointmentType: string;
  occurrences: OccurrenceForOverlapMeta[];
  consultation?: {
    status?: string | null;
    consultationPlan?: { title?: string | null } | null;
    requestedBy?: { user?: { name?: string | null } | null } | null;
  } | null;
  mentorship?: {
    status?: string | null;
    mentorshipPlan?: { title?: string | null } | null;
    requestedBy?: { user?: { name?: string | null } | null } | null;
  } | null;
  webinar?: { status?: string | null; webinarPlan?: EventPlanMeta } | null;
  class?: { status?: string | null; classPlan?: EventPlanMeta } | null;
  trial?: {
    learnerProfile?: { user?: { name?: string | null } | null } | null;
  } | null;
}

export function extractOverlapTitleAndParticipant(
  appt: AppointmentForOverlapMeta,
): { title: string; with?: string } {
  switch (appt.appointmentType) {
    case "CONSULTATION":
      return {
        title: appt.consultation?.consultationPlan?.title || "Consultation",
        with: appt.consultation?.requestedBy?.user?.name || undefined,
      };
    case "MENTORSHIP":
      return {
        title: appt.mentorship?.mentorshipPlan?.title || "Subscription",
        with: appt.mentorship?.requestedBy?.user?.name || undefined,
      };
    case "WEBINAR":
      return { title: appt.webinar?.webinarPlan?.title || "Webinar" };
    case "CLASS":
      return { title: appt.class?.classPlan?.title || "Class" };
    case "TRIAL":
      return {
        title: "Trial session",
        with: appt.trial?.learnerProfile?.user?.name || undefined,
      };
    case "EXTRA_SESSION":
      return { title: "Extra session" };
    default:
      return { title: appt.appointmentType || "Unknown" };
  }
}

/** A webinar or class still in draft whose plan `ownerProfileId` owns; a co-host's view of it is not one. */
function isOwnDraftEvent(
  appt: AppointmentForOverlapMeta,
  ownerProfileId: string | undefined,
): boolean {
  const event = appt.class ?? appt.webinar;
  const plan = appt.class?.classPlan ?? appt.webinar?.webinarPlan;
  return (
    event?.status === "DRAFT" &&
    ownerProfileId !== undefined &&
    plan?.expertProfileId === ownerProfileId
  );
}

/** Every 30-min epoch bucket a row touches; none for a missing, invalid or empty interval. */
function bucketsOf(slot: { startsAt: Date; endsAt: Date }): number[] {
  if (!slot.startsAt || !slot.endsAt) return [];
  const startMs = new Date(slot.startsAt).getTime();
  const endMs = new Date(slot.endsAt).getTime();
  if (isNaN(startMs) || isNaN(endMs) || endMs <= startMs) return [];
  const buckets: number[] = [];
  const lastBucket = Math.floor((endMs - 1) / THIRTY_MIN_MS);
  for (let b = Math.floor(startMs / THIRTY_MIN_MS); b <= lastBucket; b++) {
    buckets.push(b);
  }
  return buckets;
}

/** Buckets each appointment's display metadata by every 30-min epoch bucket
 * its slot spans — mirrors buildAppointmentIndex's alignment so a lookup with
 * {@link overlapMetaCandidatesFor} finds the same overlaps getSlotBookingStatus
 * would. */
export function buildOverlapMetaIndex(
  appointments: AppointmentForOverlapMeta[],
  /** The expert whose grid this is; their own draft events are marked. */
  ownerProfileId?: string,
): Map<number, OverlapAppointmentMeta[]> {
  const index = new Map<number, OverlapAppointmentMeta[]>();
  for (const appt of appointments) {
    const { title, with: withUser } = extractOverlapTitleAndParticipant(appt);
    const meta: OverlapAppointmentMeta = {
      id: appt.id,
      type: appt.appointmentType,
      title,
      with: withUser,
      ...(isOwnDraftEvent(appt, ownerProfileId) ? { draft: true } : {}),
    };
    for (const slot of appt.occurrences) {
      if (!slot.startsAt || !slot.endsAt) continue;
      const startMs = new Date(slot.startsAt).getTime();
      const endMs = new Date(slot.endsAt).getTime();
      if (isNaN(startMs) || isNaN(endMs) || endMs <= startMs) continue;
      const firstBucket = Math.floor(startMs / THIRTY_MIN_MS);
      const lastBucket = Math.floor((endMs - 1) / THIRTY_MIN_MS);
      for (let b = firstBucket; b <= lastBucket; b++) {
        const bucket = index.get(b);
        if (bucket) bucket.push(meta);
        else index.set(b, [meta]);
      }
    }
  }
  return index;
}

/** Dedupe-by-id overlap lookup spanning every 30-min bucket [startMs, endMs)
 * touches — safe even if the interval isn't itself epoch-aligned. */
export function overlapMetaCandidatesFor(
  index: Map<number, OverlapAppointmentMeta[]>,
  startMs: number,
  endMs: number,
): OverlapAppointmentMeta[] {
  const firstBucket = Math.floor(startMs / THIRTY_MIN_MS);
  const lastBucket = Math.floor((endMs - 1) / THIRTY_MIN_MS);
  const seen = new Set<string>();
  const out: OverlapAppointmentMeta[] = [];
  for (let b = firstBucket; b <= lastBucket; b++) {
    const bucket = index.get(b);
    if (!bucket) continue;
    for (const m of bucket) {
      if (!seen.has(m.id)) {
        seen.add(m.id);
        out.push(m);
      }
    }
  }
  return out;
}

/**
 * A hold: a tentative SCHEDULED row, or any row of a request approved but unpaid.
 * A released (RESCHEDULED) row and a moving booking's PENDING parent are not.
 */
export function isUnconfirmedHold(
  appt: AppointmentForOverlapMeta,
  occurrence: OccurrenceForOverlapMeta,
): boolean {
  if (
    occurrence.isTentative === true &&
    occurrence.completionStatus === "SCHEDULED"
  ) {
    return true;
  }
  const request = appt.consultation ?? appt.mentorship;
  return request?.status === "APPROVED_PENDING_PAYMENT";
}

/**
 * The 30-min buckets held only by the host's unconfirmed bookings. A confirmed host
 * session clears one, as does any `otherOccupied` time: busy and nothing more.
 */
export function buildHeldBuckets(
  appointments: AppointmentForOverlapMeta[],
  otherOccupied: Iterable<{ startsAt: Date; endsAt: Date }> = [],
): Set<number> {
  const held = new Set<number>();
  const cleared = new Set<number>();
  for (const appt of appointments) {
    for (const slot of appt.occurrences) {
      const target = isUnconfirmedHold(appt, slot) ? held : cleared;
      for (const bucket of bucketsOf(slot)) target.add(bucket);
    }
  }
  for (const slot of otherOccupied) {
    for (const bucket of bucketsOf(slot)) cleared.add(bucket);
  }
  for (const bucket of cleared) held.delete(bucket);
  return held;
}

/** Whether every 30-min bucket `[startMs, endMs)` touches is held and nothing else. */
export function isHeldOnly(
  held: ReadonlySet<number>,
  startMs: number,
  endMs: number,
): boolean {
  const firstBucket = Math.floor(startMs / THIRTY_MIN_MS);
  const lastBucket = Math.floor((endMs - 1) / THIRTY_MIN_MS);
  for (let b = firstBucket; b <= lastBucket; b++) {
    if (!held.has(b)) return false;
  }
  return lastBucket >= firstBucket;
}
