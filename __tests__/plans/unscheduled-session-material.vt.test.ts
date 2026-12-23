/** @vitest-environment node */
/**
 * A session file whose ordinal is past its plan's session count is hidden from
 * learners in the booking list and refused on direct open; hosts still see and
 * open it, and it returns to learners once the plan has that session again.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authorizePlanMaterial } from "../../lib/documents/file-access";
import { readBookingMaterials } from "../../lib/plans/booking-materials";
import { sessionNoLongerScheduled } from "../../lib/plans/material-scope";
import prisma from "../../lib/prisma";

vi.mock("server-only", () => ({}));
vi.mock("../../lib/documents/storage-verify", () => ({
  createSignedStorageUrl: vi.fn(),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findFirst: vi.fn() },
    orgMembership: { findFirst: vi.fn(async () => null) },
    planMaterial: {
      findFirst: vi.fn(),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(),
      count: vi.fn(),
    },
  },
}));

let mockTotalSessions: number;
/** Who the mocked host arm admits: the owner and an accepted co-host. */
const HOSTS = new Set(["host", "cohost"]);

const material = () => ({
  id: "m-s3",
  storagePath: "plans/class-plans/plan-1/s3.pdf",
  originalName: "Session three.pdf",
  mimeType: "application/pdf",
  fileSize: 10,
  description: null,
  isStorageMissing: false,
  sessionOrdinal: 3,
  classId: null,
  webinarId: null,
  organizationId: null,
  consultationPlan: null,
  mentorshipPlan: null,
  webinarPlan: null,
  classPlan: {
    organizationId: null,
    expertProfile: { userId: "host" },
    totalSessions: mockTotalSessions,
  },
});

/** The user id a host-arm or reader-arm filter was built for. */
const userOf = (where: unknown): string | null =>
  JSON.stringify(where).match(/"userId":"([^"]+)"/)?.[1] ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  mockTotalSessions = 2;
  // Both readers may read the plan's file; only hosts match the host arm.
  vi.mocked(prisma.planMaterial.findFirst, { deep: true }).mockImplementation(
    (async () => material()) as never,
  );
  vi.mocked(prisma.planMaterial.findMany, { deep: true }).mockImplementation(
    (async () => [material()]) as never,
  );
  vi.mocked(prisma.planMaterial.count, { deep: true }).mockImplementation(
    (async (args: { where: unknown }) =>
      HOSTS.has(userOf(args.where) ?? "") ? 1 : 0) as never,
  );
  vi.mocked(prisma.appointment.findFirst, { deep: true }).mockImplementation(
    (async () => ({
      consultation: null,
      mentorship: null,
      trial: null,
      webinar: null,
      class: {
        id: "batch-a",
        classPlanId: "plan-1",
        classPlan: { totalSessions: mockTotalSessions, classContents: [] },
      },
      occurrences: [],
    })) as never,
  );
});

const listed = async (userId: string) =>
  (await readBookingMaterials("appt-a", userId))?.sessions.flatMap((s) =>
    s.materials.map((m) => m.id),
  ) ?? [];

it("answers whether an ordinal is past the plan's session count", () => {
  expect(sessionNoLongerScheduled(3, 2)).toBe(true);
  expect(sessionNoLongerScheduled(2, 2)).toBe(false);
  expect(sessionNoLongerScheduled(null, 0)).toBe(false);
});

describe("after the plan's session count drops below the file's session", () => {
  it("a learner's direct open reads not found, and the booking list agrees", async () => {
    const open = await authorizePlanMaterial("learner", "m-s3");
    expect(open).toMatchObject({ ok: false, code: "NOT_FOUND" });
    expect(await listed("learner")).toEqual([]);
  });

  it.each(["host", "cohost"])(
    "the %s still opens it and still sees it listed",
    async (userId) => {
      const open = await authorizePlanMaterial(userId, "m-s3");
      expect(open).toMatchObject({ ok: true });
      expect(await listed(userId)).toEqual(["m-s3"]);
    },
  );
});

it("after the count grows back, the learner opens it and sees it listed again", async () => {
  mockTotalSessions = 3;
  const open = await authorizePlanMaterial("learner", "m-s3");
  expect(open).toMatchObject({ ok: true });
  expect(await listed("learner")).toEqual(["m-s3"]);
});
