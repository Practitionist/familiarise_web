/** The expert's standing as the locked read in `lib/booking/expert-standing.ts` returns it. */
import { vi } from "vitest";
export interface StandingFacts {
  verificationStatus: string;
  deletedAt: Date | null;
  isAcceptingRequests?: boolean;
  bookingMode?: "INSTANT" | "REQUEST";
  maxOpenRequests?: number | null;
}

export const VERIFIED_STANDING: StandingFacts = {
  verificationStatus: "VERIFIED",
  deletedAt: null,
};

/** A `$queryRaw` double answering the share-locked standing read with `facts`. */
export function standingRead(facts: StandingFacts = VERIFIED_STANDING) {
  return vi.fn(async () => [
    {
      verificationStatus: facts.verificationStatus,
      deletedAt: facts.deletedAt,
      isAcceptingRequests: facts.isAcceptingRequests ?? true,
      bookingMode: facts.bookingMode ?? "INSTANT",
      maxOpenRequests: facts.maxOpenRequests ?? null,
    },
  ]);
}
