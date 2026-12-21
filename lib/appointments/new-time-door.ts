import { isApprovedStatus } from "@/lib/appointments/status";

export const SUPPORT_PATH = "/support";

/** The allocate page of a consultation or mentorship; null when the row names neither. */
export function allocatePageHref(args: {
  consultantId: string;
  consultationId?: string | null;
  mentorshipId?: string | null;
}): string | null {
  const requestId = args.consultationId ?? args.mentorshipId;
  if (!requestId) return null;
  const type = args.consultationId ? "consultation" : "subscription";
  return `/dashboard/consultant/${encodeURIComponent(args.consultantId)}/requests/${encodeURIComponent(requestId)}/allocate?type=${type}`;
}

/**
 * Where an expert places a new time on a booking with no session left: the
 * allocation grid takes an approved request; anything else goes to support.
 */
export function newTimeDoor(args: {
  consultantId: string;
  status: string | null | undefined;
  consultationId?: string | null;
  mentorshipId?: string | null;
}): { label: string; href: string } {
  const href = isApprovedStatus(args.status) ? allocatePageHref(args) : null;
  return href
    ? { label: "Place a new time", href }
    : { label: "Contact support", href: SUPPORT_PATH };
}
