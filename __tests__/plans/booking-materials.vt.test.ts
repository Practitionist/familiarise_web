/** @vitest-environment node */
/**
 * readBookingMaterials asks only for this batch's files, groups session files
 * under their session, and keeps a session past the plan's count for hosts.
 */
import { beforeEach, expect, it, vi } from "vitest";
import prisma from "../../lib/prisma";
import { readBookingMaterials } from "../../lib/plans/booking-materials";
import { learnerMaterialWhere } from "../../lib/plans/material-access";

vi.mock("server-only", () => ({}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findFirst: vi.fn() },
    planMaterial: { findMany: vi.fn(), count: vi.fn() },
  },
}));

const row = (
  id: string,
  scope: { sessionOrdinal?: number; classId?: string } = {},
) => ({
  id,
  originalName: `${id}.pdf`,
  mimeType: "application/pdf",
  fileSize: 1024,
  description: null,
  isStorageMissing: id.includes("gone"),
  sessionOrdinal: scope.sessionOrdinal ?? null,
  classId: scope.classId ?? null,
  webinarId: null,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(prisma.appointment.findFirst, { deep: true }).mockResolvedValue({
    consultation: null,
    mentorship: null,
    trial: null,
    webinar: null,
    class: {
      id: "batch-a",
      classPlanId: "plan-1",
      classPlan: {
        totalSessions: 3,
        classContents: [{ order: 2, title: "Pricing basics" }],
      },
    },
    occurrences: [
      {
        id: "occ-1",
        ordinal: 1,
        completionStatus: "SCHEDULED",
        hostCancelledAt: null,
      },
      {
        id: "occ-2",
        ordinal: 2,
        completionStatus: "SCHEDULED",
        hostCancelledAt: null,
      },
    ],
  } as never);
  vi.mocked(prisma.planMaterial.findMany, { deep: true }).mockResolvedValue([
    row("whole"),
    row("a2", { sessionOrdinal: 2, classId: "batch-a" }),
    row("all2-gone", { sessionOrdinal: 2 }),
    row("late", { sessionOrdinal: 5 }),
  ] as never);
});

it("reads the plan's files limited to every batch or this batch", async () => {
  vi.mocked(prisma.planMaterial.count, { deep: true }).mockResolvedValue(0);
  await readBookingMaterials("appt-a", "learner");
  const where = vi.mocked(prisma.planMaterial.findMany, { deep: true }).mock
    .calls[0]![0]!.where as { AND: unknown[] };
  expect(where.AND[0]).toEqual({
    classPlanId: "plan-1",
    OR: [{ classId: null }, { classId: "batch-a" }],
  });
});

it("groups a learner's session files under their session and drops a session past the count", async () => {
  vi.mocked(prisma.planMaterial.count, { deep: true }).mockResolvedValue(0);
  const view = await readBookingMaterials("appt-a", "learner");
  expect(view).toEqual({
    materials: [expect.objectContaining({ id: "whole" })],
    sessions: [
      {
        ordinal: 2,
        label: "Session 2 · Pricing basics",
        occurrenceId: "occ-2",
        scheduled: true,
        materials: [
          expect.objectContaining({
            id: "all2-gone",
            batchOnly: false,
            isStorageMissing: true,
          }),
          expect.objectContaining({ id: "a2", batchOnly: true }),
        ],
      },
    ],
  });
});

it("returns a session past the count to a host, flagged", async () => {
  vi.mocked(prisma.planMaterial.count, { deep: true }).mockResolvedValue(4);
  const view = await readBookingMaterials("appt-a", "host");
  expect(view?.sessions.at(-1)).toEqual({
    ordinal: 5,
    label: "Session 5",
    occurrenceId: null,
    scheduled: false,
    materials: [expect.objectContaining({ id: "late" })],
  });
});

it("lets a batch-scoped file through only on a live seat on that batch, with the plan-wide seat predicate", () => {
  const arms = (learnerMaterialWhere("u") as { OR: Record<string, unknown>[] })
    .OR;
  const planWide = arms.find((a) => "classPlan" in a) as {
    classId: null;
    classPlan: { classes: { some: unknown } };
  };
  const batch = arms.find((a) => "class" in a) as { class: { is: unknown } };
  expect(planWide.classId).toBeNull();
  expect(batch.class.is).toBe(planWide.classPlan.classes.some);
});

it("binds a session to its live make-up, not the cancelled original that shares its ordinal", async () => {
  vi.mocked(prisma.planMaterial.count, { deep: true }).mockResolvedValue(0);
  vi.mocked(prisma.appointment.findFirst, { deep: true }).mockResolvedValueOnce(
    {
      consultation: null,
      mentorship: null,
      trial: null,
      webinar: null,
      class: {
        id: "batch-a",
        classPlanId: "plan-1",
        classPlan: { totalSessions: 3, classContents: [] },
      },
      occurrences: [
        {
          id: "occ-1",
          ordinal: 1,
          completionStatus: "COMPLETED",
          hostCancelledAt: null,
        },
        {
          id: "occ-2-cancelled",
          ordinal: 2,
          completionStatus: "CANCELLED",
          hostCancelledAt: new Date("2026-10-10T04:00:00Z"),
        },
        {
          id: "occ-2-makeup",
          ordinal: 2,
          completionStatus: "SCHEDULED",
          hostCancelledAt: null,
        },
      ],
    } as never,
  );
  const view = await readBookingMaterials("appt-a", "learner");
  expect(view?.sessions.map((s) => [s.ordinal, s.occurrenceId])).toEqual([
    [2, "occ-2-makeup"],
  ]);
});
