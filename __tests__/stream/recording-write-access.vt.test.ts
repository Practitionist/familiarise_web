/**
 * @vitest-environment node
 */

import { describe, expect, it, vi, type Mock } from "vitest";
vi.mock("server-only", () => ({}));
vi.mock("../../lib/stream/recording-retention", () => ({
  recordingRetentionLabels: vi.fn(async () => new Map()),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    appointment: { findFirst: vi.fn() },
    user: { findUnique: vi.fn() },
    orgMembership: { findFirst: vi.fn(async () => null) },
  },
}));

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
) {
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
