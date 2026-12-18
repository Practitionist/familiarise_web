/**
 * An in-memory `EmailSendingStop` table for unit tests: the reads and the
 * conditional writes the stop module makes, with the same match rules.
 */
import type { EmailSendingStopReason } from "@prisma/client";
import type {
  FailedEmailStore,
  RelayStopTx,
} from "@/jobs/email/retry-failed-emails";

export interface FakeStop {
  reason: EmailSendingStopReason;
  refusal: string;
  refusedAt: Date;
  until: Date;
}

type UntilFilter = Date | { lt: Date } | undefined;

function untilMatches(until: Date, filter: UntilFilter): boolean {
  if (filter === undefined) return true;
  if (filter instanceof Date) return until.getTime() === filter.getTime();
  return until.getTime() < filter.lt.getTime();
}

export function fakeStopStore(initial: FakeStop | null = null) {
  let row: FakeStop | null = initial ? { ...initial } : null;
  const hits = (where: { until?: UntilFilter }) =>
    row !== null && untilMatches(row.until, where.until);
  const emailSendingStop = {
    findUnique: jest.fn(async () => (row ? { ...row } : null)),
    createMany: jest.fn(async (args: { data: FakeStop | FakeStop[] }) => {
      if (row) return { count: 0 };
      const [data] = [args.data].flat();
      row = {
        reason: data.reason,
        refusal: data.refusal,
        refusedAt: data.refusedAt,
        until: data.until,
      };
      return { count: 1 };
    }),
    updateMany: jest.fn(
      async (args: {
        where: { until?: UntilFilter };
        data: Partial<FakeStop>;
      }) => {
        if (!row || !hits(args.where)) return { count: 0 };
        row = { ...row, ...args.data };
        return { count: 1 };
      },
    ),
    deleteMany: jest.fn(async (args: { where: { until?: UntilFilter } }) => {
      if (!row || !hits(args.where)) return { count: 0 };
      row = null;
      return { count: 1 };
    }),
  };
  return { emailSendingStop, current: () => row };
}

export const STOP_UNTIL = new Date("2026-06-17T00:00:00Z");

export const dailyStop = (until = STOP_UNTIL): FakeStop => ({
  reason: "DAILY_QUOTA",
  refusal:
    "daily_quota_exceeded: You have exceeded your daily email sending quota.",
  refusedAt: new Date(until.getTime() - 3_600_000),
  until,
});

/** No sending stop, and transactions on the store itself, for a relay store a test builds by hand. */
export function noSendingStop(self: () => FailedEmailStore) {
  return {
    emailSendingStop: fakeStopStore().emailSendingStop,
    $transaction: <T>(fn: (tx: RelayStopTx) => Promise<T>) => fn(self()),
  };
}
