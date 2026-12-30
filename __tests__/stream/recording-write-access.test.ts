/**
 * @vitest-environment node
 */

import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("server-only", () => ({}));
const mockStop = vi.hoisted(() => vi.fn(async () => true));
const viewer: { expertProfileId?: string } = vi.hoisted(() => ({}));
vi.mock("../../lib/stream/recording-stop", () => ({
  stopRecordingNow: mockStop,
}));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => ({ user: { id: "u", role: "USER", ...viewer } }),
}));
vi.mock("../../lib/stream/recording-retention", () => ({
  recordingRetentionLabels: vi.fn(async () => new Map()),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findFirst: vi.fn() },
    meeting: { findUnique: vi.fn() },
    expertProfile: { findUnique: vi.fn() },
    appointmentParticipant: { findFirst: vi.fn(async () => null) },
    payment: { findMany: vi.fn(async () => []) },
    user: { findUnique: vi.fn() },
    orgMembership: {
      findFirst: vi.fn(async () => null),
      count: vi.fn(),
    },
  },
}));

import { NextRequest } from "next/server";
import { GET as info } from "@/app/api/stream/meetings/[streamCallId]/recording-info/route";
import { POST as stop } from "@/app/api/stream/recordings/stop/route";
import prisma from "@/lib/prisma";
import { resolveRecordingWriteAccess } from "@/lib/stream/recording-write-access";

const none = {
  consultation: null,
  mentorship: null,
  trial: null,
  webinar: null,
  class: null,
};
const oneToOne = {
  id: "a1",
  appointmentType: "CONSULTATION",
  ...none,
  consultation: {
    requestedById: "learner-p",
    consultationPlan: { title: "1:1", expertProfileId: "host-p" },
  },
};
const orgClass = {
  id: "a2",
  appointmentType: "CLASS",
  ...none,
  class: {
    id: "c",
    schedulingPeriodStartsAt: null,
    classPlan: {
      id: "plan",
      title: "Class",
      lateJoinersGetPastRecordings: true,
      expertProfileId: "host-p",
      organizationId: "org-1",
      collaborators: [{ expertProfileId: "cohost-p" }],
      classContents: [],
    },
  },
};

async function access(
  booking: object,
  profileId: string | null,
  manager = false,
  standing: "ACTIVE" | "SUSPENDED" | "REMOVED" = "ACTIVE",
) {
  (prisma.orgMembership.count as Mock).mockImplementation(async ({ where }) =>
    where.status === standing ? 1 : 0,
  );
  (prisma.appointment.findFirst as Mock).mockResolvedValue(booking);
  (prisma.user.findUnique as Mock).mockResolvedValue({
    expertProfile: profileId ? { id: profileId } : null,
    learnerProfile: null,
  });
  (prisma.orgMembership.findFirst as Mock).mockResolvedValue(
    manager ? { role: "MANAGER", organization: { name: "LearnPro" } } : null,
  );
  return resolveRecordingWriteAccess(
    { id: "u", role: "USER" },
    { appointmentId: "a", sessionHostProfileId: "host-p" },
  );
}

describe("recording rename and delete follow the session-content rule", () => {
  it("allows the host and an accepted co-host", async () => {
    expect(await access(oneToOne, "host-p")).toEqual({
      allowed: true,
      via: "host",
    });
    expect(await access(orgClass, "cohost-p")).toEqual({
      allowed: true,
      via: "host",
    });
  });

  it("on an organisation's group plan refuses an expert it suspended or removed and a co-host it suspended, never on a 1:1", async () => {
    const lapsed = (profileId: string, standing: "SUSPENDED" | "REMOVED") =>
      access(orgClass, profileId, false, standing);
    expect(await lapsed("host-p", "SUSPENDED")).toEqual({ allowed: false });
    expect(await lapsed("host-p", "REMOVED")).toEqual({ allowed: false });
    expect(await lapsed("cohost-p", "SUSPENDED")).toEqual({ allowed: false });
    // A guest co-host was never a member.
    expect(await lapsed("cohost-p", "REMOVED")).toMatchObject({
      allowed: true,
    });
    expect(await access(oneToOne, "host-p", false, "SUSPENDED")).toMatchObject({
      allowed: true,
    });
  });

  it("lets an org manager act only on its own group plans, never a 1:1", async () => {
    expect(await access(oneToOne, null, true)).toEqual({ allowed: false });
    expect(await access(orgClass, null, true)).toEqual({
      allowed: true,
      via: "org",
      orgName: "LearnPro",
    });
  });

  it("refuses a learner and a stranger", async () => {
    expect(await access(oneToOne, null)).toEqual({ allowed: false });
    expect(await access(orgClass, "someone-else")).toEqual({
      allowed: false,
    });
  });
});

const webinarOf = (organizationId: string | null, expert: string | null) => ({
  id: "m-1",
  streamCallId: "call-1",
  isRecording: true,
  occurrence: {
    expertProfileId: null,
    appointment: {
      id: "a-1",
      webinar: {
        id: "w-1",
        webinarPlan: {
          expertProfileId: expert,
          organizationId,
          recordingEnabled: true,
          collaborators: [{ expertProfileId: "cp-cohost", role: "CO_HOST" }],
        },
      },
    },
  },
});

const stopRoom = async () =>
  (
    await stop(
      new NextRequest("http://x/api", {
        method: "POST",
        body: JSON.stringify({ meetingId: "m-1" }),
      }),
    )
  ).status;

describe("stopping a recording", () => {
  it.each([
    ["the organisation's active expert", "cp-host", "org-1", "ACTIVE", 200],
    ["its suspended expert", "cp-host", "org-1", "SUSPENDED", 403],
    ["its removed expert", "cp-host", "org-1", "REMOVED", 403],
    ["a guest co-host", "cp-cohost", "org-1", "REMOVED", 200],
    ["a suspended co-host", "cp-cohost", "org-1", "SUSPENDED", 403],
    ["the expert of a personal plan", "cp-host", null, "SUSPENDED", 200],
  ])("%s", async (_name, profile, organizationId, standing, status) => {
    viewer.expertProfileId = profile;
    mockStop.mockClear();
    (prisma.expertProfile.findUnique as Mock).mockResolvedValue({
      id: profile,
    });
    (prisma.orgMembership.count as Mock).mockImplementation(
      async ({ where }) => (where.status === standing ? 1 : 0),
    );
    (prisma.meeting.findUnique as Mock).mockResolvedValue(
      webinarOf(organizationId, "cp-host"),
    );
    expect(await stopRoom()).toBe(status);
    expect(mockStop).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
  });
});

it("shows no recording state to someone with no expert profile on a plan that names no expert", async () => {
  viewer.expertProfileId = undefined;
  (prisma.meeting.findUnique as Mock).mockResolvedValue({
    ...webinarOf("org-1", null),
    occurrence: { appointment: { id: "a-1", webinar: null } },
  });
  const res = await info(new NextRequest("http://x/api"), {
    params: Promise.resolve({ streamCallId: "call-1" }),
  });
  expect(res.status).toBe(403);
});
