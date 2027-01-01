/**
 * Deleting an expert profile asks what the expert still hosts as an account erasure does: a webinar blocks until it
 * ends and its attendance is settled, for its host and for its accepted co-host. Real Postgres.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import prisma from "../../lib/prisma";
import { HOUR_MS, seedHost, type SeededHost } from "./booking/harness";
import { seedWebinar } from "./booking/harness-seats";
import { acceptedPresenter } from "./stream/harness-chat";

const mockSession = vi.hoisted(() => ({ user: { id: "" } }));
vi.mock("../../lib/auth-server", () => ({
  getSession: async () => mockSession,
}));
vi.mock("../../lib/data/public-cache", () => ({
  purgeReviewSurfaces: () => undefined,
}));

import { DELETE } from "../../app/api/user/experts/[id]/route";

async function deleteProfile({ userId, expertProfileId }: SeededHost) {
  mockSession.user.id = userId;
  const res = await DELETE(
    new NextRequest(`http://localhost/api/user/experts/${expertProfileId}`, {
      method: "DELETE",
    }),
    { params: Promise.resolve({ id: expertProfileId }) },
  );
  const body = (await res.json()) as { code?: string; details?: string };
  const kept = await prisma.expertProfile.count({
    where: { id: expertProfileId, deletedAt: null },
  });
  return { status: res.status, ...body, kept };
}

it("waits for a webinar under way, for its host and its co-host", async () => {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: new Date(Date.now() - HOUR_MS / 2),
  });
  const coHost = await seedHost();
  await acceptedPresenter(webinar.planId, coHost.expertProfileId);

  for (const expert of [webinar.host, coHost]) {
    expect(await deleteProfile(expert)).toMatchObject({
      status: 400,
      code: "ACTIVE_APPOINTMENTS_BLOCK_DELETE",
      details: "1 session under way",
      kept: 1,
    });
  }
});

it("goes through once the webinar has been held and its attendance settled", async () => {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: new Date(Date.now() - 3 * HOUR_MS),
  });
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: webinar.appointmentId },
    data: {
      completionStatus: "COMPLETED",
      outcome: "HELD",
      outcomeAt: new Date(),
    },
  });

  expect(await deleteProfile(webinar.host)).toMatchObject({
    status: 200,
    softDeleted: true,
    kept: 0,
  });
});

it("never waits for the attendance of an unpublished draft, whose sessions nobody judges", async () => {
  const webinar = await seedWebinar({
    capacity: 10,
    startsAt: new Date(Date.now() - 3 * HOUR_MS),
  });
  await prisma.webinar.update({
    where: { id: webinar.webinarId },
    data: { status: "DRAFT" },
  });

  expect(await deleteProfile(webinar.host)).toMatchObject({ status: 200 });
});
