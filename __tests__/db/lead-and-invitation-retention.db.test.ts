/**
 * @vitest-environment node
 *
 * How long leads and unanswered invitations stay, on Postgres.
 */
import { randomUUID } from "node:crypto";
import type { InvitationStatus, LeadStatus } from "@prisma/client";
import { expect, it, vi } from "vitest";

vi.mock("../../lib/cron/with-cron-lock", async () => ({
  ...(await vi.importActual<typeof import("../../lib/cron/with-cron-lock")>(
    "../../lib/cron/with-cron-lock",
  )),
  withCronLock: (_job: string, _opts: unknown, fn: () => unknown) => fn(),
}));

import prisma from "../../lib/prisma";
import { pruneSystemJobExecutions } from "../../scripts/cleanup/prune-system-job-executions";
import { seedUser } from "./seed";

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

async function lead(status: LeadStatus, created: number, updated: number) {
  const { id } = await prisma.lead.create({
    data: {
      submissionKey: randomUUID(),
      sourceCategory: "ENTERPRISE",
      contactName: "Asha Rao",
      contactEmail: `${randomUUID()}@example.com`,
      subject: "A team plan",
      message: "How much for 20 people?",
      status,
      createdAt: daysAgo(created),
      updatedAt: daysAgo(updated),
    },
  });
  return id;
}

it("removes a closed lead after 12 months and an open one after 24", async () => {
  const gone = [
    await lead("CLOSED_WON", 700, 370),
    await lead("CLOSED_LOST", 400, 370),
    await lead("NEW", 735, 735),
    // Work on an open lead does not extend it.
    await lead("QUALIFIED", 735, 1),
  ];
  const kept = [
    await lead("CLOSED_WON", 900, 360),
    await lead("CONTACTED", 725, 725),
  ];

  await pruneSystemJobExecutions();

  const left = await prisma.lead.findMany({
    where: { id: { in: [...gone, ...kept] } },
    select: { id: true },
  });
  expect(left.map((l) => l.id).sort()).toEqual(kept.sort());
});

it("removes an expired or cancelled invitation after 90 days, never an open or accepted one", async () => {
  const { userId: inviterId } = await seedUser();
  const organization = await prisma.organization.create({
    data: { name: "Retention", slug: `retention-${randomUUID()}` },
  });
  const invite = async (status: InvitationStatus, ended: number) =>
    (
      await prisma.invitation.create({
        data: {
          organizationId: organization.id,
          email: `${randomUUID()}@example.com`,
          role: "MANAGER",
          status,
          expiresAt: daysAgo(ended),
          inviterId,
        },
      })
    ).id;
  await invite("EXPIRED", 91);
  await invite("CANCELED", 91);
  const kept = [
    await invite("EXPIRED", 89),
    await invite("CANCELED", 89),
    await invite("PENDING", 91),
    await invite("ACCEPTED", 400),
  ];

  await pruneSystemJobExecutions();

  const left = await prisma.invitation.findMany({
    where: { organizationId: organization.id },
    select: { id: true },
  });
  expect(left.map((i) => i.id).sort()).toEqual(kept.sort());
});
