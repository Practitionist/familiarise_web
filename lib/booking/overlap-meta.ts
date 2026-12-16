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
}

interface OccurrenceForOverlapMeta {
  id: string;
  startsAt: Date;
  endsAt: Date;
  isTentative?: boolean | null;
  completionStatus?: string | null;
}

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
  webinar?: { webinarPlan?: { title?: string | null } | null } | null;
  class?: { classPlan?: { title?: string | null } | null } | null;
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
    default:
      return { title: appt.appointmentType || "Unknown" };
  }
}

/** Buckets each appointment's display metadata by every 30-min epoch bucket
 * its slot spans — mirrors buildAppointmentIndex's alignment so a lookup with
 * {@link overlapMetaCandidatesFor} finds the same overlaps getSlotBookingStatus
 * would. */
export function buildOverlapMetaIndex(
  appointments: AppointmentForOverlapMeta[],
): Map<number, OverlapAppointmentMeta[]> {
  const index = new Map<number, OverlapAppointmentMeta[]>();
  for (const appt of appointments) {
    const { title, with: withUser } = extractOverlapTitleAndParticipant(appt);
    const meta: OverlapAppointmentMeta = {
      id: appt.id,
      type: appt.appointmentType,
      title,
      with: withUser,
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
 * Whether an occurrence holds its time for a booking that is not confirmed
 * yet: a fresh tentative row (an unpaid checkout, a request awaiting an
 * answer, an unpaid trial), or any row of a request approved but not yet paid.
 * A row released for a reschedule is tentative too, but it is a move, not a
 * hold; and a booking being moved sits at PENDING with confirmed rows, so the
 * parent's PENDING alone says nothing.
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
 * The 30-min epoch buckets where every one of the host's bookings is an
 * unconfirmed hold; a confirmed session sharing the bucket keeps it booked.
 * Aligned like {@link buildOverlapMetaIndex}.
 */
export function buildHeldBuckets(
  appointments: AppointmentForOverlapMeta[],
): Set<number> {
  const held = new Set<number>();
  const confirmed = new Set<number>();
  for (const appt of appointments) {
    for (const slot of appt.occurrences) {
      if (!slot.startsAt || !slot.endsAt) continue;
      const startMs = new Date(slot.startsAt).getTime();
      const endMs = new Date(slot.endsAt).getTime();
      if (isNaN(startMs) || isNaN(endMs) || endMs <= startMs) continue;
      const target = isUnconfirmedHold(appt, slot) ? held : confirmed;
      const firstBucket = Math.floor(startMs / THIRTY_MIN_MS);
      const lastBucket = Math.floor((endMs - 1) / THIRTY_MIN_MS);
      for (let b = firstBucket; b <= lastBucket; b++) target.add(b);
    }
  }
  for (const bucket of confirmed) held.delete(bucket);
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
