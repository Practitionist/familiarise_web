/**
 * The per-key throttle and the per-process breaker in beforeSend's
 * budget stage. One pin for the policy; the pattern classes keep their own
 * suites.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event } from "@sentry/nextjs";
import {
  applyErrorBudget,
  INFRA_THROTTLE_MS,
  resetSentryBudgetState,
} from "../../sentry.shared.config";

const thrown = (value: string, fn = "handler"): Event => ({
  exception: {
    values: [
      {
        type: "Error",
        value,
        stacktrace: {
          frames: [{ filename: "app/x.ts", function: fn, in_app: true }],
        },
      },
    ],
  },
});

describe("applyErrorBudget", () => {
  beforeEach(() => {
    resetSentryBudgetState();
    vi.useFakeTimers().setSystemTime(new Date("2026-10-02T00:00:00Z"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("passes the first event per key, drops a repeat in the window, passes a different key", () => {
    expect(applyErrorBudget(thrown("row 123 failed"))).not.toBeNull();
    // Same shape, different id: normalised to the same key.
    expect(applyErrorBudget(thrown("row 456 failed"))).toBeNull();
    expect(applyErrorBudget(thrown("other failure"))).not.toBeNull();
    vi.advanceTimersByTime(INFRA_THROTTLE_MS + 1);
    expect(applyErrorBudget(thrown("row 789 failed"))).not.toBeNull();
  });

  it("fingerprints pool exhaustion into one family and drops expected info", () => {
    const ev = applyErrorBudget(
      thrown("Timed out fetching a new connection from the connection pool"),
    );
    expect(ev?.fingerprint).toEqual(["prisma-pool-exhaustion"]);
    expect(
      applyErrorBudget({
        message: "x",
        level: "info",
        tags: { expected: "true" },
      }),
    ).toBeNull();
  });

  it("folds every database-unreachable wording into one family and one budget key", () => {
    const first = applyErrorBudget(
      thrown("Connection terminated due to connection timeout"),
    );
    expect(first?.fingerprint).toEqual(["database-unreachable"]);
    expect(
      applyErrorBudget(thrown("timeout exceeded when trying to connect")),
    ).toBeNull();
    expect(
      applyErrorBudget(thrown("Can't reach database server at db:5432")),
    ).toBeNull();
    expect(applyErrorBudget(thrown("connect EAUTHTIMEOUT"))).toBeNull();
  });

  it("caps a process at 10 events per hour, then resumes", () => {
    let passed = 0;
    for (let i = 0; i < 40; i++) {
      if (applyErrorBudget(thrown(`distinct failure ${"x".repeat(i)}`)))
        passed += 1;
    }
    expect(passed).toBe(10);
    expect(console.warn).toHaveBeenCalledTimes(1);
    // A fatal skips the open breaker but keeps its per-key throttle.
    const fatal = {
      ...thrown("WALLET_BALANCE_DRIFT"),
      level: "fatal" as const,
    };
    expect(applyErrorBudget(fatal)).not.toBeNull();
    expect(applyErrorBudget({ ...fatal })).toBeNull();
    vi.advanceTimersByTime(60 * 60 * 1000 + 1);
    expect(applyErrorBudget(thrown("after the hour"))).not.toBeNull();
  });

  it("fingerprints Prisma schema drift (P2021/P2022/missing column or table) as fatal and bypasses open breaker", () => {
    for (let i = 0; i < 35; i++) {
      applyErrorBudget(thrown(`noise event ${"x".repeat(i)}`));
    }

    const p2022 = applyErrorBudget(
      thrown("PrismaClientKnownRequestError: P2022 column missing"),
    );
    expect(p2022).not.toBeNull();
    expect(p2022?.fingerprint).toEqual(["prisma-schema-drift"]);
    expect(p2022?.level).toBe("fatal");

    // Repeat schema drift across another route within throttle window collapses to same family key.
    const p2021 = applyErrorBudget(
      thrown(
        "The table `public.SupportCaseAttachment` does not exist in the current database.",
        "otherRouteHandler",
      ),
    );
    expect(p2021).toBeNull();

    vi.advanceTimersByTime(INFRA_THROTTLE_MS + 1);
    const p2021AfterWindow = applyErrorBudget(
      thrown("Invalid `prisma.user.findUnique()` invocation: P2021"),
    );
    expect(p2021AfterWindow).not.toBeNull();
    expect(p2021AfterWindow?.fingerprint).toEqual(["prisma-schema-drift"]);
    expect(p2021AfterWindow?.level).toBe("fatal");
  });
});
