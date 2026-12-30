/**
 * Which organisation's plan still names an expert who has left it: read from
 * the membership's real status, for the named expert of a webinar or class
 * alone. Disposable database only.
 */
import { expect, it } from "vitest";
import type { MemberStatus } from "@prisma/client";

import { organisationLeftByNamedExpert } from "../../../lib/booking/org-actor";
import prisma from "../../../lib/prisma";
import { seedWebinar } from "../booking/harness-seats";
import { seedOrgWithExpert } from "./harness-org";

/** The webinar plan as the booking page reads it, named expert included. */
async function bookingOf(planId: string) {
  const webinarPlan = await prisma.webinarPlan.findUniqueOrThrow({
    where: { id: planId },
    select: {
      organizationId: true,
      expertProfile: { select: { id: true, userId: true } },
    },
  });
  return { webinar: { webinarPlan }, class: null };
}

it.each<[MemberStatus, boolean]>([
  ["REMOVED", true],
  ["ACTIVE", false],
  ["SUSPENDED", false],
])("a %s expert has left: %s", async (status, left) => {
  const { host, planId } = await seedWebinar();
  const org = await seedOrgWithExpert(host);
  await prisma.webinarPlan.update({
    where: { id: planId },
    data: { organizationId: org.orgId },
  });
  await prisma.orgMembership.updateMany({
    where: { organizationId: org.orgId, expertProfileId: host.expertProfileId },
    data: { status },
  });
  const { name } = await prisma.organization.findUniqueOrThrow({
    where: { id: org.orgId },
    select: { name: true },
  });
  const booking = await bookingOf(planId);
  expect(
    await organisationLeftByNamedExpert(prisma, booking, host.userId),
  ).toBe(left ? name : null);
  // Nobody else is told, whoever opens the page.
  expect(
    await organisationLeftByNamedExpert(prisma, booking, "someone-else"),
  ).toBeNull();
});
