/**
 * A member whose place, or whose organisation's contract, starts later is refused today, and the payer picker and
 * checkout name the India day it starts in the same sentence, on real Postgres.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  book,
  type Member,
  ofOrg,
  seatMember,
} from "./harness-mentorship-limit";
import { lookAsPayer } from "./harness-payer-picker";
import { istDayStart } from "../../../lib/compliance/ist-period";
import { getErrorToast } from "../../../lib/errors/mapping/payment-error-toast-map";
import { classifyError } from "../../../lib/errors/classification/payment-error-classification";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, seedHost } from "../booking/harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedConsultationPlan,
} from "../booking/harness-host";

runAsRegisteredPlatform();

const DAY_MS = 86_400_000;
/** 00:00 in India, `days` from today: the evening before in UTC. */
const inDays = (days: number) =>
  istDayStart(new Date(Date.now() + days * DAY_MS));
const indiaDay = (at: Date, year = false) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "long",
    ...(year && { year: "numeric" }),
  }).format(at);
const sentence = (day: string) =>
  `Your cover starts on ${day}. You can book then, or pay yourself now.`;

const setPlace = (
  { orgId }: Member,
  data: { periodStart?: Date; periodEnd?: Date; status?: "CANCELLED" },
) => prisma.programAssignment.updateMany({ where: ofOrg(orgId), data });
const setContract = (
  { orgId }: Member,
  data: { effectiveFrom?: Date; effectiveTo?: Date },
) => prisma.contract.updateMany({ where: { organizationId: orgId }, data });

async function consultation() {
  const host = await seedHost();
  await publishEveryHour(host);
  const { id } = await seedConsultationPlan(host, "Booked early");
  return consultationCheckout(id, futureAt(6, 10), `early-${randomUUID()}`);
}

/** The refusal the picker shows, once checkout has given the same one. */
async function refusalOf(member: Member) {
  const body = await consultation();
  const { fundingRefusal } = await lookAsPayer(member, body);
  await expect(book(member, body)).rejects.toMatchObject({
    httpStatus: 409,
    ...fundingRefusal,
  });
  return fundingRefusal;
}

const seat = () => seatMember(4, { overageBehavior: "BLOCK" });

describe("the refusal names the day the cover starts", () => {
  const LATER = { periodStart: inDays(10), periodEnd: inDays(40) };
  it.each([
    [
      "the place starts later",
      (m: Member) => setPlace(m, LATER),
      indiaDay(inDays(10)),
    ],
    [
      "the contract starts later",
      (m: Member) => setContract(m, { effectiveFrom: inDays(12) }),
      indiaDay(inDays(12)),
    ],
    [
      "both do: the later day",
      async (m: Member) => {
        await setPlace(m, LATER);
        await setContract(m, { effectiveFrom: inDays(12) });
      },
      indiaDay(inDays(12)),
    ],
    [
      "more than a year away, with its year",
      (m: Member) =>
        setPlace(m, { periodStart: inDays(400), periodEnd: inDays(430) }),
      indiaDay(inDays(400), true),
    ],
  ])("%s", async (_, starts, day) => {
    const member = await seat();
    await starts(member);
    expect(await refusalOf(member)).toEqual({
      code: "PROGRAM_COVER_NOT_STARTED",
      message: sentence(day),
    });
  });
});

describe("today's words when no cover will start", () => {
  it.each([
    [
      "the place ended",
      (m: Member) =>
        setPlace(m, { periodStart: inDays(-30), periodEnd: inDays(-1) }),
    ],
    [
      "the coming place was cancelled",
      (m: Member) =>
        setPlace(m, {
          periodStart: inDays(10),
          periodEnd: inDays(40),
          status: "CANCELLED",
        }),
    ],
    [
      "the contract ends before the place starts",
      async (m: Member) => {
        await setPlace(m, { periodStart: inDays(10), periodEnd: inDays(40) });
        await setContract(m, { effectiveTo: inDays(5) });
      },
    ],
    [
      "the coming place covers classes only",
      async (m: Member) => {
        await setPlace(m, { periodStart: inDays(10), periodEnd: inDays(40) });
        await prisma.program.updateMany({
          where: { contract: { organizationId: m.orgId } },
          data: { coveredPlanTypes: ["CLASS"] },
        });
      },
    ],
  ])("%s", async (_, ends) => {
    const member = await seat();
    await ends(member);
    expect(await refusalOf(member)).toMatchObject({
      code: "PROGRAM_ASSIGNMENT_INACTIVE",
      message: expect.stringMatching(/^No active program assignment covers/),
    });
  });
});

it("a place that covers today sells, though another starts later", async () => {
  const member = await seat();
  const place = await prisma.programAssignment.findFirstOrThrow({
    where: ofOrg(member.orgId),
  });
  await prisma.programAssignment.create({
    data: {
      programId: place.programId,
      orgMembershipId: place.orgMembershipId,
      periodStart: place.periodEnd,
      periodEnd: inDays(70),
    },
  });
  const body = await consultation();
  expect((await lookAsPayer(member, body)).fundingRefusal).toBeNull();
  await expect(book(member, body)).resolves.toMatchObject({ success: true });
});

it("the checkout page shows the same sentence", () => {
  const thrown = Object.assign(new Error(sentence("1 January")), {
    httpStatus: 409,
    code: "PROGRAM_COVER_NOT_STARTED",
  });
  const { errorType, httpStatus, errorMessage } = classifyError(thrown);
  expect(httpStatus).toBe(409);
  expect(getErrorToast(errorType, errorMessage)).toEqual({
    title: "Your cover hasn’t started yet",
    description: sentence("1 January"),
  });
});
