/**
 * The 1:1 request and trial doors decide the expert's pause and open-request
 * cap on the row their write transaction reads: a pause or a lowered cap
 * committed after the early read refuses the request and writes nothing, and
 * two concurrent requests cannot both take the last place under the cap.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import "./harness-request-doors.vt";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import {
  HOUR_MS,
  futureAt,
  gate,
  seedConsultee,
  seedHost,
  untilLockWaiter,
  type SeededHost,
} from "./harness";
import { publishEveryHour, seedBuyer } from "./harness-host";
import { sessionUser } from "./harness-edges.vt";

vi.mock("../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: vi.fn(async () => {
    const id = `order_${randomUUID()}`;
    return { id, client_secret: id };
  }),
  cancelPaymentIntent: vi.fn(async () => undefined),
}));

/** Runs once, right after a door takes the expert's request-cap lock: after its early read. */
const afterCapLock: { current: (() => Promise<void>) | null } = vi.hoisted(
  () => ({
    current: null,
  }),
);
/** When true, the request-cap lease is never taken: Redis lost it, or never had it. */
const mockLeaseLost = vi.hoisted(() => ({ current: false }));
const LOST_LEASE = vi.hoisted(() => ({ key: "request-cap:lost" }));
vi.mock("../../../utils/appointmentlock", async () => {
  const actual = await vi.importActual<
    typeof import("../../../utils/appointmentlock")
  >("../../../utils/appointmentlock");
  return {
    ...actual,
    lockRequestCap: async (
      ...args: Parameters<typeof actual.lockRequestCap>
    ) => {
      const lock = mockLeaseLost.current
        ? LOST_LEASE
        : await actual.lockRequestCap(...args);
      const hook = afterCapLock.current;
      afterCapLock.current = null;
      if (hook) await hook();
      return lock;
    },
    renewRequestCap: async (
      ...args: Parameters<typeof actual.renewRequestCap>
    ) => (args[0] === LOST_LEASE ? undefined : actual.renewRequestCap(...args)),
    unlockRequestCap: async (
      ...args: Parameters<typeof actual.unlockRequestCap>
    ) =>
      args[0] === LOST_LEASE ? undefined : actual.unlockRequestCap(...args),
  };
});

/** Runs after each door's open-request count, inside its write transaction. */
const afterCount: { current: (() => Promise<void>) | null } = vi.hoisted(
  () => ({
    current: null,
  }),
);
vi.mock("../../../lib/booking/request-caps", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/booking/request-caps")
  >("../../../lib/booking/request-caps");
  return {
    ...actual,
    capacityRefusal: async (
      ...args: Parameters<typeof actual.capacityRefusal>
    ) => {
      const refusal = await actual.capacityRefusal(...args);
      await afterCount.current?.();
      return refusal;
    },
  };
});

import { POST as requestTrial } from "../../../app/api/trials/route";
import { POST as requestForApproval } from "../../../app/api/scheduling/request-for-approval/route";

const settle = (host: SeededHost, data: Record<string, unknown>) =>
  prisma.expertProfile.update({
    where: { id: host.expertProfileId },
    data,
  });

async function requestableHost() {
  const host = await seedHost();
  await publishEveryHour(host);
  await settle(host, { isAcceptingRequests: true, bookingMode: "REQUEST" });
  const plan = await prisma.consultationPlan.create({
    data: {
      title: "Requestable consultation",
      pricePaise: BigInt(150_000),
      expertProfileId: host.expertProfileId,
      durationInHours: 1,
    },
  });
  const row = await prisma.availabilityWindowCustom.findFirstOrThrow({
    where: { expertProfileId: host.expertProfileId },
    select: { id: true },
  });
  return { host, planId: plan.id, rowId: row.id };
}

/** A new learner's request for one hour starting `startsAt`. */
async function postRequest(
  door: Awaited<ReturnType<typeof requestableHost>>,
  startsAt: Date,
) {
  const consultee = await seedConsultee();
  const request = new NextRequest(
    "https://x.test/api/scheduling/request-for-approval",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify({
        expertProfileId: door.host.expertProfileId,
        consultationPlanId: door.planId,
        availabilityWindowCustomId: door.rowId,
        startsAt: startsAt.toISOString(),
        endsAt: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
      }),
    },
  );
  sessionUser.current = { id: consultee.userId };
  const res = await requestForApproval(request);
  return {
    status: res.status,
    code: ((await res.json()) as { code?: string }).code,
  };
}

const requestsFor = (planId: string) =>
  prisma.consultation.count({ where: { consultationPlanId: planId } });

describe("a 1:1 request", () => {
  it("is refused when the expert pauses after the early read", async () => {
    const door = await requestableHost();
    afterCapLock.current = () =>
      settle(door.host, { isAcceptingRequests: false }).then(() => undefined);

    const res = await postRequest(door, futureAt(6, 10));

    expect(res).toEqual({ status: 409, code: "CONSULTANT_PAUSED" });
    expect(await requestsFor(door.planId)).toBe(0);
  }, 30_000);

  it("is refused when the cap is lowered to what is already open after the early read", async () => {
    const door = await requestableHost();
    await settle(door.host, { maxOpenRequests: 2 });
    expect((await postRequest(door, futureAt(6, 8))).status).toBe(201);
    afterCapLock.current = () =>
      settle(door.host, { maxOpenRequests: 1 }).then(() => undefined);

    const res = await postRequest(door, futureAt(6, 10));

    expect(res).toEqual({ status: 409, code: "CONSULTANT_AT_CAPACITY" });
    expect(await requestsFor(door.planId)).toBe(1);
  }, 30_000);

  it("two concurrent requests cannot both take the last place under the cap", async () => {
    const door = await requestableHost();
    await settle(door.host, { maxOpenRequests: 1 });

    const results = await Promise.all([
      postRequest(door, futureAt(6, 8)),
      postRequest(door, futureAt(6, 12)),
    ]);

    expect(results.filter((res) => res.status === 201)).toHaveLength(1);
    const refused = results.find((res) => res.status !== 201);
    expect(refused?.status).toBe(409);
    expect(["CONSULTANT_AT_CAPACITY", "REQUEST_CAP_BUSY"]).toContain(
      refused?.code,
    );
    expect(await requestsFor(door.planId)).toBe(1);
  }, 30_000);
});

describe("the cap without the Redis lease", () => {
  afterEach(() => {
    mockLeaseLost.current = false;
    afterCount.current = null;
  });

  it("two requests racing for the last place: exactly one is accepted", async () => {
    const door = await requestableHost();
    await settle(door.host, { maxOpenRequests: 1 });
    mockLeaseLost.current = true;
    // The first request parks right after its count; the second either counts
    // too (nothing serializes them) or waits on a lock behind the first.
    const firstCounted = gate();
    let secondCounted!: () => void;
    const second = new Promise<"counted">((resolve) => {
      secondCounted = () => resolve("counted");
    });
    let counts = 0;
    afterCount.current = async () => {
      counts += 1;
      if (counts === 1) await firstCounted.park();
      else secondCounted();
    };

    const first = postRequest(door, futureAt(6, 8));
    await firstCounted.arrived;
    const other = postRequest(door, futureAt(6, 12));
    await Promise.race([second, untilLockWaiter(3_000).catch(() => undefined)]);
    firstCounted.open();
    const results = await Promise.all([first, other]);

    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(results.map((res) => res.code)).toContain("CONSULTANT_AT_CAPACITY");
    expect(await requestsFor(door.planId)).toBe(1);
  }, 30_000);
});

describe("a trial", () => {
  async function trialHost(trialPricePaise: number) {
    const host = await seedHost();
    await publishEveryHour(host);
    const plan = await prisma.mentorshipPlan.create({
      data: {
        title: "Trial plan",
        pricePaise: BigInt(400_000),
        expertProfileId: host.expertProfileId,
        sessionsPerWeek: 1,
        durationInMonths: 1,
        sessionDurationInHours: 1,
        totalSessions: 4,
        trialEnabled: true,
        trialDurationMinutes: 30,
        trialPricePaise: BigInt(trialPricePaise),
      },
    });
    return { host, planId: plan.id };
  }

  it.each([
    ["free", 0],
    ["paid", 50_000],
  ])(
    "a %s trial is refused when the expert pauses after the early read",
    async (_kind, price) => {
      const { host, planId } = await trialHost(price);
      const buyer = await seedBuyer();
      sessionUser.current = {
        id: buyer.userId,
        role: "LEARNER",
        learnerProfileId: buyer.learnerProfileId,
        expertProfileId: null,
        name: "Buyer",
      };
      afterCapLock.current = () =>
        settle(host, { isAcceptingRequests: false }).then(() => undefined);
      const startsAt = futureAt(3, 10);

      const res = await requestTrial(
        new NextRequest("http://localhost/api/trials", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            learnerProfileId: buyer.learnerProfileId,
            expertProfileId: host.expertProfileId,
            mentorshipPlanId: planId,
            slot: {
              startsAt: startsAt.toISOString(),
              endsAt: new Date(startsAt.getTime() + 30 * 60_000).toISOString(),
            },
          }),
        }),
      );

      expect(res.status).toBe(409);
      expect(((await res.json()) as { code?: string }).code).toBe(
        "NOT_ACCEPTING_BOOKINGS",
      );
      expect(
        await prisma.trial.count({ where: { mentorshipPlanId: planId } }),
      ).toBe(0);
      expect(
        await prisma.payment.count({ where: { userId: buyer.userId } }),
      ).toBe(0);
    },
    30_000,
  );
});
