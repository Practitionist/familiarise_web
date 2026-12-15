import {
  liveOccurrencesOf,
  upcomingOccurrences,
} from "@/lib/appointments/occurrences";

type RunOccurrence = {
  id: string;
  startsAt: Date | string;
  endsAt: Date | string;
  completionStatus?: string | null;
  deletedAt?: Date | string | null;
};

type WebinarRun = {
  status?: string | null;
  deletedAt?: Date | string | null;
  appointment?: {
    deletedAt?: Date | string | null;
    occurrences?: RunOccurrence[] | null;
  } | null;
};

const ms = (value: Date | string) => new Date(value).getTime();

function isListedRun(run: WebinarRun): boolean {
  if (run.deletedAt || run.appointment?.deletedAt) return false;
  return run.status !== "CANCELLED" && run.status !== "DRAFT";
}

/**
 * The run a public webinar page registers for: the one whose next live session
 * starts soonest, else the run that ran last (the page then reads "ended"), else
 * the first listed run with no date. Date, seats, capacity, viewer state and
 * checkout all use this one run.
 */
export function registrationRun<T extends WebinarRun>(
  runs: T[] | null | undefined,
  now: Date = new Date(),
): { run: T; nextSession?: Date | string } | null {
  const listed = (runs ?? []).filter(isListedRun);

  let upcoming: { run: T; nextSession: Date | string } | null = null;
  for (const run of listed) {
    const next = upcomingOccurrences(
      run.appointment?.occurrences ?? [],
      now,
    )[0];
    if (next && (!upcoming || ms(next.startsAt) < ms(upcoming.nextSession))) {
      upcoming = { run, nextSession: next.startsAt };
    }
  }
  if (upcoming) return upcoming;

  let latest: { run: T; nextSession: Date | string } | null = null;
  for (const run of listed) {
    const last = liveOccurrencesOf(run.appointment?.occurrences ?? []).at(-1);
    if (last && (!latest || ms(last.startsAt) > ms(latest.nextSession))) {
      latest = { run, nextSession: last.startsAt };
    }
  }
  if (latest) return latest;

  return listed[0] ? { run: listed[0] } : null;
}
