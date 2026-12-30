/**
 * The retime route, on the database: an operator of the organisation that owns
 * the plan sets the one new date of a missed webinar, inside its expert's
 * published hours. A member without the right and another organisation's operator cannot.
 */
import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { futureAt } from "../booking/harness";
import { sessionUser } from "../booking/harness-edges";
import { seedWebinar } from "../booking/harness-seats";
import { daysAgo, paidSeat } from "../booking/harness-sold-seats";
import { seedOrgWithExpert } from "./harness-org";

vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).authHelpersMock(),
);
vi.mock("../../../lib/rate-limit", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).rateLimitMock(),
);
vi.mock("../../../lib/time/viewer-zone-server", () => ({
  getViewerZone: async () => ({ zone: "Asia/Kolkata", own: true }),
}));
vi.mock("../../../lib/novu", async () =>
  (
    await vi.importActual<typeof import("../../fixtures/noop-module")>(
      "../../fixtures/noop-module",
    )
  ).noopModule(),
);
vi.mock("../../../lib/novu/stage-then-attempt", () => ({
  __esModule: true,
  flushNotificationsAfter: vi.fn(async () => undefined),
}));

import { POST } from "../../../app/api/appointments/[appointmentId]/retime/route";

const setDate = (userId: string, appointmentId: string, startsAt: Date) => {
  sessionUser.current = { id: userId, role: "USER" };
  return POST(
    new NextRequest(
      `https://app.test/api/appointments/${appointmentId}/retime`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ startsAt: startsAt.toISOString() }),
      },
    ),
    { params: Promise.resolve({ appointmentId }) },
  );
};

it("takes a missed webinar's new date from the organisation that owns the plan, and from nobody else", async () => {
  const webinar = await seedWebinar({
    capacity: 5,
    startsAt: daysAgo(2),
    price: 50_000,
  });
  const org = await seedOrgWithExpert(webinar.host);
  const other = await seedOrgWithExpert();
  await prisma.webinarPlan.update({
    where: { id: webinar.planId },
    data: { organizationId: org.orgId },
  });
  await paidSeat(webinar, 50_000, [], 10);
  await prisma.appointmentOccurrence.updateMany({
    where: { appointmentId: webinar.appointmentId },
    data: {
      completionStatus: "VOIDED",
      outcome: "HOST_ABSENT",
      outcomeAt: daysAgo(1.9),
      voidedAt: daysAgo(1.9),
      outcomeConfirmedAt: daysAgo(1),
    },
  });
  const { appointmentId } = webinar;
  const startsAt = futureAt(5, 14);

  expect(
    (await setDate(other.ownerUserId, appointmentId, startsAt)).status,
  ).toBe(404);
  await prisma.orgMembership.update({
    where: { id: org.ownerMembershipId },
    data: { role: "SUPPORT" },
  });
  expect((await setDate(org.ownerUserId, appointmentId, startsAt)).status).toBe(
    404,
  );
  await prisma.orgMembership.update({
    where: { id: org.ownerMembershipId },
    data: { role: "MANAGER" },
  });
  const closed = await setDate(org.ownerUserId, appointmentId, startsAt);
  expect(closed.status).toBe(409);
  expect(await closed.json()).toMatchObject({ code: "HOST_OUTSIDE_HOURS" });
  await prisma.expertProfile.update({
    where: { id: webinar.host.expertProfileId },
    data: { scheduleType: "CUSTOM" },
  });
  await prisma.availabilityWindowCustom.create({
    data: {
      expertProfileId: webinar.host.expertProfileId,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 2 * 3_600_000),
    },
  });
  const accepted = await setDate(org.ownerUserId, appointmentId, startsAt);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  const rows = await prisma.appointmentOccurrence.findMany({
    where: { appointmentId, deletedAt: null },
    orderBy: { startsAt: "asc" },
    select: { completionStatus: true, startsAt: true },
  });
  expect(rows).toMatchObject([
    { completionStatus: "CANCELLED" },
    { completionStatus: "SCHEDULED", startsAt },
  ]);
});
