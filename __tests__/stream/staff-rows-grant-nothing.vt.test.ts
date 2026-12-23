/**
 * @vitest-environment node
 */

/**
 * The only row this user holds on the event: their own row from when they were
 * a collaborator, still CONFIRMED and unpaid. Their collaboration has ended.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
const staffRow = vi.hoisted(() => ({ userId: "u-ex", role: "COLLABORATOR" }));

type RowFilter = {
  role?: string | { not?: string; in?: string[] };
  AND?: RowFilter[];
};

/** Answers a participant filter as Postgres would for that one row. */
function selectsStaffRow(where: RowFilter | undefined): boolean {
  if (!where) return true;
  const { role } = where;
  if (typeof role === "string" && role !== staffRow.role) return false;
  if (typeof role === "object") {
    if (role.not === staffRow.role) return false;
    if (role.in && !role.in.includes(staffRow.role)) return false;
  }
  return (where.AND ?? []).every(selectsStaffRow);
}

const mockDb = vi.hoisted(() => ({
  appointmentParticipant: {
    findMany: vi.fn(async (args: { where: RowFilter }) =>
      selectsStaffRow(args.where) ? [staffRow] : [],
    ),
  },
  webinar: { findMany: vi.fn() },
  meeting: { findMany: vi.fn(async () => []) },
  user: { findMany: vi.fn(async () => []) },
  organization: { findMany: vi.fn(async () => []) },
  orgMembership: { findMany: vi.fn(async () => []) },
  appointment: {
    findMany: vi.fn(
      async (args: { where: { participants: { some: RowFilter } } }) =>
        selectsStaffRow(args.where.participants.some)
          ? [{ participants: [staffRow] }]
          : [],
    ),
  },
  expertProfile: {
    findUnique: vi.fn(async function () {
      return {
        userId: "u-host",
        learnersHelpedCount: 0,
        webinarPlans: [],
        classPlans: [],
      };
    }),
    update: vi.fn(),
  },
  consultation: { findMany: vi.fn(async () => []) },
  mentorship: { findMany: vi.fn(async () => []) },
  trial: { findMany: vi.fn(async () => []) },
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return mockDb;
  },
}));
vi.mock("../../lib/stream-client", () => ({
  getStreamChatClient: vi.fn(),
  getStreamVideoClient: vi.fn(),
  isExpectedStreamError: () => false,
  withStreamCircuitBreaker: <T>(fn: () => Promise<T>) => fn(),
  StreamUnavailableError: class StreamUnavailableError extends Error {},
}));
vi.mock("../../actions/stream/chat/user.action", () => ({
  upsertUserToStream: vi.fn(),
  upsertUsersToStream: vi.fn(),
}));

import { desiredChatChannelStates } from "../../lib/stream/chat-channel/desired-state";
import { getEventAttendeeIds } from "../../lib/stream/recording-utils";
import { recomputeMenteesHelped } from "../../lib/profiles/mentees-helped";

beforeEach(() => vi.clearAllMocks());

describe("a collaborator's own participant row, once the collaboration has ended", () => {
  it("does not make them a member of the event's chat", async () => {
    mockDb.webinar.findMany.mockImplementation(
      async (args: {
        select: {
          appointment: { select: { participants: { where: RowFilter } } };
        };
      }) => [
        {
          id: "w-1",
          status: "SCHEDULED",
          deletedAt: null,
          webinarPlan: {
            title: "Plan",
            organizationId: null,
            expertProfile: { userId: "u-host", deletedAt: null },
            collaborators: [],
          },
          appointment: {
            id: "a-1",
            deletedAt: null,
            organizationId: null,
            occurrences: [{ endsAt: new Date(Date.now() + 3_600_000) }],
            _count: { occurrences: 1 },
            participants: selectsStaffRow(
              args.select.appointment.select.participants.where,
            )
              ? [staffRow]
              : [],
          },
        },
      ],
    );
    const row = {
      id: "row-1",
      kind: "EVENT" as const,
      streamChannelId: "webinar-w-1",
      webinarId: "w-1",
      classId: null,
      webinarPlanId: null,
      classPlanId: null,
      userLowId: null,
      userHighId: null,
      organizationId: null,
      revision: 0,
      dirtyAt: null,
      attempts: 0,
      lastSessionEndsAt: null,
      frozenAt: null,
      frozenReason: null,
      purgedAt: null,
      purgeStartedAt: null,
      purgeTaskId: null,
      streamCreatedAt: null,
      createdAt: new Date(),
    };

    const states = await desiredChatChannelStates([row], new Date());

    expect(states.get("row-1")?.required.has("u-ex")).toBe(false);
  });

  it("is not a recipient of the event's recording notices", async () => {
    await expect(
      getEventAttendeeIds({ id: "a-1", webinar: { id: "w-1" } }),
    ).resolves.toEqual([]);
  });

  it("is not counted among the people the host has served", async () => {
    const total = await recomputeMenteesHelped(
      mockDb as unknown as Parameters<typeof recomputeMenteesHelped>[0],
      "cp-host",
    );

    expect(total).toBe(0);
  });
});
