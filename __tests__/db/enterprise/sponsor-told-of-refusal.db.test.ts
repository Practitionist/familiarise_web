/**
 * A member's booking is refused because the sponsor's limit is used up: its owners and managers get one bell and one
 * email for the first refusal in the programme's period, through checkout and the payer picker, on real Postgres.
 */
import { randomUUID } from "node:crypto";
import type { OrgRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

const outbox = vi.hoisted(() => ({ down: false }));
vi.mock("../../../lib/novu/stage-bell", async () => {
  const actual = await vi.importActual<
    typeof import("../../../lib/novu/stage-bell")
  >("../../../lib/novu/stage-bell");
  return {
    stageBell: async (...args: Parameters<typeof actual.stageBell>) => {
      if (outbox.down) throw new Error("the outbox is down");
      return actual.stageBell(...args);
    },
  };
});
import {
  book,
  type CheckoutBody,
  type Member,
  mentorship,
  ofOrg,
  poolMember,
  seatMember,
} from "./harness-mentorship-limit";
import { lookAsPayer } from "./harness-payer-picker";
import { addMember } from "./harness-sponsor";
import { allocate } from "../../../lib/booking/allocation";
import prisma from "../../../lib/prisma";
import { runAsRegisteredPlatform } from "../../fixtures/gst-registered";
import { futureAt, HOUR_MS, seedHost } from "../booking/harness";
import {
  consultationCheckout,
  publishEveryHour,
  seedBuyer,
  seedConsultationPlan,
} from "../booking/harness-host";
import { learnerSeat } from "../seed";

runAsRegisteredPlatform();

/** A session of ₹1,180.00 with GST. */
async function consultation(): Promise<CheckoutBody> {
  const host = await seedHost();
  await publishEveryHour(host);
  const { id } = await seedConsultationPlan(host, "Refused session");
  return consultationCheckout(id, futureAt(6, 10), `told-${randomUUID()}`);
}
const fourSessions = async () => (await mentorship(400_000, 4)).body;

const setSeats = (
  { orgId }: Pick<Member, "orgId">,
  data: Parameters<typeof prisma.programAssignment.updateMany>[0]["data"],
) => prisma.programAssignment.updateMany({ where: ofOrg(orgId), data });

const usedSeat = async (cap = 4) => {
  const member = await seatMember(cap, { overageBehavior: "BLOCK" });
  await setSeats(member, { engagementsUsed: cap });
  return member;
};
const usedPool = async (terms: Parameters<typeof poolMember>[0] = {}) => {
  const member = await poolMember({
    overageBehavior: "BLOCK",
    creditBudgetPaise: 1_000_000,
    ...terms,
  });
  await setSeats(member, { consumedPaise: 950_000 });
  return member;
};

/** Another member with a place of the same period in the same programme, who has used as much. */
async function colleagueOf({ orgId }: Member): Promise<Member> {
  const buyer = await seedBuyer();
  const seat = await prisma.programAssignment.findFirstOrThrow({
    where: ofOrg(orgId),
  });
  const { id: orgMembershipId } = await prisma.orgMembership.create({
    data: {
      userId: buyer.userId,
      organizationId: orgId,
      role: "MEMBER",
      ...(await learnerSeat(buyer.userId)),
    },
  });
  const { programId, periodStart, periodEnd, engagementsUsed } = seat;
  await prisma.programAssignment.create({
    data: {
      programId,
      periodStart,
      periodEnd,
      engagementsUsed,
      consumedPaise: seat.consumedPaise,
      orgMembershipId,
    },
  });
  return { ...buyer, orgId };
}

/** What each person's bells and emails of a refusal are. */
async function toldTo(userId: string) {
  const bells = await prisma.notificationOutbox.findMany({
    where: {
      recipients: { has: userId },
      workflowId: "org-program-exhausted",
    },
    select: { payload: true },
  });
  const emails = await prisma.emailOutbox.findMany({
    where: { deliveryUserId: userId, emailType: "ORG_PROGRAM_EXHAUSTED" },
    select: { subject: true },
  });
  return {
    bells: bells.map((b) => b.payload as Record<string, unknown>),
    emails: emails.map((e) => e.subject),
  };
}
const countsOf = async (userId: string) => {
  const { bells, emails } = await toldTo(userId);
  return [bells.length, emails.length];
};
const ownerOf = async ({ orgId }: Member) =>
  (await addMember(orgId, "OWNER")).userId;

const refused = (member: Member, body: CheckoutBody, code: string) =>
  expect(book(member, body)).rejects.toMatchObject({ code });

describe("each kind of limit tells the sponsor what is used up", () => {
  it.each([
    [
      "sessions",
      usedSeat,
      consultation,
      "PROGRAM_SESSION_CAP_REACHED",
      "4 of 4 sessions",
    ],
    [
      "a budget in rupees",
      usedPool,
      consultation,
      "PROGRAM_SESSION_CAP_REACHED",
      "₹9,500.00 of their ₹10,000.00 budget",
    ],
    [
      "a mentorship none of whose sessions fits",
      usedSeat,
      fourSessions,
      "PROGRAM_SESSION_CAP_REACHED",
      "4 of 4 sessions",
    ],
    [
      "the ceiling on extra charges",
      () =>
        usedPool({
          overageBehavior: "CHARGE_ORG",
          maxOveragePerCyclePaise: 60_000,
        }),
      consultation,
      "PROGRAM_CAP_EXHAUSTED",
      "₹0.00 of the ₹600.00 allowed past their limit",
    ],
  ] as const)("%s", async (_, seed, sells, code, used) => {
    const member = await seed();
    const owner = await ownerOf(member);
    await refused(member, await sells(), code);
    const { name } = await prisma.user.findUniqueOrThrow({
      where: { id: member.userId },
      select: { name: true },
    });
    const { bells, emails } = await toldTo(owner);
    expect(bells).toMatchObject([{ assigneeName: name, used }]);
    expect(emails).toEqual([
      expect.stringMatching(/^A member’s booking was refused: /),
    ]);
  });
});

it("owners and managers are told; the member, the finance team and a manager who left are not", async () => {
  const member = await usedSeat();
  const withRole = async (role: OrgRole) =>
    (await addMember(member.orgId, role)).userId;
  const told = [
    await withRole("OWNER"),
    await withRole("MAINTAINER"),
    await withRole("MANAGER"),
  ];
  const gone = await withRole("MANAGER");
  await prisma.orgMembership.updateMany({
    where: { userId: gone },
    data: { status: "SUSPENDED" },
  });
  const others = [
    member.userId,
    gone,
    await withRole("BILLING_ADMIN"),
    await withRole("SUPPORT"),
  ];
  await refused(member, await consultation(), "PROGRAM_SESSION_CAP_REACHED");
  expect(await Promise.all(told.map(countsOf))).toEqual([
    [1, 1],
    [1, 1],
    [1, 1],
  ]);
  expect(await Promise.all(others.map(countsOf))).toEqual([
    [0, 0],
    [0, 0],
    [0, 0],
    [0, 0],
  ]);
});

it("later refusals of the period send nothing, whoever is refused; the next period tells again", async () => {
  const member = await usedSeat();
  const owner = await ownerOf(member);
  const colleague = await colleagueOf(member);
  const code = "PROGRAM_SESSION_CAP_REACHED";
  await refused(member, await consultation(), code);
  await refused(member, await fourSessions(), code);
  await refused(colleague, await consultation(), code);
  expect(await countsOf(owner)).toEqual([1, 1]);
  await setSeats(member, { periodStart: new Date(Date.now() - 1_000) });
  await refused(colleague, await consultation(), code);
  expect(await countsOf(owner)).toEqual([2, 2]);
});

it("two refusals at the same moment tell once", async () => {
  const member = await usedSeat();
  const owners = [await ownerOf(member), await ownerOf(member)];
  const colleague = await colleagueOf(member);
  const [mine, theirs] = [await consultation(), await consultation()];
  await Promise.all([
    refused(member, mine, "PROGRAM_SESSION_CAP_REACHED"),
    refused(colleague, theirs, "PROGRAM_SESSION_CAP_REACHED"),
  ]);
  expect(await Promise.all(owners.map(countsOf))).toEqual([
    [1, 1],
    [1, 1],
  ]);
});

it("a notice that fails changes nothing for the member, and the next refusal tells", async () => {
  const member = await usedSeat();
  const owner = await ownerOf(member);
  outbox.down = true;
  try {
    await refused(member, await consultation(), "PROGRAM_SESSION_CAP_REACHED");
    const { fundingRefusal } = await lookAsPayer(member, await fourSessions());
    expect(fundingRefusal?.code).toBe("PROGRAM_SESSION_CAP_REACHED");
  } finally {
    outbox.down = false;
  }
  expect(await countsOf(owner)).toEqual([0, 0]);
  await refused(member, await consultation(), "PROGRAM_SESSION_CAP_REACHED");
  expect(await countsOf(owner)).toEqual([1, 1]);
});

describe("an expert sets a mentorship's sessions past the limit", () => {
  const at = (day: number) => {
    const start = futureAt(day, 10).getTime();
    return [0, HOUR_MS / 2].map((ms) => new Date(start + ms).toISOString());
  };
  /** A mentorship of 4 sessions, one a week, sold while it fit; then the limit is used up. */
  async function sold(terms: Parameters<typeof seatMember>[1], used = 4) {
    const member = await seatMember(4, terms);
    await book(member, await fourSessions());
    await setSeats(member, { engagementsUsed: used });
    const { id: eventId } = await prisma.mentorship.findFirstOrThrow({
      where: { requestedById: member.learnerProfileId },
      select: { id: true },
    });
    const save = (how: object = {}) =>
      allocate({
        eventType: "mentorship",
        eventId,
        mode: "manual",
        slots: at(3),
        ...how,
      });
    return { member, save, owner: await ownerOf(member) };
  }
  const BLOCK = { overageBehavior: "BLOCK" } as const;
  const REFUSED = { success: false, errorCode: "PROGRAM_CAP_EXHAUSTED" };

  it.each([
    ["the limit", BLOCK, "4 of 4 sessions"],
    [
      "the ceiling on extra charges",
      { overageBehavior: "CHARGE_ORG", maxOveragePerCyclePaise: 100 },
      "₹0.00 of the ₹1.00 allowed past their limit",
    ],
  ] as const)(
    "%s refuses: the sponsor is told whose mentorship it is, once",
    async (_, terms, used) => {
      const { member, save, owner } = await sold(terms);
      expect(await save()).toMatchObject(REFUSED);
      expect(await save({ mode: "auto", slots: undefined })).toMatchObject(
        REFUSED,
      );
      const { name } = await prisma.user.findUniqueOrThrow({
        where: { id: member.userId },
        select: { name: true },
      });
      const { bells, emails } = await toldTo(owner);
      expect(bells).toMatchObject([
        { assigneeName: name, used, mentorship: true },
      ]);
      expect(emails).toEqual([
        expect.stringMatching(/^A mentorship needs more than your limit: /),
      ]);
    },
  );

  it("one claim with a member's own refusal in the same period", async () => {
    const { member, save, owner } = await sold(BLOCK);
    await refused(member, await consultation(), "PROGRAM_SESSION_CAP_REACHED");
    expect(await save()).toMatchObject(REFUSED);
    expect(await countsOf(owner)).toEqual([1, 1]);
  });

  it("a notice that fails leaves the expert's answer as it is", async () => {
    const { save, owner } = await sold(BLOCK);
    const answer = await save();
    await prisma.idempotencyRecord.deleteMany({
      where: { scope: "program.limit-refused", userId: owner },
    });
    outbox.down = true;
    try {
      expect(await save()).toEqual(answer);
    } finally {
      outbox.down = false;
    }
    expect(await countsOf(owner)).toEqual([1, 1]);
  });

  it.each([
    ["a check that saves nothing", BLOCK, { checkOnly: true }],
    ["an automatic run", BLOCK, { automatic: true }],
  ])("%s tells nobody", async (_, terms, how) => {
    const { save, owner } = await sold(terms);
    await save(how);
    expect(await countsOf(owner)).toEqual([0, 0]);
  });

  it("a session the programme lets through as an extra tells nobody", async () => {
    const { save, owner } = await sold({ overageBehavior: "CHARGE_ORG" });
    expect(await save()).toMatchObject({ success: true });
    expect(await countsOf(owner)).toEqual([0, 0]);
  });
});

describe("the payer picker", () => {
  it("a mentorship it won't let the member pay for is their refusal", async () => {
    const member = await usedSeat();
    const owner = await ownerOf(member);
    const { fundingRefusal } = await lookAsPayer(member, await fourSessions());
    expect(Object.keys(fundingRefusal ?? {})).toEqual(["code", "message"]);
    expect(await countsOf(owner)).toEqual([1, 1]);
  });

  it("an admin's look, or our staff's, tells nobody", async () => {
    const member = await usedSeat();
    const owner = await ownerOf(member);
    const body = await fourSessions();
    await lookAsPayer({ orgId: member.orgId, userId: owner }, body);
    await lookAsPayer({ orgId: member.orgId, userId: randomUUID() }, body);
    expect(await countsOf(owner)).toEqual([0, 0]);
  });
});

describe("nobody is told", () => {
  it("when the member can pay the rest", async () => {
    const member = await usedPool({ overageBehavior: "CHARGE_MEMBER" });
    const owner = await ownerOf(member);
    await book(member, await consultation());
    expect(await countsOf(owner)).toEqual([0, 0]);
  });

  it("when only the price of one session is over the cap, and the budget is untouched", async () => {
    const member = await poolMember({
      overageBehavior: "BLOCK",
      priceCapPerEngagementPaise: 10_000,
    });
    const owner = await ownerOf(member);
    await refused(member, await consultation(), "PROGRAM_SESSION_CAP_REACHED");
    await refused(member, await fourSessions(), "PROGRAM_SESSION_CAP_REACHED");
    expect(await countsOf(owner)).toEqual([0, 0]);
  });
});
