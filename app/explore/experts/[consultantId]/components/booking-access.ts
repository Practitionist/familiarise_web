import { isOperatorRole } from "@/lib/auth/operator-session-policy";

export type BookingBlock = "backoffice" | "own-plan";

/**
 * Why a signed-in viewer may not book this expert's plans, or null. Personas
 * compose, so an expert may book another expert; never their own plan.
 */
export function bookingBlockFor(
  viewer:
    | { role?: string | null; consultantProfileId?: string | null }
    | null
    | undefined,
  expertProfileId: string,
): BookingBlock | null {
  if (!viewer) return null;
  if (isOperatorRole(viewer.role)) return "backoffice";
  if (
    viewer.consultantProfileId &&
    viewer.consultantProfileId === expertProfileId
  ) {
    return "own-plan";
  }
  return null;
}

export const BOOKING_BLOCK_COPY: Record<
  BookingBlock,
  { title: string; body: string }
> = {
  backoffice: {
    title: "Personal account required",
    body: "Back-office accounts can't book. Sign in with a personal account to book this expert.",
  },
  "own-plan": {
    title: "This is your own plan",
    body: "Learners book it from this page; you can't book a session with yourself.",
  },
};
