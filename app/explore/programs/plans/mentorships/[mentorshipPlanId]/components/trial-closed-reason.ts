import type { TrialOffer } from "@/lib/trials/plan-offer";

/** Why there is no trial to book, or null when there is one. */
export function trialClosedReason(offer: TrialOffer, mentorName: string) {
  if (offer === "open") return null;
  return offer === "held"
    ? `You have already booked or had a trial with ${mentorName}.`
    : `${mentorName} isn’t taking new trials right now.`;
}
