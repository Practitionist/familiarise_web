/** Which of its sessions a class seat was given, in the order they pay. */
import { ownSessionOf } from "@/lib/booking/class-series";
import { isVerifiedDelivery } from "@/lib/booking/entitlement";

/** What a seat's rows are dated from: its held sessions in order, and whether none it keeps is left. */
export interface HeldSessions {
  ends: Date[];
  allHeld: boolean;
}

/**
 * The seat's held sessions, one per number it was sold. A session given back
 * for a refund is not the seat's, held or not. Pure.
 */
export function heldSessionsOf(args: {
  sessionsSold: readonly number[];
  occurrences: readonly {
    id: string;
    ordinal: number;
    endsAt: Date;
    completionStatus: string;
    isTentative: boolean;
    deletedAt: Date | null;
  }[];
  /** The payment's live refund keys. */
  refundKeys: readonly string[];
}): HeldSessions {
  const givenBack = new Set(
    args.refundKeys.flatMap((key) => {
      const id = ownSessionOf(key)?.occurrenceId;
      return args.occurrences.filter((o) => o.id === id).map((o) => o.ordinal);
    }),
  );
  const kept = new Set(args.sessionsSold.filter((n) => !givenBack.has(n)));
  const endByNumber = new Map<number, Date>();
  for (const o of args.occurrences) {
    if (o.isTentative || !isVerifiedDelivery(o) || !kept.has(o.ordinal)) {
      continue;
    }
    const seen = endByNumber.get(o.ordinal);
    if (!seen || o.endsAt > seen) endByNumber.set(o.ordinal, o.endsAt);
  }
  const ends = [...endByNumber.values()].sort(
    (a, b) => a.getTime() - b.getTime(),
  );
  return { ends, allHeld: kept.size > 0 && ends.length >= kept.size };
}
