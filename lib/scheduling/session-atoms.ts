const ATOM_MS = 30 * 60 * 1000;

/** Whole-session picks as the half-hour list the scheduling APIs expect. */
export function atomsOf(
  picks: readonly { startsAt: string; endsAt: string }[],
): { startsAt: string; endsAt: string }[] {
  return picks.flatMap((pick) => {
    const atoms: { startsAt: string; endsAt: string }[] = [];
    const endMs = new Date(pick.endsAt).getTime();
    for (
      let at = new Date(pick.startsAt).getTime();
      at < endMs;
      at += ATOM_MS
    ) {
      atoms.push({
        startsAt: new Date(at).toISOString(),
        endsAt: new Date(at + ATOM_MS).toISOString(),
      });
    }
    return atoms;
  });
}
