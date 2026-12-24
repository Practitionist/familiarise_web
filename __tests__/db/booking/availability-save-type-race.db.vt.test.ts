/**
 * An availability save replaces the rows of the schedule type it read before
 * its transaction. A switch that commits in between must make that save refuse,
 * so the switched hours survive.
 */
import { expect, it } from "vitest";
import "./harness-settings-save.vt";
import { NextRequest } from "next/server";
import prisma from "../../../lib/prisma";
import { futureAt, HOUR_MS, seedHost } from "./harness";
import { nextTransactionHook, sessionUser } from "./harness-edges.vt";
import { GET, PUT } from "../../../app/api/user/consultants/[id]/route";

/** The digest the settings page loads with the hours it shows. */
async function loadedDigest(consultantProfileId: string): Promise<string> {
  const res = await GET(
    new NextRequest(
      `http://localhost/api/user/consultants/${consultantProfileId}`,
    ),
    { params: Promise.resolve({ id: consultantProfileId }) },
  );
  const { data } = (await res.json()) as {
    data: { availabilityDigest: string };
  };
  return data.availabilityDigest;
}

async function save(
  consultantProfileId: string,
  domainId: string,
  hours:
    | { scheduleType: "WEEKLY"; availabilityWindowsWeekly: object[] }
    | { scheduleType: "CUSTOM"; availabilityWindowsCustom: object[] },
  digest: string,
) {
  const res = await PUT(
    new NextRequest(
      `http://localhost/api/user/consultants/${consultantProfileId}`,
      {
        method: "PUT",
        body: JSON.stringify({
          domainId,
          subDomainIds: [],
          tagIds: [],
          availability: {
            digest,
            ...(hours.scheduleType === "WEEKLY"
              ? { weeklyTimezone: "Asia/Kolkata" }
              : {}),
            ...hours,
          },
        }),
      },
    ),
    { params: Promise.resolve({ id: consultantProfileId }) },
  );
  return { status: res.status, body: (await res.json()) as { code?: string } };
}

it("refuses a Weekly save whose type read predates a committed switch to Custom", async () => {
  const host = await seedHost();
  sessionUser.current = { id: host.userId };
  const { domainId } = await prisma.expertProfile.findUniqueOrThrow({
    where: { id: host.expertProfileId },
    select: { domainId: true },
  });
  const customStart = futureAt(5, 9);
  const switchToCustom = {
    scheduleType: "CUSTOM" as const,
    availabilityWindowsCustom: [
      {
        startsAt: customStart.toISOString(),
        endsAt: new Date(customStart.getTime() + 2 * HOUR_MS).toISOString(),
      },
    ],
  };
  const digest = await loadedDigest(host.expertProfileId);
  nextTransactionHook.current = async () => {
    const switched = await save(
      host.expertProfileId,
      domainId,
      switchToCustom,
      await loadedDigest(host.expertProfileId),
    );
    expect(switched.status).toBe(200);
  };

  const weekly = await save(
    host.expertProfileId,
    domainId,
    {
      scheduleType: "WEEKLY",
      availabilityWindowsWeekly: [
        {
          dayOfWeekforStartTimeInUTC: "MONDAY",
          dayOfWeekforEndTimeInUTC: "MONDAY",
          startsAt: "2026-01-05T04:30:00.000Z",
          endsAt: "2026-01-05T06:30:00.000Z",
        },
      ],
    },
    digest,
  );

  expect(weekly).toEqual({
    status: 409,
    body: expect.objectContaining({ code: "SCHEDULE_SWITCH_CONFLICT" }),
  });
  const profile = await prisma.expertProfile.findUniqueOrThrow({
    where: { id: host.expertProfileId },
    select: {
      scheduleType: true,
      _count: {
        select: {
          availabilityWindowsWeekly: true,
          availabilityWindowsCustom: true,
        },
      },
    },
  });
  expect(profile).toEqual({
    scheduleType: "CUSTOM",
    _count: { availabilityWindowsWeekly: 0, availabilityWindowsCustom: 1 },
  });
});
