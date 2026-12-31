/**
 * An organisation's webinar and class keep everything the editor asks for, on real
 * Postgres: the editor's own save runs against the create route, which schedules the
 * sessions on the delivering expert's calendar by the rules an expert's own create follows.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "../booking/harness-request-doors";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { HOUR_MS, futureAt } from "../booking/harness";
import { publishEveryHour, publishOnly } from "../booking/harness-host";
import { sessionUser } from "../booking/harness-edges";
import { seedUser } from "../seed";
import {
  seedBookedOneToOne,
  seedOrgWithExpert,
  type SeededOrg,
} from "./harness-org";

vi.mock("../../../lib/payments/index", async () =>
  (
    await vi.importActual<typeof import("../booking/harness-edges")>(
      "../booking/harness-edges",
    )
  ).orderGatewayMock(),
);
vi.mock("../../../lib/api/after-safe", () => ({
  scheduleAfter: async () => undefined,
}));

import { POST as createWebinar } from "../../../app/api/bookings/webinars/crud-with-plan/route";
import { POST as createClass } from "../../../app/api/bookings/classes/crud-with-plan/route";
import { GET as listCatalog } from "../../../app/api/organizations/[orgId]/catalog/route";
import { readOrgClassTimings } from "@/lib/data/manage-timings-target";
import { ClassService } from "@/components/planner/services/events/class-service";
import { OFFERING_ADAPTERS } from "../../../components/offerings/editor/adapters";

const DOORS: Record<string, (req: NextRequest) => Promise<Response>> = {
  "/api/bookings/webinars/crud-with-plan": createWebinar,
  "/api/bookings/classes/crud-with-plan": createClass,
};

const realFetch = global.fetch;
beforeAll(() => {
  global.fetch = (async (url: string, init: RequestInit) =>
    DOORS[url](
      new NextRequest(`https://app.test${url}`, {
        method: init.method,
        body: init.body,
      }),
    )) as typeof fetch;
});
afterAll(() => {
  global.fetch = realFetch;
});

const CONTENT = {
  title: "Reading a balance sheet",
  subtitle: "For founders",
  description: "How to read a balance sheet before you raise money.",
  price: 2000,
  prerequisites: "A company of your own",
  learningOutcomes: ["Know where to start"],
  topics: ["Career"],
  targetAudience: ["First-time founders"],
  whatsIncluded: ["A worked example"],
  faqs: [{ question: "Is it recorded?", answer: "Yes, for attendees." }],
  waitlistMax: 7,
  recordingEnabled: true,
};

/** Signs `userId` in and presses Publish in the organisation's editor. */
async function publish(
  type: "webinar" | "class",
  org: SeededOrg,
  userId: string,
  values: Record<string, unknown>,
) {
  sessionUser.current = { id: userId, role: "USER" };
  const adapter = OFFERING_ADAPTERS[type];
  const parsed = adapter.schema.parse({
    ...adapter.defaults,
    ...CONTENT,
    ...values,
  });
  return adapter.save(
    { ...parsed, status: "SCHEDULED" },
    org.host.expertProfileId,
    { organizationId: org.orgId },
  );
}

/** The create route still takes a first session from other callers than the form. */
async function createDatedClass(
  org: SeededOrg,
  first: Date,
  values: Record<string, unknown>,
) {
  sessionUser.current = { id: org.ownerUserId, role: "USER" };
  const { schema, defaults } = OFFERING_ADAPTERS.class;
  return ClassService.saveClass(
    {
      status: "SCHEDULED",
      classPlan: schema.parse({ ...defaults, ...CONTENT, ...values }),
    } as never,
    org.host.expertProfileId,
    first.toISOString(),
    org.orgId,
  );
}

const readyOrg = async () => {
  const org = await seedOrgWithExpert();
  await publishEveryHour(org.host);
  return org;
};

const plansOf = (org: SeededOrg) =>
  Promise.all([
    prisma.webinarPlan.count({ where: { organizationId: org.orgId } }),
    prisma.classPlan.count({ where: { organizationId: org.orgId } }),
  ]);

const KEPT = {
  title: CONTENT.title,
  subtitle: CONTENT.subtitle,
  pricePaise: 200_000,
  prerequisites: CONTENT.prerequisites,
  learningOutcomes: CONTENT.learningOutcomes,
  targetAudience: CONTENT.targetAudience,
  whatsIncluded: CONTENT.whatsIncluded,
  waitlistMax: 7,
  recordingEnabled: true,
  visibility: "ORG_AND_PUBLIC",
  topics: [{ name: "Career" }],
  faqs: [{ question: "Is it recorded?" }],
};
const keptSelect = {
  id: true,
  title: true,
  subtitle: true,
  pricePaise: true,
  prerequisites: true,
  learningOutcomes: true,
  targetAudience: true,
  whatsIncluded: true,
  waitlistMax: true,
  recordingEnabled: true,
  visibility: true,
  topics: { select: { name: true } },
  faqs: { select: { question: true } },
} as const;
const sessionsSelect = {
  select: {
    occurrences: {
      orderBy: { startsAt: "asc" },
      select: { startsAt: true, isTentative: true, expertProfileId: true },
    },
    participants: { select: { userId: true, role: true } },
  },
} as const;

const givenSession = (org: SeededOrg) => ({
  ordinal: 1,
  startsAt: new Date(Date.now() - 48 * HOUR_MS),
  endsAt: new Date(Date.now() - 47 * HOUR_MS),
  expertProfileId: org.host.expertProfileId,
  isTentative: false,
});

describe("an organisation creates an offering its expert delivers", () => {
  it("keeps a webinar's time, topics and outcomes, seats the expert, and the catalog calls it live", async () => {
    const org = await readyOrg();
    const startsAt = futureAt(5, 10);

    await publish("webinar", org, org.ownerUserId, {
      scheduledAt: startsAt.toISOString(),
    });

    const plan = await prisma.webinarPlan.findFirstOrThrow({
      where: { organizationId: org.orgId },
      select: {
        ...keptSelect,
        webinars: { select: { status: true, appointment: sessionsSelect } },
      },
    });
    expect(plan).toMatchObject({
      ...KEPT,
      webinars: [
        {
          status: "SCHEDULED",
          appointment: {
            occurrences: [
              {
                startsAt,
                isTentative: false,
                expertProfileId: org.host.expertProfileId,
              },
            ],
            participants: [{ userId: org.host.userId, role: "EXPERT" }],
          },
        },
      ],
    });
    expect(
      await prisma.orgAuditLog.findFirst({
        where: { organizationId: org.orgId, action: "CATALOG_PLAN_CREATED" },
      }),
    ).toMatchObject({
      actorOrgMembershipId: org.ownerMembershipId,
      details: {
        planId: plan.id,
        kind: "WEBINAR",
        expertProfileId: org.host.expertProfileId,
      },
    });
    const listed = () =>
      listCatalog(new NextRequest("https://app.test/api/catalog"), {
        params: Promise.resolve({ orgId: org.orgId }),
      });
    expect(await (await listed()).json()).toMatchObject({
      webinars: [
        {
          id: plan.id,
          webinars: [{ status: "SCHEDULED" }],
          _count: { topics: 1 },
          facts: { state: "on-sale", nextAt: startsAt.toISOString() },
        },
      ],
    });

    // Once it starts, checkout sells no more places, and the list says so.
    await prisma.appointmentOccurrence.updateMany({
      where: { appointment: { webinar: { webinarPlanId: plan.id } } },
      data: {
        startsAt: new Date(Date.now() - HOUR_MS / 2),
        endsAt: new Date(Date.now() + HOUR_MS / 2),
      },
    });
    expect(await (await listed()).json()).toMatchObject({
      webinars: [{ facts: { state: "closed", groups: 1 } }],
    });
  });

  it("keeps a class's curriculum, and publishes it with no session: its times are set next", async () => {
    const org = await readyOrg();

    await publish("class", org, org.ownerUserId, {
      emailSupport: "PRIORITY",
      lateJoinUntilSession: 2,
      classContents: [
        {
          title: "Assets",
          description: "What a company owns and why.",
          sectionLabel: "Module 1",
          outcomes: ["Name each asset"],
          hoursAllotted: 1,
        },
      ],
    });

    const plan = await prisma.classPlan.findFirstOrThrow({
      where: { organizationId: org.orgId },
      select: {
        ...keptSelect,
        emailSupport: true,
        lateJoinUntilSession: true,
        classContents: {
          select: { title: true, sectionLabel: true, outcomes: true },
        },
        classes: { select: { status: true, appointment: sessionsSelect } },
      },
    });
    expect(plan).toMatchObject({
      ...KEPT,
      emailSupport: "PRIORITY",
      lateJoinUntilSession: 2,
      classContents: [
        {
          title: "Assets",
          sectionLabel: "Module 1",
          outcomes: ["Name each asset"],
        },
      ],
      classes: [{ status: "SCHEDULED" }],
    });
    expect(plan.classes[0].appointment?.occurrences ?? []).toEqual([]);

    const { id: classId } = await prisma.class.findFirstOrThrow({
      where: { classPlan: { organizationId: org.orgId } },
      select: { id: true },
    });
    const listed = () =>
      listCatalog(
        new NextRequest(
          `http://localhost/api/organizations/${org.orgId}/catalog`,
        ),
        { params: Promise.resolve({ orgId: org.orgId }) },
      );
    expect(await (await listed()).json()).toMatchObject({
      classes: [
        {
          classes: [{ id: classId, status: "SCHEDULED", sold: false }],
          facts: { state: "untimed", nextAt: null },
        },
      ],
    });
    // One session given and more to place: between batches, not finished.
    await prisma.class.update({
      where: { id: classId },
      data: {
        schedulingPeriodStartsAt: new Date(Date.now() - 72 * HOUR_MS),
        schedulingPeriodEndsAt: futureAt(30, 10),
        appointment: {
          upsert: {
            create: {
              appointmentType: "CLASS",
              occurrences: { create: givenSession(org) },
            },
            update: { occurrences: { create: givenSession(org) } },
          },
        },
      },
    });
    expect(await (await listed()).json()).toMatchObject({
      classes: [{ facts: { state: "untimed", groups: 1 } }],
    });
    // The organisation's own page plans it; another organisation's finds nothing.
    expect(await readOrgClassTimings(org.orgId, classId)).toMatchObject({
      target: {
        door: "timings",
        liveSeats: 0,
        planOwnerIds: [org.host.expertProfileId],
      },
    });
    const other = await readyOrg();
    expect(await readOrgClassTimings(other.orgId, classId)).toBeNull();
  });

  it("refuses a time the expert is booked at, and stores nothing", async () => {
    const org = await readyOrg();
    const startsAt = futureAt(5, 10);
    await seedBookedOneToOne(org.host, null, { startsAt });

    await expect(
      publish("webinar", org, org.ownerUserId, {
        scheduledAt: startsAt.toISOString(),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await plansOf(org)).toEqual([0, 0]);
  });

  it("refuses a class with a session outside the hours the expert published, naming the time", async () => {
    const org = await seedOrgWithExpert();
    const first = futureAt(3, 10);
    await publishOnly(org.host, {
      startsAt: first,
      endsAt: new Date(first.getTime() + HOUR_MS),
    });

    await expect(
      createDatedClass(org, first, {
        classContents: [
          {
            title: "Assets",
            description: "What a company owns and why.",
            hoursAllotted: 1,
          },
        ],
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: "HOST_OUTSIDE_HOURS",
      message: expect.stringMatching(
        /^Database tier expert's published hours don't cover .* 10:00 AM UTC\. Pick another time\.$/,
      ),
    });
    expect(await plansOf(org)).toEqual([0, 0]);
  });

  it("lets a manager who is the expert go outside their own hours", async () => {
    const org = await seedOrgWithExpert();
    await prisma.orgMembership.update({
      where: { id: org.memberId },
      data: { role: "MANAGER" },
    });

    await publish("webinar", org, org.host.userId, {
      scheduledAt: futureAt(5, 10).toISOString(),
    });

    expect(await plansOf(org)).toEqual([1, 0]);
  });

  it("refuses a caller who does not manage the catalog, and an expert of another organisation", async () => {
    const org = await readyOrg();
    const other = await readyOrg();
    const stranger = await seedUser();
    const scheduledAt = futureAt(5, 10).toISOString();

    for (const userId of [stranger.userId, org.host.userId]) {
      await expect(
        publish("webinar", org, userId, { scheduledAt }),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(
      publish("webinar", { ...org, host: other.host }, org.ownerUserId, {
        scheduledAt,
      }),
    ).rejects.toMatchObject({ status: 409, code: "NOT_ACTIVE_ORG_EXPERT" });
    expect(await plansOf(org)).toEqual([0, 0]);
  });
});
