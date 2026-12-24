/**
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/observability/report", () => ({
  reportSentryError: vi.fn(),
}));

const mockUpdateCallMembers = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
const mockUpdateUserPermissions = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
const mockKickUser = vi.hoisted(() =>
  vi.fn(async function () {
    return {};
  }),
);
const mockRemoveChannelMembers = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("../../lib/stream-client", () => ({
  getStreamChatClient: vi.fn(function () {
    return {
      channel: () => ({ removeMembers: mockRemoveChannelMembers }),
      queryChannels: vi.fn(async () => []),
    };
  }),
  getStreamVideoClient: vi.fn(function () {
    return {
      video: {
        call: () => ({
          updateCallMembers: mockUpdateCallMembers,
          updateUserPermissions: mockUpdateUserPermissions,
          kickUser: mockKickUser,
        }),
      },
    };
  }),
  isExpectedStreamError: () => false,
}));

vi.mock("../../lib/stream/event-channel-service", () => ({
  getChannelId: (type: string, id: string) => `${type}-${id}`,
  getChannelType: () => "team",
  removeUsersFromEventChannel: vi.fn(async function () {
    return { failedUserIds: [] };
  }),
}));

vi.mock("../../lib/prisma", () => {
  const db: Record<string, unknown> = {
    $transaction: vi.fn(async (run: (tx: unknown) => unknown) => run(db)),
    webinarPlan: { findUnique: vi.fn(), findMany: vi.fn() },
    classPlan: { findUnique: vi.fn(), findMany: vi.fn() },
    consultationPlan: { findMany: vi.fn() },
    mentorshipPlan: { findMany: vi.fn() },
    expertProfile: { findFirst: vi.fn(), findUnique: vi.fn() },
    collaborator: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(),
      updateMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    webinar: { findMany: vi.fn() },
    class: { findMany: vi.fn() },
    consultation: { groupBy: vi.fn() },
    mentorship: { groupBy: vi.fn() },
    appointmentParticipant: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    appointmentOccurrence: { findMany: vi.fn() },
    expertEarnings: { groupBy: vi.fn(), findMany: vi.fn() },
    organizationEarnings: { groupBy: vi.fn(), findMany: vi.fn() },
    appointmentWaitlist: { groupBy: vi.fn(async () => []) },
    appointment: { findMany: vi.fn(async () => []) },
  };
  return { __esModule: true, default: db };
});

import prisma from "@/lib/prisma";
import { driveCollaboratorRevocation } from "@/lib/stream/collaborator-access";
import { readOfferingStats } from "@/lib/data/offering-stats";

describe("learner seat counts and live-room revocation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("learner seat count exclusion (role: LEARNER vs COLLABORATOR)", () => {
    it("filters appointment participant counts strictly to role LEARNER", async () => {
      (prisma.consultationPlan.findMany as Mock).mockResolvedValue([]);
      (prisma.mentorshipPlan.findMany as Mock).mockResolvedValue([]);
      (prisma.webinarPlan.findMany as Mock)
        .mockResolvedValueOnce([
          {
            id: "wp-1",
            title: "Architecture Deep Dive",
            expertProfileId: "cp-host",
            organizationId: null,
            archivedAt: null,
            collaborators: [],
          },
        ])
        .mockResolvedValueOnce([]);
      (prisma.classPlan.findMany as Mock).mockResolvedValue([]);
      (prisma.webinar.findMany as Mock).mockResolvedValueOnce([
        {
          id: "w-1",
          webinarPlanId: "wp-1",
          appointment: { _count: { participants: 3 } },
        },
      ]);
      (prisma.expertEarnings.groupBy as Mock).mockResolvedValueOnce([]);
      (prisma.organizationEarnings.groupBy as Mock).mockResolvedValueOnce([]);

      (prisma.appointmentWaitlist.groupBy as Mock).mockResolvedValueOnce([
        {
          planKind: "WEBINAR",
          planId: "wp-1",
          appointmentId: "appt-1",
          _count: { _all: 4 },
        },
      ]);
      (prisma.appointment.findMany as Mock).mockResolvedValueOnce([
        { id: "appt-1", webinarId: "w-1", classId: null },
      ]);

      const stats = await readOfferingStats("cp-host");

      expect(prisma.webinar.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            appointment: {
              select: {
                _count: {
                  select: {
                    participants: {
                      where: expect.objectContaining({ role: "LEARNER" }),
                    },
                  },
                },
              },
            },
          }),
        }),
      );
      expect(stats.rows).toContainEqual(
        expect.objectContaining({
          planId: "wp-1",
          bookings: 3,
          waitingCount: 4,
        }),
      );
      expect(stats.waitingByEvent).toEqual({ "w-1": 4 });
    });
  });

  describe("live SFU revocation (updateUserPermissions + kickUser)", () => {
    it("revokes live track permissions and kicks unseated collaborator from open SFU rooms", async () => {
      (prisma.webinarPlan.findUnique as Mock).mockResolvedValueOnce({
        title: "System Design Live",
      });
      (prisma.appointmentParticipant.updateMany as Mock).mockResolvedValueOnce({
        count: 1,
      });
      (prisma.webinar.findMany as Mock).mockResolvedValueOnce([
        { id: "w-live" },
      ]);
      (prisma.appointmentOccurrence.findMany as Mock).mockResolvedValue([
        {
          appointmentId: "appt-live",
          appointment: { extraOfAppointmentId: null },
          meeting: { streamCallId: "occurrence-occ-live" },
        },
      ]);
      (prisma.appointmentParticipant.findMany as Mock).mockResolvedValue([]);

      const owed = await driveCollaboratorRevocation(
        { planType: "webinar", planId: "wp-live" },
        "user-collab-removed",
        Number.POSITIVE_INFINITY,
      );

      expect(owed).toBeNull();
      expect(mockUpdateCallMembers).toHaveBeenCalledWith({
        remove_members: ["user-collab-removed"],
      });
      expect(mockUpdateUserPermissions).toHaveBeenCalledWith({
        user_id: "user-collab-removed",
        revoke_permissions: ["send-audio", "send-video", "screenshare"],
      });
      expect(mockKickUser).toHaveBeenCalledWith({
        user_id: "user-collab-removed",
      });
    });
  });
});
