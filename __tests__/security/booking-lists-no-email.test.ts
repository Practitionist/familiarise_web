/**
 * @vitest-environment node
 */

/** The booking lists send rows to the browser, so neither read selects an email. */

import { describe, expect, it, vi, type Mock } from "vitest";
import prisma from "@/lib/prisma";
import { readExpertAppointmentsPage } from "@/lib/data/expert-appointments";
import { readLearnerEvents } from "@/lib/data/learner-events-read";

vi.mock("../../lib/prisma", () => {
  const model = () => ({ findMany: vi.fn(async () => []) });
  return {
    __esModule: true,
    default: {
      learnerProfile: { findUnique: vi.fn(async () => ({ userId: "u-1" })) },
      appointment: model(),
      consultation: model(),
      mentorship: model(),
      webinar: model(),
      class: model(),
      trial: model(),
      $queryRaw: vi.fn(async () => []),
    },
  };
});

const queryOf = (mock: unknown) =>
  JSON.stringify((mock as Mock).mock.calls[0]?.[0]);

describe("booking list reads", () => {
  it("selects no email in the learner's five reads", async () => {
    await readLearnerEvents("learner-1", { kind: "personal" });
    for (const model of [
      prisma.consultation,
      prisma.mentorship,
      prisma.webinar,
      prisma.class,
      prisma.trial,
    ]) {
      expect(queryOf(model.findMany)).toContain('"name":true');
      expect(queryOf(model.findMany)).not.toContain("email");
    }
  });

  it("selects no email in the expert's list read", async () => {
    await readExpertAppointmentsPage({
      expertProfileId: "expert-1",
      scope: { kind: "personal" },
    });
    expect(queryOf(prisma.appointment.findMany)).toContain('"name":true');
    expect(queryOf(prisma.appointment.findMany)).not.toContain("email");
  });
});
