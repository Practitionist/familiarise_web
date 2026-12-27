/**
 * An in-memory `EmailSendingStop` table for unit tests: the reads, the
 * conditional claim and release of a trial, its end by the recording of an
 * accepted send, and the atomic upsert that records a refusal, with the same match rules as the SQL. The quota numbers
 * are set by the test; the statement that records them runs on the database tier.
 */
import { vi } from "vitest";
import type { EmailSendingStopReason, Prisma } from "@prisma/client";
import type {
  FailedEmailStore,
  RelayStopTx,
} from "@/jobs/email/retry-failed-emails";
import { ACTIONABLE_STOP_MS } from "@/lib/email/sending-stop";

export interface FakeStop {
  reason: EmailSendingStopReason;
  refusal: string;
  refusedAt: Date;
  until: Date;
  trialUntil?: Date | null;
  alertedAt?: Date | null;
}

/** The quota columns a test sets; any left out are null. */
export interface FakeUsage {
  dailyUsed?: number | null;
  dailyLimit?: number | null;
  dailyResetsAt?: Date | null;
  monthlyUsed?: number | null;
  monthlyLimit?: number | null;
  monthlyResetsAt?: Date | null;
  dailyReadLimit?: number | null;
  monthlyReadLimit?: number | null;
  dailyPlanLimit?: number | null;
  monthlyPlanLimit?: number | null;
  limitsFromRead?: boolean;
  usageReadAt?: Date | null;
  planLimitSetAt?: Date | null;
  planLimitOpsActionId?: string | null;
  limitReason?: EmailSendingStopReason | null;
  limitUntil?: Date | null;
  monthlyCheckedAt?: Date | null;
}

type Row = FakeStop & { trialUntil: Date | null; alertedAt: Date | null };
/** A row whose stop was ended keeps the row with its stop columns null. */
type StoredRow = Omit<Row, "reason" | "refusal" | "refusedAt" | "until"> & {
  reason: EmailSendingStopReason | null;
  refusal: string | null;
  refusedAt: Date | null;
  until: Date | null;
};
type Where = Prisma.EmailSendingStopWhereInput;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !(value instanceof Date);

/** The instant filters the stop module writes: equality (a Date or null), `lte` and `lt`. */
function instantMatches(value: Date | null, filter: unknown): boolean {
  if (filter === undefined) return true;
  if (filter === null || filter instanceof Date) {
    return value?.getTime() === filter?.getTime();
  }
  if (!isRecord(filter) || value === null) return false;
  const { lte, lt } = filter;
  if (lte instanceof Date && value.getTime() > lte.getTime()) return false;
  if (lt instanceof Date && value.getTime() >= lt.getTime()) return false;
  return true;
}

function matches(
  row: StoredRow & Pick<Required<FakeUsage>, "limitUntil" | "monthlyCheckedAt">,
  where: Where,
): boolean {
  const or = Array.isArray(where.OR) ? where.OR : undefined;
  return (
    instantMatches(row.until, where.until) &&
    instantMatches(row.limitUntil, where.limitUntil) &&
    instantMatches(row.monthlyCheckedAt, where.monthlyCheckedAt) &&
    instantMatches(row.trialUntil, where.trialUntil) &&
    (or === undefined || or.some((clause) => matches(row, clause)))
  );
}

const NO_USAGE: Required<FakeUsage> = {
  dailyUsed: null,
  dailyLimit: null,
  dailyResetsAt: null,
  monthlyUsed: null,
  monthlyLimit: null,
  monthlyResetsAt: null,
  dailyReadLimit: null,
  monthlyReadLimit: null,
  dailyPlanLimit: null,
  monthlyPlanLimit: null,
  limitsFromRead: false,
  usageReadAt: null,
  planLimitSetAt: null,
  planLimitOpsActionId: null,
  limitReason: null,
  limitUntil: null,
  monthlyCheckedAt: null,
};

/** The stop columns of a row while sending runs. */
const NO_STOP = {
  reason: null,
  refusal: null,
  refusedAt: null,
  until: null,
  trialUntil: null,
};

export function fakeStopStore(
  initial: FakeStop | null = null,
  usage: FakeUsage = {},
  /** The database clock the admission read compares against. */
  dbNow: () => number = () => Date.now(),
) {
  let row: StoredRow | null = initial
    ? {
        ...initial,
        trialUntil: initial.trialUntil ?? null,
        alertedAt: initial.alertedAt ?? null,
      }
    : null;
  // A limit given as `dailyLimit` / `monthlyLimit` stands for the one in force: stored as the plan limit.
  let quota = {
    ...NO_USAGE,
    ...usage,
    dailyPlanLimit: usage.dailyPlanLimit ?? usage.dailyLimit ?? null,
    monthlyPlanLimit: usage.monthlyPlanLimit ?? usage.monthlyLimit ?? null,
  };
  const hasUsage = Object.keys(usage).length > 0;
  const emailSendingStop = {
    findUnique: vi.fn(async () =>
      row ? { ...row, ...quota } : hasUsage ? { ...NO_STOP, ...quota } : null,
    ),
    updateMany: vi.fn(
      async (args: {
        where: Where;
        data: Partial<Record<keyof StoredRow | keyof FakeUsage, unknown>>;
      }) => {
        const stored = { ...NO_STOP, alertedAt: null, ...row, ...quota };
        if ((!row && !hasUsage) || !matches(stored, args.where)) {
          return { count: 0 };
        }
        const { monthlyCheckedAt, limitReason, limitUntil, ...stop } =
          args.data as Partial<StoredRow & FakeUsage>;
        quota = {
          ...quota,
          ...(monthlyCheckedAt === undefined ? {} : { monthlyCheckedAt }),
          ...(limitReason === undefined ? {} : { limitReason }),
          ...(limitUntil === undefined ? {} : { limitUntil }),
        };
        if (row) row = { ...row, ...stop };
        return { count: 1 };
      },
    ),
  };
  /**
   * The recording upsert: its parameters start with the provider, reason,
   * refusal, refusedAt, until and the write's own instant, in that order. A
   * later deadline wins, a refusal always ends a trial in flight, and the
   * write that first makes the stop actionable (a quota, or more than
   * `ACTIONABLE_STOP_MS` left) stamps `alertedAt` and reports `alert`.
   */
  const $queryRaw = vi.fn(
    async (sql: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql.join("?");
      // The admission read around a claim: the locked row with the database clock.
      if (text.includes("FOR SHARE")) {
        return [{ ...NO_STOP, ...row, ...quota, now: new Date(dbNow()) }];
      }
      // The queue behind a refusal: one row, in one piece.
      if (text.includes("SKIP LOCKED")) return [{ id: "queued" }];
      // An accepted send recorded with the claim it held ends the refusal, as the recording statement does.
      const trial = sql.findIndex((part) =>
        part.startsWith('::boolean AND cur."trialUntil" = '),
      );
      if (
        row?.trialUntil &&
        trial > 0 &&
        values[trial - 1] === true &&
        instantMatches(row.trialUntil, values[trial])
      ) {
        row = { ...row, ...NO_STOP, alertedAt: null };
      }
      // Other row locks answer nothing, and recorded counts are database arithmetic: only a refusal is played here.
      if (!text.includes('"refusal", "refusedAt", "until", "createdAt"')) {
        return [];
      }
      const [, reason, refusal, refusedAt, until, now] = values as [
        string,
        EmailSendingStopReason,
        string,
        Date,
        Date,
        Date,
      ];
      const kept: Row =
        !row?.until || !row.reason || until > row.until
          ? {
              reason,
              refusal,
              refusedAt,
              until,
              trialUntil: null,
              alertedAt: row?.alertedAt ?? null,
            }
          : {
              ...row,
              reason: row.reason,
              refusal: row.refusal ?? "",
              refusedAt: row.refusedAt ?? row.until,
              until: row.until,
              trialUntil: null,
            };
      const actionable =
        kept.reason !== "RATE_LIMIT" ||
        kept.until.getTime() - now.getTime() > ACTIONABLE_STOP_MS;
      const alert = kept.alertedAt === null && actionable;
      row = { ...kept, alertedAt: alert ? now : kept.alertedAt };
      return [{ ...row, alert }];
    },
  );
  /** The stop as stored; null once it has ended. */
  const current = (): StoredRow | null => (row?.until ? row : null);
  return { emailSendingStop, $queryRaw, current };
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
  const stop = fakeStopStore();
  return {
    emailSendingStop: stop.emailSendingStop,
    $queryRaw: stop.$queryRaw,
    $transaction: <T>(fn: (tx: RelayStopTx) => Promise<T>) => fn(self()),
  };
}
