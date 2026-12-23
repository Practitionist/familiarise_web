/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

import { resolveBookingRefundContext } from "../../lib/booking/cancellation-scope";
import { stampTranchesOnCancel } from "../../lib/booking/subscription-cycle";
import {
  softCancelTrialAppointmentInTx,
  stampTrialEarningsOnCancel,
} from "../../lib/trials/cancellation";

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: {
      findFirst: vi.fn(),
    },
    appointmentOccurrence: {
      findMany: vi.fn(),
    },
    rescheduleRequest: { findMany: vi.fn().mockResolvedValue([]) },
    refund: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemErrorSafe: vi.fn(),
}));

import prisma from "../../lib/prisma";

// The ticker is run in a VM, whose `require` cannot load TypeScript under Vitest.
const tickerImports: Record<string, unknown> = {
  "node:crypto": await import("node:crypto"),
  zod: await import("zod"),
  "../../lib/cron/schedule": await import("../../lib/cron/schedule"),
  "../../lib/cron/failure-streak":
    await import("../../lib/cron/failure-streak"),
  "../../lib/cron/job-outcome": await import("../../lib/cron/job-outcome"),
  "../../lib/cron/deploy-context":
    await import("../../lib/cron/deploy-context"),
  "../../lib/cron/fleet-switch": await import("../../lib/cron/fleet-switch"),
  "../../lib/observability/betterstack-telemetry":
    await import("../../lib/observability/betterstack-telemetry"),
};

function loadCronTicker(): {
  buildFailedTargetEvent: (failed: {
    name: string;
    status: number;
    errorBody?: string;
  }) => {
    message: string;
    contexts: { tick: Record<string, unknown> };
  };
} {
  const file = path.join(
    __dirname,
    "..",
    "..",
    "netlify",
    "functions",
    "cron-tick.mts",
  );
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} as ReturnType<typeof loadCronTicker> };
  vm.runInNewContext(outputText, {
    module: mod,
    exports: mod.exports,
    require: (id: string) => {
      const loaded = tickerImports[id];
      if (!loaded)
        throw new Error(`cron-tick imports an unlisted module ${id}`);
      return loaded;
    },
  });
  return mod.exports;
}

describe("Area 4 — Lifecycle & Money Spine Fixes (F-4.1 through F-4.17)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("F-4.12 (User Decision A1) — Reschedule notice floor prevents cancellation tier laundering", () => {
    it("clamps hoursUntilNextSession to the consultee's own short-notice move of this session", async () => {
      const nowMs = Date.now();
      const rescheduleMoment = new Date(nowMs - 22 * 60 * 60 * 1000);
      // The released slot started 6 hours after the consultee moved it.
      const tombstonedStart = new Date(
        rescheduleMoment.getTime() + 6 * 60 * 60 * 1000,
      );
      // The new slot starts 5 days (120 hours) in the future.
      const futureStart = new Date(nowMs + 120 * 60 * 60 * 1000);
      const futureEnd = new Date(futureStart.getTime() + 60 * 60 * 1000);

      (prisma.appointment.findFirst as Mock).mockResolvedValueOnce({
        id: "apt-1",
        cancellationPolicy: null,
        payments: [
          {
            id: "pay-1",
            amountPaise: 10000,
            paymentIntent: "pay_123",
            refunds: [],
            disputes: [],
          },
        ],
        occurrences: [
          {
            startsAt: futureStart,
            endsAt: futureEnd,
            ordinal: 1,
            completionStatus: "SCHEDULED",
            isTentative: false,
          },
        ],
        mentorship: null,
        consultation: { requestedBy: { userId: "consultee-1" } },
        trial: null,
      });
      // The release record the reschedule wrote; the released row itself is
      // gone once the new time was allocated.
      (prisma.rescheduleRequest.findMany as Mock).mockResolvedValueOnce([
        {
          status: "ACCEPTED",
          createdAt: rescheduleMoment,
          releasedSessions: [
            { ordinal: 1, startsAt: tombstonedStart.toISOString() },
          ],
          releasedOccurrenceIds: ["occ-old"],
        },
      ]);
      (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValueOnce([]);

      const ctx = await resolveBookingRefundContext(
        { consultationId: "cons-1" },
        undefined,
        prisma as never,
      );

      // Without the floor it would be ~120 hours; the consultee's own move gave 6.
      expect(ctx.hoursUntilNextSession).toBe(6);
    });

    it("never substitutes the floor for a missing live session", async () => {
      const nowMs = Date.now();
      (prisma.appointment.findFirst as Mock).mockResolvedValueOnce({
        id: "apt-1",
        cancellationPolicy: null,
        payments: [
          {
            id: "pay-1",
            amountPaise: 10000,
            paymentIntent: "pay_123",
            refunds: [],
            disputes: [],
          },
        ],
        occurrences: [
          {
            startsAt: new Date(nowMs - 3 * 60 * 60 * 1000),
            endsAt: new Date(nowMs - 2 * 60 * 60 * 1000),
            ordinal: 1,
            completionStatus: "UNVERIFIED",
            isTentative: false,
          },
        ],
        mentorship: null,
        consultation: { requestedBy: { userId: "consultee-1" } },
        trial: null,
      });

      const ctx = await resolveBookingRefundContext(
        { consultationId: "cons-1" },
        undefined,
        prisma as never,
      );

      expect(ctx.hoursUntilNextSession).toBeNull();
      expect(ctx.windowState).toBe("DELIVERED");
    });
  });

  describe("F-4.8 — Trial soft-cancel releases occurrences and stampTrialEarningsOnCancel stamps holdUntilAt", () => {
    it("releases trial occurrences in softCancelTrialAppointmentInTx and stamps holdUntilAt on both expertEarnings and organizationEarnings in stampTrialEarningsOnCancel", async () => {
      const tx = {
        appointmentOccurrence: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: "occ-1",
              completionStatus: "SCHEDULED",
              startsAt: new Date("2026-06-12T10:00:00.000Z"),
              endsAt: new Date("2026-06-12T10:30:00.000Z"),
            },
          ]),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
          updateManyAndReturn: vi
            .fn()
            .mockResolvedValue([{ id: "occ-1", appointmentId: "apt-trial-1" }]),
        },
        bookingStatusHistory: {
          create: vi.fn().mockResolvedValue({ id: "hist-1" }),
          createMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        appointment: {
          update: vi.fn().mockResolvedValue({ id: "apt-trial-1" }),
          updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        },
        appointmentParticipant: {
          findMany: vi.fn().mockResolvedValue([]),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
          updateManyAndReturn: vi.fn().mockResolvedValue([]),
        },
        expertEarnings: {
          updateMany: vi
            .fn()
            .mockResolvedValueOnce({ count: 1 })
            .mockResolvedValueOnce({ count: 0 }),
          // One payee waiting, then none once stamped.
          findMany: vi
            .fn()
            .mockResolvedValueOnce([{ expertProfileId: "cp" }])
            .mockResolvedValueOnce([]),
          findFirst: vi.fn().mockResolvedValue({ createdAt: new Date(0) }),
          aggregate: vi.fn().mockResolvedValue({
            _sum: { expertSharePaise: 9e9, refundedSharePaise: 0 },
          }),
        },
        organizationEarnings: {
          updateMany: vi
            .fn()
            .mockResolvedValueOnce({ count: 1 })
            .mockResolvedValueOnce({ count: 0 }),
        },
      };

      const released = await softCancelTrialAppointmentInTx(
        tx as never,
        "apt-trial-1",
      );
      expect(released).toBe(1);

      const stamped = await stampTrialEarningsOnCancel(tx as never, {
        appointmentId: "apt-trial-1",
      });
      expect(stamped).toBe(1);
      expect(tx.expertEarnings.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            holdUntilAt: null,
            payment: { appointmentId: "apt-trial-1" },
          }),
          data: { holdUntilAt: expect.any(Date) },
        }),
      );
      expect(tx.organizationEarnings.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            holdUntilAt: null,
            payment: { appointmentId: "apt-trial-1" },
          }),
          data: { holdUntilAt: expect.any(Date) },
        }),
      );

      // Idempotent second call when holdUntilAt is already non-null
      const secondStamped = await stampTrialEarningsOnCancel(tx as never, {
        appointmentId: "apt-trial-1",
      });
      expect(secondStamped).toBe(0);
    });
  });

  describe("F-4.9 & F-4.13 (User Decision A4) — Subscription cancellation stamps both consultant & organization earnings", () => {
    it("stamps holdUntilAt on remaining unstamped consultant tranches and organization earnings and is idempotent on repeat calls", async () => {
      const now = new Date("2026-06-10T10:00:00.000Z");
      const tx = {
        expertEarnings: {
          updateMany: vi
            .fn()
            .mockResolvedValueOnce({ count: 2 })
            .mockResolvedValueOnce({ count: 0 }),
          findMany: vi
            .fn()
            .mockResolvedValueOnce([{ expertProfileId: "cp" }])
            .mockResolvedValueOnce([]),
          findFirst: vi.fn().mockResolvedValue({ createdAt: new Date(0) }),
          aggregate: vi.fn().mockResolvedValue({
            _sum: { expertSharePaise: 9e9, refundedSharePaise: 0 },
          }),
        },
        organizationEarnings: {
          updateMany: vi
            .fn()
            .mockResolvedValueOnce({ count: 1 })
            .mockResolvedValueOnce({ count: 0 }),
        },
      };

      const count = await stampTranchesOnCancel(tx as never, {
        paymentId: "pay-sub-1",
        now,
      });

      expect(count).toBe(2);
      expect(tx.expertEarnings.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            paymentId: "pay-sub-1",
            cycleOrdinal: { not: null },
            holdUntilAt: null,
          }),
          data: { holdUntilAt: expect.any(Date) },
        }),
      );
      expect(tx.organizationEarnings.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            paymentId: "pay-sub-1",
            holdUntilAt: null,
          }),
          data: { holdUntilAt: expect.any(Date) },
        }),
      );

      // Second call is a no-op once holdUntilAt is already stamped
      const secondCount = await stampTranchesOnCancel(tx as never, {
        paymentId: "pay-sub-1",
        now,
      });
      expect(secondCount).toBe(0);
    });
  });

  describe("F-4.17 — Cron ticker captures non-2xx error body in Sentry failed target event", () => {
    it("attaches errorBody to contexts.tick when present", () => {
      const { buildFailedTargetEvent } = loadCronTicker();
      const event = buildFailedTargetEvent({
        name: "reconcile-pending-refunds",
        status: 500,
        errorBody: '{"error":"Serializable conflict exhausted"}',
      });

      expect(event.contexts.tick).toEqual({
        target: "reconcile-pending-refunds",
        status: 500,
        outcome: "http",
        errorBody: '{"error":"Serializable conflict exhausted"}',
      });
    });
  });
});
