/**
 * The organisation's appointment page offers Cancel for every booking on its
 * own plans, including a trial and one the learner paid for, to an operator who manages the
 * catalog; the same page of an organisation the plan is not on offers nothing.
 */
import { expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { futureAt } from "../booking/harness";
import { seedWebinar } from "../booking/harness-seats";
import { orgOperator } from "../booking/harness-edges";
import prisma from "../../../lib/prisma";
import {
  seedBookedOneToOne,
  seedBookedTrial,
  seedOrgWithExpert,
  type SeededOrg,
} from "./harness-org";

vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
vi.mock("../../../lib/auth-helpers", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).authHelpersMock(),
);
vi.mock("../../../lib/time/viewer-zone-server", () => ({
  getViewerZone: async () => ({ zone: "Asia/Kolkata" }),
}));
for (const client of [
  "DetailPageClient",
  "DelivererDetailClient",
  "OrgActorDetail",
]) {
  vi.doMock(
    `../../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/${client}`,
    () => ({ __esModule: true, default: () => null, [client]: () => null }),
  );
}

async function pageProps(org: SeededOrg, appointmentId: string, role: string) {
  orgOperator.current = {
    member: {
      id: org.ownerMembershipId,
      role,
      status: "ACTIVE",
      persona: null,
    },
    org: { name: "Host org" },
    session: { user: { id: org.ownerUserId, role: "USER" } },
  };
  const { default: Page } =
    await import("../../../app/dashboard/organization/[orgId]/appointments/[appointmentId]/page");
  const element = (await Page({
    params: Promise.resolve({ orgId: org.orgId, appointmentId }),
  })) as ReactElement<{
    canCancel: boolean;
    trialId: string | null;
    meta: object;
  }>;
  return element.props;
}

it("offers Cancel on a consultation its learner paid for, to a catalog manager only", async () => {
  const org = await seedOrgWithExpert();
  const { appointmentId } = await seedBookedOneToOne(org.host, org.orgId, {
    startsAt: futureAt(5, 9),
  });

  expect(await pageProps(org, appointmentId, "OWNER")).toMatchObject({
    canCancel: true,
  });
  expect(await pageProps(org, appointmentId, "SUPPORT")).toMatchObject({
    canCancel: false,
  });
});

it("offers Cancel on a published webinar of the organisation", async () => {
  const webinar = await seedWebinar();
  const org = await seedOrgWithExpert(webinar.host);
  await prisma.webinarPlan.update({
    where: { id: webinar.planId },
    data: { organizationId: org.orgId },
  });

  expect(await pageProps(org, webinar.appointmentId, "OWNER")).toMatchObject({
    canCancel: true,
  });
});

it("shows a trial on its plan to every operator, with Cancel for a catalog manager until the trial is over", async () => {
  const org = await seedOrgWithExpert();
  const other = await seedOrgWithExpert();
  const { appointmentId, trialId } = await seedBookedTrial(org.host, org.orgId);
  const notes = "Private question for the expert";
  await prisma.trial.update({ where: { id: trialId }, data: { notes } });

  const props = await pageProps(org, appointmentId, "MANAGER");
  expect(props).toMatchObject({
    canCancel: true,
    reschedule: null,
    trialId,
  });
  expect(Object.keys(props.meta).sort()).toEqual([
    "expertName",
    "expertProfileId",
    "kind",
    "learnerName",
    "learnerUserId",
    "missed",
    "paid",
    "parkedSessions",
    "planEnded",
    "reschedule",
    "sessionMinutes",
    "sessions",
    "source",
    "status",
    "title",
  ]);
  expect(JSON.stringify(props)).not.toContain(notes);
  const seen = await pageProps(org, appointmentId, "SUPPORT");
  expect(seen).toMatchObject({ canCancel: false, shared: null });
  expect(JSON.stringify(seen)).not.toContain(notes);
  await expect(pageProps(other, appointmentId, "OWNER")).rejects.toThrow();

  await prisma.trial.update({
    where: { id: trialId },
    data: { status: "CANCELLED" },
  });
  expect(await pageProps(org, appointmentId, "OWNER")).toMatchObject({
    canCancel: false,
  });
});
