/**
 * A mentorship's sessions count in the programme period each was set in, so what a refund or a close gives back goes to
 * the period that counted it. Pure: `reverseBookingUtilization` reads the rows and writes what this answers.
 */

/** One sale's counted batch: the sessions set together, in one period. */
export interface UsageBatch {
  programAssignmentId: string;
  uses: number;
  pricePaise: number;
  wasOverage: boolean;
  /** Where its sessions start in the booking's list of counted sessions, which keeps them in the order they were counted. */
  firstSession: number;
}

/** What one period gives back. */
export interface PeriodReturn {
  programAssignmentId: string;
  uses: number;
  paise: number;
}

/** What each period counted for the sale, and what it gave back already. */
export interface PeriodUse {
  consumed: number;
  pricePaise: number;
  overCapBatches: number;
  reversed: number;
  reversedPaise: number;
}

/** The sessions that keep their place, by id, with the part of their price still paid; null where a refund names none. */
export type KeptSessions = ReadonlyMap<string, number>;

interface Wanted {
  uses: number;
  paise: number;
}

/** What of each period's count belongs to sessions that are given back, all of it so far. */
function wantedByPeriod(
  batches: readonly UsageBatch[],
  sessionIds: readonly string[],
  kept: KeptSessions,
): Map<string, Wanted> {
  const wanted = new Map<string, Wanted>();
  for (const batch of batches) {
    const ids = sessionIds.slice(
      batch.firstSession,
      batch.firstSession + batch.uses,
    );
    const notPaidFor = ids.reduce((n, id) => n + 1 - (kept.get(id) ?? 0), 0);
    const before = wanted.get(batch.programAssignmentId);
    wanted.set(batch.programAssignmentId, {
      uses: (before?.uses ?? 0) + ids.filter((id) => !kept.has(id)).length,
      paise:
        (before?.paise ?? 0) +
        Math.round((batch.pricePaise * notPaidFor) / batch.uses),
    });
  }
  return wanted;
}

/** Takes `total` from the periods: first what each is wanted for, then, with `all`, whatever is left of the last counted one first. */
function share(
  total: number,
  periods: readonly { wanted: number; standing: number }[],
  all: boolean,
): number[] {
  let left = total;
  const taken = periods.map(({ wanted, standing }) => {
    const part = Math.max(0, Math.min(left, wanted, standing));
    left -= part;
    return part;
  });
  if (!all) return taken;
  return taken.map((part, i) => {
    const more = Math.max(0, Math.min(left, periods[i].standing - part));
    left -= more;
    return part + more;
  });
}

/**
 * Divides what goes back over the periods that counted it. The sessions given back name their period; what names no
 * session comes off the period that counted last. The price of a session that keeps its place is never given back.
 */
export function returnByPeriod(
  back: { uses: number; paise: number },
  sale: {
    batches: readonly UsageBatch[];
    periods: ReadonlyMap<string, PeriodUse>;
  },
  sessions: { ids: readonly string[]; kept: KeptSessions } | null,
): PeriodReturn[] {
  const last = new Map(
    sale.batches.map((b) => [b.programAssignmentId, b.firstSession]),
  );
  const periods = [...sale.periods].sort(
    ([a], [b]) => (last.get(b) ?? 0) - (last.get(a) ?? 0),
  );
  const wanted = sessions
    ? wantedByPeriod(sale.batches, sessions.ids, sessions.kept)
    : new Map<string, Wanted>();
  const of = (
    what: keyof Wanted,
    counted: "consumed" | "pricePaise",
    gone: "reversed" | "reversedPaise",
    all: boolean,
  ) =>
    share(
      back[what],
      periods.map(([id, use]) => ({
        wanted: (wanted.get(id)?.[what] ?? 0) - use[gone],
        standing: Math.max(0, use[counted] - use[gone]),
      })),
      all,
    );
  const uses = of("uses", "consumed", "reversed", true);
  const paise = of("paise", "pricePaise", "reversedPaise", !sessions);
  return periods.map(([programAssignmentId], i) => ({
    programAssignmentId,
    uses: uses[i],
    paise: paise[i],
  }));
}
