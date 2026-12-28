import { MANUAL_RUN_WORDS } from "@/lib/backoffice/manual-run-words";
import {
  CLEANUP_JOB_BUILDERS,
  getCleanupJobHandlers,
} from "@/lib/cron/cleanup-registry";
import { FINANCIAL_JOB_NAMES } from "@/lib/cron/financial-jobs";
import type { JobCategory, SystemJobRow } from "@/lib/cron/job-categories";
import {
  isWindowedTarget,
  jobNameFor,
  latestWindowStart,
  scheduleFor,
  type JobSchedule,
} from "@/lib/cron/schedule";

/** Money-list jobs that only expire unpaid orders and links; a reason is enough to run them. */
const NO_TYPED_CONFIRM = new Set(["cleanup-abandoned-payments"]);

/**
 * What Run now asks an operator to type: the word the route requires for a job that can refund, pay or
 * cancel for people. Any other money job asks in the dialog alone: "RUN PAYOUTS" for a payout job, else its slug.
 */
export function runConfirmPhrase(job: {
  id: string;
  jobName: string;
  category: JobCategory;
}): string | null {
  const word = MANUAL_RUN_WORDS[job.id];
  if (word) return word;
  if (
    !FINANCIAL_JOB_NAMES.has(job.jobName) ||
    NO_TYPED_CONFIRM.has(job.jobName)
  )
    return null;
  return job.category === "Payouts" ? "RUN PAYOUTS" : job.id;
}

const WEEKDAYS = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
];

function clock(minuteOfDay: number): string {
  const minute = ((minuteOfDay % 1440) + 1440) % 1440;
  const hh = String(Math.floor(minute / 60)).padStart(2, "0");
  const mm = String(minute % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

function cadence(everyMinutes: number): string {
  if (everyMinutes === 60) return "Hourly";
  if (everyMinutes % 60 === 0) return `Every ${everyMinutes / 60} hours`;
  return `Every ${everyMinutes} minutes`;
}

// India keeps one offset all year, so the IST label is the UTC window shifted by it.
const IST_OFFSET_MINUTES = 330;

/** "10:00 IST to 12:00 IST", with "the next day" when the window crosses midnight. */
function windowSpan(start: number, end: number, zone: "IST" | "UTC"): string {
  const crossesMidnight = Math.floor(end / 1440) > Math.floor(start / 1440);
  const nextDay = crossesMidnight ? " the next day" : "";
  return `${clock(start)} ${zone} to ${clock(end)} ${zone}${nextDay}`;
}

function describeSchedule(
  schedule: JobSchedule | undefined,
  shiftMinutes: number,
  zone: "IST" | "UTC",
): string {
  if (!schedule) return "Not on a schedule";
  const every = cadence(schedule.everyMinutes);
  const w = schedule.window;
  if (!w) return every;
  const start = w.startMinuteUtc + shiftMinutes;
  const end = start + w.windowMinutes;
  // A window opening after 18:30 UTC opens on the next calendar day in IST.
  const startsNextDay = start >= 1440;
  const span =
    w.windowMinutes >= 1440 ? "all day" : windowSpan(start, end, zone);
  let days = "daily";
  if (w.weekdayUtc !== undefined) {
    days = `on ${WEEKDAYS[(w.weekdayUtc + (startsNextDay ? 1 : 0)) % 7]}`;
  } else if (w.dayOfMonthUtc !== undefined) {
    const day = startsNextDay
      ? `the day after day ${w.dayOfMonthUtc}`
      : `day ${w.dayOfMonthUtc}`;
    days = w.monthsUtc
      ? `on ${day} of months ${w.monthsUtc.join(", ")}`
      : `on ${day} of each month`;
  }
  return `${every}, ${span}, ${days}`;
}

/** A human label for a ticker schedule in IST, read from the schedule catalog rather than copied. */
export function scheduleLabel(schedule: JobSchedule | undefined): string {
  return describeSchedule(schedule, IST_OFFSET_MINUTES, "IST");
}

/** The same schedule as the catalog defines it, in UTC. */
export function scheduleLabelUtc(schedule: JobSchedule | undefined): string {
  return describeSchedule(schedule, 0, "UTC");
}

/** A windowed job repeats its latest due window by hand, so it cannot run before its first window. */
function runBlocked(id: string, now: Date): string | null {
  return isWindowedTarget(id) && !latestWindowStart(id, now)
    ? "This job has not had a scheduled window yet, so there is nothing to run again."
    : null;
}

/**
 * The name a job's run rows carry. A ticker target whose runs are recorded
 * under another name is read by that name, as the schedule reads it; any other
 * job by the name its handlers run under.
 */
function runRowName(id: string): string {
  const target = scheduleFor(id)?.name;
  const recorded = target ? jobNameFor(target) : id;
  return recorded === id ? (getCleanupJobHandlers(id)?.job ?? id) : recorded;
}

/** The serialisable job list the System health page hands its client panel. */
export function systemJobRows(now = new Date()): SystemJobRow[] {
  return Object.entries(CLEANUP_JOB_BUILDERS).map(([id, { meta }]) => {
    const jobName = runRowName(id);
    return {
      id,
      jobName,
      category: meta.category,
      title: meta.title,
      operatorDescription: meta.operatorDescription ?? null,
      schedule: scheduleLabel(scheduleFor(id)),
      scheduleUtc: scheduleLabelUtc(scheduleFor(id)),
      confirmPhrase: runConfirmPhrase({
        id,
        jobName,
        category: meta.category,
      }),
      runBlocked: runBlocked(id, now),
    };
  });
}
