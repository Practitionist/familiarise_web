/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaLike } from "../../lib/prisma";

vi.mock("../../lib/prisma", () => ({
  ALLOCATION_TX_TIMEOUT_MS: undefined,
  ALLOCATION_TX_MAX_WAIT_MS: undefined,
  __esModule: true,
  default: {},
}));

type Probe = (
  db: PrismaLike,
  now: Date,
  outOfTime: () => boolean,
) => Promise<boolean>;

vi.mock("../../lib/cron/cleanup-registry", async () => {
  const real = async (path: string, name: string): Promise<Probe> =>
    (await vi.importActual<Record<string, Probe>>(path))[name];
  return {
    CLEANUP_JOB_BUILDERS: {
      "release-earnings": {
        idle: {
          hasWork: await real(
            "../../scripts/earnings/release-earnings",
            "hasReleasableEarningsWork",
          ),
        },
      },
      "auto-complete-appointments": {
        idle: {
          hasWork: await real(
            "../../scripts/appointments/auto-complete-appointments",
            "hasAutoCompleteWork",
          ),
        },
      },
      "support-sla-sweep": {
        idle: {
          hasWork: await real(
            "../../lib/support/sla-sweep",
            "hasSupportSlaSweepWork",
          ),
        },
      },
    },
  };
});

import {
  IDLE_PROBE_BUDGET_MS,
  IDLE_PROBE_STATEMENT_TIMEOUT_MS,
  probeTick,
} from "../../lib/cron/idle-probe";
import { samplePendingAges } from "../../lib/cron/pending-ages";
import { NO_SCHEDULING_AGES } from "../fixtures/scheduling-ages-idle.vt";

const TICK_CLAIM_TIMEOUT_MS = 5_000;
const due = [
  "release-earnings",
  "auto-complete-appointments",
  "support-sla-sweep",
];

let clock = 0;
let starts: { model: string; at: number }[] = [];
let settings: unknown[] = [];
let txOptions: unknown;
let gaugeRows: () => unknown[] = () => [];
let gaugeReads = 0;

/** A fake transaction whose every `findFirst` finds nothing after `costOf(model)` ms of fake time. */
function fakeDb(costOf: (model: string) => number | Error) {
  const tx = new Proxy(
    {},
    {
      get: (_target, model: string) => {
        if (model === "$queryRaw") {
          return async (sql: unknown, ...values: unknown[]) => {
            if (!Array.isArray(sql)) {
              gaugeReads += 1;
              return gaugeRows();
            }
            settings.push(...values);
            return [];
          };
        }
        return {
          findFirst: async () => {
            starts.push({ model, at: clock });
            const cost = costOf(model);
            if (cost instanceof Error) throw cost;
            clock += cost;
            return null;
          },
        };
      },
    },
  );
  return {
    $transaction: async (
      fn: (t: unknown) => Promise<unknown>,
      options: unknown,
    ) => {
      txOptions = options;
      return fn(tx);
    },
  };
}

beforeEach(() => {
  clock = 0;
  starts = [];
  settings = [];
  txOptions = undefined;
  gaugeRows = () => [];
  gaugeReads = 0;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

const earnings = new Set(["expertEarnings", "organizationEarnings"]);

describe("idle probe deadline", () => {
  it("starts no statement after the budget and dispatches the unfinished probe", async () => {
    // release-earnings: two 950 ms reads, idle at 1.9 s. auto-complete: 600 ms reads.
    const db = fakeDb((model) => (earnings.has(model) ? 950 : 600));

    const { idle } = await probeTick(due, db as never, new Date());

    expect(idle).toEqual(["release-earnings"]);
    expect(starts.map((s) => s.model)).toEqual([
      "expertEarnings",
      "organizationEarnings",
      "appointmentOccurrence",
    ]);
    for (const { at } of starts) expect(at).toBeLessThan(IDLE_PROBE_BUDGET_MS);
    expect(clock).toBeLessThanOrEqual(
      IDLE_PROBE_BUDGET_MS + IDLE_PROBE_STATEMENT_TIMEOUT_MS,
    );
    expect(clock).toBeLessThan(TICK_CLAIM_TIMEOUT_MS);
    expect(settings).toEqual([String(IDLE_PROBE_STATEMENT_TIMEOUT_MS)]);
    expect(txOptions).toEqual({
      maxWait: IDLE_PROBE_BUDGET_MS,
      timeout: IDLE_PROBE_BUDGET_MS + IDLE_PROBE_STATEMENT_TIMEOUT_MS,
    });
  });

  it("dispatches a target whose statement Postgres cancelled, keeping earlier idle answers", async () => {
    const cancelled = Object.assign(
      new Error("canceling statement due to statement timeout"),
      { code: "57014" },
    );
    const db = fakeDb((model) =>
      earnings.has(model)
        ? 100
        : model === "appointmentOccurrence"
          ? cancelled
          : 100,
    );

    const { idle } = await probeTick(due, db as never, new Date());

    expect(idle).toEqual(["release-earnings"]);
    // The aborted transaction runs nothing more; support-sla-sweep is dispatched unprobed.
    expect(starts.map((s) => s.model)).not.toContain("supportCase");
  });

  it("marks every probe idle when all finish inside the budget", async () => {
    const db = fakeDb(() => 10);

    const { idle } = await probeTick(due, db as never, new Date());

    expect(idle).toEqual(due);
    expect(clock).toBeLessThan(IDLE_PROBE_BUDGET_MS);
  });
});

describe("pending-age gauges", () => {
  const ages = {
    refundsOwed: 4_000,
    payoutsStuck: 0,
    dunningNotices: 0,
    disputesDue: 0,
    webhookEvents: 120,
    emailRetries: 0,
    notificationRetries: 0,
    chatMarks: 0,
    chatDirty: 0,
  };

  it("reads the gauges in their own bounded transaction", async () => {
    gaugeRows = () => [ages];
    const pendingAges = await samplePendingAges(
      fakeDb(() => 10) as never,
      new Date(),
    );

    // No parked capture and no scheduling cohort: the fake finds no row.
    expect(pendingAges).toEqual({
      ...ages,
      parkedCaptures: 0,
      ...NO_SCHEDULING_AGES,
    });
    expect(gaugeReads).toBe(1);
    expect(settings).toEqual([String(IDLE_PROBE_STATEMENT_TIMEOUT_MS)]);
    // The parked-capture read, then one read per scheduling cohort.
    expect(starts.map((s) => s.model)).toEqual([
      "payment",
      "trial",
      "rescheduleRequest",
      "payment",
      "consultation",
      "mentorship",
      "streamRevocationOutbox",
      "appointmentOccurrence",
    ]);
  });

  const MONEY = { ...ages, parkedCaptures: 0 };

  it("returns the money gauges when the budget is spent before the scheduling reads start", async () => {
    gaugeRows = () => [ages];
    // The parked-capture read ends with less than one statement timeout of budget left.
    const pendingAges = await samplePendingAges(
      fakeDb((model) =>
        model === "payment"
          ? IDLE_PROBE_BUDGET_MS - IDLE_PROBE_STATEMENT_TIMEOUT_MS
          : 10,
      ) as never,
      new Date(),
    );

    expect(pendingAges).toStrictEqual(MONEY);
    expect(starts.map((s) => s.model)).toEqual(["payment"]);
  });

  it("returns the money gauges and the scheduling gauges already read when the budget is spent part-way", async () => {
    gaugeRows = () => [ages];
    const pendingAges = await samplePendingAges(
      fakeDb((model) =>
        model === "rescheduleRequest" ? IDLE_PROBE_BUDGET_MS : 10,
      ) as never,
      new Date(),
    );

    expect(pendingAges).toStrictEqual({
      ...MONEY,
      unpaidTrialHolds: 0,
      rescheduleProposals: 0,
    });
    expect(starts.map((s) => s.model)).toEqual([
      "payment",
      "trial",
      "rescheduleRequest",
    ]);
  });

  it("returns the money gauges when a scheduling read throws, and when the transaction then fails to commit", async () => {
    gaugeRows = () => [ages];
    const failing = () =>
      fakeDb((model) =>
        model === "rescheduleRequest" ? new Error("statement timeout") : 10,
      );
    const read = { ...MONEY, unpaidTrialHolds: 0 };

    expect(
      await samplePendingAges(failing() as never, new Date()),
    ).toStrictEqual(read);
    expect(starts.map((s) => s.model)).toEqual([
      "payment",
      "trial",
      "rescheduleRequest",
    ]);

    const { $transaction } = failing();
    const uncommitted = {
      $transaction: async (...args: Parameters<typeof $transaction>) => {
        await $transaction(...args);
        throw new Error("current transaction is aborted");
      },
    };
    expect(
      await samplePendingAges(uncommitted as never, new Date()),
    ).toStrictEqual(read);
  });

  it("starts no parked-capture read once the gauge statement spends the budget", async () => {
    gaugeRows = () => {
      clock = IDLE_PROBE_BUDGET_MS;
      return [ages];
    };
    const pendingAges = await samplePendingAges(
      fakeDb(() => 10) as never,
      new Date(),
    );

    expect(gaugeReads).toBe(1);
    expect(starts.map((s) => s.model)).not.toContain("payment");
    expect(pendingAges).toBeNull();
  });

  it("is null when the gauge read fails", async () => {
    gaugeRows = () => {
      throw new Error("gauge query failed");
    };
    await expect(
      samplePendingAges(fakeDb(() => 10) as never, new Date()),
    ).resolves.toBeNull();
  });

  it("is never read by the idle probe, so slot admission does not wait on it", async () => {
    gaugeRows = () => [ages];
    const { idle } = await probeTick(
      due,
      fakeDb(() => 10) as never,
      new Date(),
    );

    expect(idle).toEqual(due);
    expect(gaugeReads).toBe(0);
  });
});
