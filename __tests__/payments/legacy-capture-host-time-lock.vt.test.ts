/**
 * The capture fallback that creates a 1:1 for a payment with no appointment
 * takes the same database try-locks as checkout's commit before it writes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import type { Tx } from "@/lib/prisma";
import {
  createAppointmentFromWebhook,
  LegacyHostTimeHeldError,
} from "@/lib/payments/webhooks/legacy-appointment-creation";
import { learnerTimeKeys, slotBatchKeys } from "@/utils/appointmentlock";

const WINDOW = {
  startsAt: "2026-12-24T10:00:00.000Z",
  endsAt: "2026-12-24T11:00:00.000Z",
};
const PLAN = {
  expertProfileId: "expert-1",
  expertProfile: { userId: "host-1" },
};
const calls: string[] = [];
const lockedKeys: string[][] = [];
let refusedAt: number | null;

const step = <T>(name: string, answer: T) =>
  vi.fn(async () => {
    calls.push(name);
    return answer;
  });

const tx = {
  $queryRaw: vi.fn(async (_sql: TemplateStringsArray, keys: string[]) => {
    calls.push("lock");
    lockedKeys.push(keys);
    return refusedAt === null ? [] : [{ i: refusedAt }];
  }),
  consultationPlan: {
    findUnique: step("read plan", PLAN),
  },
  consultation: {
    create: step("write consultation", {
      id: "c-1",
      status: "PENDING",
    }),
  },
  appointment: {
    create: step("write appointment", { id: "appt-1", occurrences: [] }),
  },
  bookingStatusHistory: {
    create: step("write history", {}),
    createMany: step("write history", { count: 1 }),
  },
  payment: { updateMany: step("link payment", { count: 1 }) },
};

const create = () =>
  createAppointmentFromWebhook(
    tx as unknown as Tx,
    { appointmentType: "CONSULTATION", planId: "plan-1", ...WINDOW },
    {
      id: "pay-1",
      originalAmountPaise: 100_000,
      organizationId: null,
      user: { id: "learner-1", learnerProfile: { id: "lp-1" } },
    } as never,
  );

beforeEach(() => {
  calls.length = 0;
  lockedKeys.length = 0;
  refusedAt = null;
});

describe("a legacy 1:1 capture and the expert's time", () => {
  it("locks the expert's and the learner's half-hours before its first write", async () => {
    await create();

    expect(calls.slice(0, 3)).toEqual([
      "read plan",
      "lock",
      "write consultation",
    ]);
    expect([...lockedKeys[0]].sort()).toEqual(
      [
        ...slotBatchKeys([{ expertProfileId: "expert-1", ...WINDOW }]),
        ...learnerTimeKeys([{ userId: "learner-1", ...WINDOW }]),
      ].sort(),
    );
  });

  it("writes nothing when another booking is being written at that time", async () => {
    refusedAt = 1;

    await expect(create()).rejects.toBeInstanceOf(LegacyHostTimeHeldError);

    expect(calls).toEqual(["read plan", "lock"]);
  });
});
