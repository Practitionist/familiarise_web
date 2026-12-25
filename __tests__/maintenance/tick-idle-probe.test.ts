/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const create = vi.hoisted(() => vi.fn());
const updateMany = vi.hoisted(() => vi.fn());
const findUnique = vi.hoisted(() => vi.fn());
const findFirst = vi.hoisted(() => vi.fn());
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      fn({ $queryRaw: async () => [] }),
    systemJobExecution: {
      create: (...a: unknown[]) => create(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
      findUnique: (...a: unknown[]) => findUnique(...a),
      findFirst: (...a: unknown[]) => findFirst(...a),
    },
  },
}));
vi.mock("../../lib/cron/cleanup-route", () => ({
  bearerMatches: (header: string | null, secret: string) =>
    header === `Bearer ${secret}`,
}));
vi.mock("../../lib/cron/cleanup-registry", () => ({
  CLEANUP_JOB_BUILDERS: {
    "maintenance-booking-remediation": {
      idle: { hasWork: vi.fn(async () => false) },
    },
    "release-earnings": { idle: { hasWork: vi.fn(async () => true) } },
    "sync-payment-earnings": {
      idle: {
        hasWork: vi.fn(async () => {
          throw new Error("statement timeout");
        }),
      },
    },
    "reconcile-ledgers": { idle: { alwaysRun: "aggregates" } },
  },
}));
vi.mock(
  "@/lib/cron/scheduling-ages",
  async () =>
    await vi.importActual<typeof import("../fixtures/scheduling-ages-idle")>(
      "../fixtures/scheduling-ages-idle",
    ),
);

import { PATCH, POST } from "../../app/api/health/jobs/tick/route";
import { TARGETS } from "../../lib/cron/schedule";
import { probeTick } from "../../lib/cron/idle-probe";
import prisma from "../../lib/prisma";
import { CLEANUP_JOB_BUILDERS } from "../../lib/cron/cleanup-registry";

const due = Object.keys(CLEANUP_JOB_BUILDERS);
function probeOf(slug: string) {
  const idle = CLEANUP_JOB_BUILDERS[slug].idle;
  return "hasWork" in idle ? vi.mocked(idle.hasWork, { deep: true }) : null;
}
const call = (targets: string[], extra = "") =>
  POST(
    new NextRequest(
      `https://x.test/api/health/jobs/tick?tickId=00000000-0000-8000-8000-000000000000&slot=2026-11-01T10:00:00.000Z&attempt=11111111-1111-4111-8111-111111111111&due=${targets.join(",")}${extra}`,
      { method: "POST", headers: { authorization: "Bearer s3cret" } },
    ),
  );

beforeEach(() => {
  vi.clearAllMocks();
  create.mockReset().mockResolvedValue({ id: "tick" });
  updateMany.mockReset().mockResolvedValue({ count: 1 });
  findFirst.mockReset().mockResolvedValue({ result: { appRelease: "sha-2" } });
  findUnique.mockReset().mockResolvedValue({
    result: {
      reason: "tick-claim",
      slot: "2026-11-01T10:00:00.000Z",
      attempt: "11111111-1111-4111-8111-111111111111",
      idleCount: 2,
    },
  });
  process.env.CRON_SECRET = "s3cret";
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("tick claim idle probe", () => {
  it("claims the slot before any probe and answers the idle list, writing no skip evidence before its reply", async () => {
    probeOf("maintenance-booking-remediation")?.mockImplementationOnce(
      async () => {
        expect(create).toHaveBeenCalledTimes(1);
        return false;
      },
    );
    const res = await call(due);
    expect(await res.json()).toEqual({
      claim: "owned",
      idle: ["maintenance-booking-remediation"],
    });
    expect(create.mock.calls[0][0].data.result).toMatchObject({
      attempt: "11111111-1111-4111-8111-111111111111",
      idle: [],
      idleCount: 0,
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("records the host, both releases and the receipt skew on the claim row", async () => {
    process.env.BUILD_SHA = "app-sha";
    vi.useFakeTimers({ now: new Date("2026-11-01T10:00:07Z") });
    try {
      await call([], "&host=netlify&release=deploy-42");
    } finally {
      vi.useRealTimers();
      delete process.env.BUILD_SHA;
    }
    expect(create.mock.calls[0][0].data.result).toMatchObject({
      reason: "tick-claim",
      slot: "2026-11-01T10:00:00.000Z",
      host: "netlify",
      tickerRelease: "deploy-42",
      appRelease: "app-sha",
      receiptSkewMs: 7_000,
    });
  });

  it.each([
    ["lists the targets on a release's first tick", "sha-1", true],
    ["does not repeat the list on its later ticks", "sha-2", false],
  ])("%s", async (_name, newestRelease, listed) => {
    process.env.BUILD_SHA = "sha-2";
    findFirst.mockResolvedValue({ result: { appRelease: newestRelease } });
    try {
      await call([]);
    } finally {
      delete process.env.BUILD_SHA;
    }
    expect(create.mock.calls[0][0].data.result.targets).toEqual(
      listed ? TARGETS : undefined,
    );
  });

  it("still claims the slot, listing the targets, when the newest tick cannot be read", async () => {
    findFirst.mockRejectedValue(new Error("pool timeout"));
    expect(await (await call([])).json()).toMatchObject({ claim: "owned" });
    expect(create.mock.calls[0][0].data.result.targets).toEqual(TARGETS);
  });

  it("fails open: a throwing probe, an unknown name and an always-run job are dispatched", async () => {
    const body = await (await call([...due, "not-a-target"])).json();
    expect(body.idle).not.toContain("sync-payment-earnings");
    expect(body.idle).not.toContain("reconcile-ledgers");
    expect(probeOf("release-earnings")).toHaveBeenCalled();
  });

  it("probes nothing once the budget is spent, so every target runs", async () => {
    const { idle } = await probeTick(due, prisma, new Date(), Date.now() - 1);
    expect(idle).toEqual([]);
    expect(probeOf("maintenance-booking-remediation")).not.toHaveBeenCalled();
  });

  it("answers a second dispatch of the slot as a duplicate without probing", async () => {
    create.mockRejectedValueOnce(
      Object.assign(new Error("dup"), { code: "P2002" }),
    );
    expect(await (await call(due)).json()).toEqual({ claim: "duplicate" });
    expect(probeOf("maintenance-booking-remediation")).not.toHaveBeenCalled();
  });
});

describe("tick finish report", () => {
  const counts = {
    claim: "owned",
    admitted: 9,
    skippedIdle: ["release-earnings"],
    deferred: 0,
    ok: 7,
    accepted: 1,
    held: 0,
    failed: 1,
    durationMs: 4_200,
  };
  const finish = (
    body: unknown,
    attempt = "11111111-1111-4111-8111-111111111111",
  ) =>
    PATCH(
      new NextRequest(
        `https://x.test/api/health/jobs/tick?tickId=00000000-0000-8000-8000-000000000000&attempt=${attempt}`,
        {
          method: "PATCH",
          headers: { authorization: "Bearer s3cret" },
          body: JSON.stringify(body),
        },
      ),
    );

  it("adds the dispatch counts and finish time to the claim row and samples the gauges", async () => {
    const res = await finish(counts);
    const body = await res.json();
    expect(body).toEqual({
      recorded: true,
      pendingAges: null,
      sampledAt: null,
    });
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: "00000000-0000-8000-8000-000000000000",
        jobName: "cron-tick",
        durationMs: 0,
      },
      data: {
        durationMs: 4_200,
        result: {
          reason: "tick-claim",
          slot: "2026-11-01T10:00:00.000Z",
          attempt: "11111111-1111-4111-8111-111111111111",
          idle: ["release-earnings"],
          idleCount: 1,
          dispatch: {
            claim: "owned",
            admitted: 9,
            idle: 1,
            deferred: 0,
            ok: 7,
            accepted: 1,
            held: 0,
            failed: 1,
            durationMs: 4_200,
            finishedAt: expect.any(String),
          },
        },
      },
    });
  });

  it("a claim whose reply was lost leaves no idle evidence: the uncertain dispatch skipped nothing", async () => {
    await call(due);
    await finish({ ...counts, claim: "uncertain", skippedIdle: [] });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][0].data.result).toMatchObject({
      idle: [],
      idleCount: 0,
      dispatch: { claim: "uncertain", idle: 0, failed: 1 },
    });
  });

  it("leaves another attempt's claim row alone", async () => {
    const other = await finish(
      { ...counts, claim: "uncertain" },
      "22222222-2222-4222-8222-222222222222",
    );
    expect(await other.json()).toMatchObject({ recorded: false });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("records nothing for a claim that never committed, and still samples", async () => {
    findUnique.mockResolvedValueOnce(null);
    expect(
      await (await finish({ ...counts, claim: "uncertain" })).json(),
    ).toMatchObject({
      recorded: false,
    });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("refuses a malformed report", async () => {
    expect((await finish({ ...counts, ok: -1 })).status).toBe(400);
  });

  it("refuses a bearer that only the removed VERCEL_CRON_SECRET would have accepted", async () => {
    delete process.env.CRON_SECRET;
    process.env.VERCEL_CRON_SECRET = "legacy-secret";
    const res = await POST(
      new NextRequest(
        `https://x.test/api/health/jobs/tick?tickId=00000000-0000-8000-8000-000000000000&slot=2026-11-01T10:00:00.000Z&due=${due.join(",")}`,
        {
          method: "POST",
          headers: { authorization: "Bearer legacy-secret" },
        },
      ),
    );
    delete process.env.VERCEL_CRON_SECRET;
    expect(res.status).toBe(401);
    expect(create).not.toHaveBeenCalled();
  });
});
