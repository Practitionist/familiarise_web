/** @vitest-environment node */

// User 360 reads one expert's collaborations in a single joined statement,
// newest change first, and names the plan and whoever ended each one.

import { beforeEach, expect, it, vi } from "vitest";
const mockFindMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    collaborator: {
      findMany: (...args: unknown[]) => mockFindMany(...args),
    },
  },
}));

import {
  EXPERT_COLLABORATIONS_TAKE,
  readExpertCollaborations,
} from "@/lib/backoffice/collaborations-read";

const ACCEPTED_AT = new Date("2026-11-01T10:00:00Z");
const ENDED_AT = new Date("2026-11-09T10:00:00Z");
const admin = { id: "u-asha", name: "Asha", email: "asha@example.com" };

beforeEach(() => vi.clearAllMocks());

it("reads only the expert's rows in a stable order, joined, and maps each for the table", async () => {
  mockFindMany.mockResolvedValue([
    {
      id: "c-1",
      role: "CO_HOST",
      revenueShareBps: 2500,
      status: "REMOVED",
      acceptedAt: ACCEPTED_AT,
      endedAt: ENDED_AT,
      webinarPlanId: "wp-1",
      classPlanId: null,
      webinarPlan: { title: "Systems", organization: { name: "Academy" } },
      classPlan: null,
      endedBy: admin,
    },
    {
      id: "c-2",
      role: "TEACHING_ASSISTANT",
      revenueShareBps: 1000,
      status: "PENDING",
      acceptedAt: null,
      endedAt: null,
      webinarPlanId: null,
      classPlanId: "cl-1",
      webinarPlan: null,
      classPlan: { title: "Algebra", organization: null },
      endedBy: null,
    },
  ]);

  const rows = await readExpertCollaborations("cp-ravi");

  expect(mockFindMany).toHaveBeenCalledTimes(1);
  expect(mockFindMany).toHaveBeenCalledWith(
    expect.objectContaining({
      relationLoadStrategy: "join",
      where: { expertProfileId: "cp-ravi" },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: EXPERT_COLLABORATIONS_TAKE,
    }),
  );
  expect(rows).toEqual([
    {
      id: "c-1",
      planType: "webinar",
      planTitle: "Systems",
      organizationName: "Academy",
      roleLabel: "Co-host",
      sharePercent: 25,
      status: "REMOVED",
      acceptedAt: ACCEPTED_AT,
      endedAt: ENDED_AT,
      endedBy: admin,
    },
    {
      id: "c-2",
      planType: "class",
      planTitle: "Algebra",
      organizationName: null,
      roleLabel: "Teaching assistant",
      sharePercent: 10,
      status: "PENDING",
      acceptedAt: null,
      endedAt: null,
      endedBy: null,
    },
  ]);
});

it("selects no field beyond what the table shows", async () => {
  mockFindMany.mockResolvedValue([]);
  await readExpertCollaborations("cp-ravi");
  const [{ select }] = mockFindMany.mock.calls[0] as [
    { select: Record<string, unknown> },
  ];
  expect(Object.keys(select).sort()).toEqual([
    "acceptedAt",
    "classPlan",
    "classPlanId",
    "endedAt",
    "endedBy",
    "id",
    "revenueShareBps",
    "role",
    "status",
    "webinarPlan",
    "webinarPlanId",
  ]);
});
