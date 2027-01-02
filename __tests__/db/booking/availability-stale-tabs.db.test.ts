/**
 * A settings save made from an older copy of the expert's hours cannot replace
 * newer ones: two tabs on one weekly or custom schedule, a Profile save after
 * an Availability change, a confirm that follows a preview, and a stale weekly
 * zone after a conversion each leave the newer hours standing, and an older
 * Availability tab leaves a newer profile edit standing. A stored custom
 * date that has ended is left off the page and never makes the page stale.
 */
import { expect, it } from "vitest";
import "./harness-settings-save";
import { NextRequest } from "next/server";
import type { TExpertProfile } from "../../../types/expert";
import prisma from "../../../lib/prisma";
import {
  futureAt,
  HOUR_MS,
  seedLearner,
  seedHost,
  seedOneToOne,
  type SeededHost,
} from "./harness";
import { nextTransactionHook, sessionUser } from "./harness-edges";
import {
  getInitialFormData,
  settingsSavePayload,
} from "../../../app/dashboard/expert/[expertId]/(features)/settings/settings";
import { GET, PUT } from "../../../app/api/user/experts/[id]/route";
import { POST as convertZone } from "../../../app/api/scheduling/availability/weekly/zone/route";

/** Tuesday in Asia/Kolkata on the wire: the local day, the UTC clock time. */
const tuesday = (fromUtc: string, toUtc: string) => ({
  dayOfWeekforStartTimeInUTC: "TUESDAY",
  dayOfWeekforEndTimeInUTC: "TUESDAY",
  startsAt: `2026-01-06T${fromUtc}:00.000Z`,
  endsAt: `2026-01-06T${toUtc}:00.000Z`,
});
const MORNING = tuesday("04:30", "06:30"); // 10:00–12:00 IST
const EVENING = tuesday("12:30", "14:30"); // 18:00–20:00 IST

type Hours =
  | {
      scheduleType: "WEEKLY";
      weeklyTimezone?: string;
      availabilityWindowsWeekly: object[];
    }
  | { scheduleType: "CUSTOM"; availabilityWindowsCustom: object[] };

/** What a settings page holds once loaded: the digest of the hours it shows. */
interface Tab {
  domainId: string;
  digest: string;
}

async function seedExpert(): Promise<SeededHost & { domainId: string }> {
  const host = await seedHost();
  sessionUser.current = { id: host.userId };
  await prisma.user.update({
    where: { id: host.userId },
    data: { timezone: "Asia/Kolkata" },
  });
  const { domainId } = await prisma.expertProfile.findUniqueOrThrow({
    where: { id: host.expertProfileId },
    select: { domainId: true },
  });
  return { ...host, domainId };
}

async function loadTab(host: SeededHost & { domainId: string }): Promise<Tab> {
  const res = await GET(
    new NextRequest(
      `http://localhost/api/user/experts/${host.expertProfileId}`,
    ),
    { params: Promise.resolve({ id: host.expertProfileId }) },
  );
  expect(res.status).toBe(200);
  const { data } = (await res.json()) as {
    data: { availabilityDigest: string };
  };
  return { domainId: host.domainId, digest: data.availabilityDigest };
}

async function put(
  host: SeededHost,
  body: Record<string, unknown>,
  query = "",
) {
  const res = await PUT(
    new NextRequest(
      `http://localhost/api/user/experts/${host.expertProfileId}${query}`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
    { params: Promise.resolve({ id: host.expertProfileId }) },
  );
  return {
    status: res.status,
    body: (await res.json()) as { code?: string; index?: number },
  };
}

const profileFields = (tab: Tab) => ({
  domainId: tab.domainId,
  subDomainIds: [],
  tagIds: [],
});

/** The Availability page's save: the hours it shows, with the digest it loaded. */
const saveHours = (host: SeededHost, tab: Tab, hours: Hours, query = "") =>
  put(
    host,
    {
      availability: {
        digest: tab.digest,
        ...(hours.scheduleType === "WEEKLY"
          ? { weeklyTimezone: "Asia/Kolkata" }
          : {}),
        ...hours,
      },
    },
    query,
  );

/** The Profile page's save: a headline edit and no hours. */
const saveProfile = (host: SeededHost, tab: Tab) =>
  put(host, { ...profileFields(tab), headline: "Career coach" });

async function weeklyRows(host: SeededHost) {
  const rows = await prisma.availabilityWindowWeekly.findMany({
    where: { expertProfileId: host.expertProfileId },
    select: {
      timezone: true,
      localStartDay: true,
      localStartMinutes: true,
      localEndMinutes: true,
    },
  });
  return rows
    .map(
      (row) =>
        `${row.timezone} ${row.localStartDay} ${row.localStartMinutes}-${row.localEndMinutes}`,
    )
    .sort();
}

const convertTo = (timezone: string) =>
  convertZone(
    new NextRequest(
      "http://localhost/api/scheduling/availability/weekly/zone",
      {
        method: "POST",
        body: JSON.stringify({ timezone }),
      },
    ),
  );

const bothWeekly: Hours = {
  scheduleType: "WEEKLY",
  availabilityWindowsWeekly: [MORNING, EVENING],
};
const morningOnly: Hours = {
  scheduleType: "WEEKLY",
  availabilityWindowsWeekly: [MORNING],
};

async function expertWithBothWindows() {
  const host = await seedExpert();
  const first = await saveHours(host, await loadTab(host), bothWeekly);
  expect(first.status).toBe(200);
  return host;
}

it("a stale weekly tab cannot put back the evening hours the expert removed", async () => {
  const host = await expertWithBothWindows();
  const fresh = await loadTab(host);
  const stale = await loadTab(host);

  expect((await saveHours(host, fresh, morningOnly)).status).toBe(200);
  const second = await saveHours(host, stale, bothWeekly);

  expect(second.status).toBe(409);
  expect(second.body.code).toBe("AVAILABILITY_CHANGED");
  expect(await weeklyRows(host)).toEqual(["Asia/Kolkata TUESDAY 600-720"]);
});

it("a stale custom tab cannot put back a date the expert removed", async () => {
  const host = await seedExpert();
  const day1 = futureAt(5, 4, 30);
  const day2 = futureAt(6, 4, 30);
  const span = (start: Date) => ({
    startsAt: start.toISOString(),
    endsAt: new Date(start.getTime() + 2 * HOUR_MS).toISOString(),
  });
  const both: Hours = {
    scheduleType: "CUSTOM",
    availabilityWindowsCustom: [span(day1), span(day2)],
  };
  expect((await saveHours(host, await loadTab(host), both)).status).toBe(200);
  const fresh = await loadTab(host);
  const stale = await loadTab(host);

  const dropDay2: Hours = {
    scheduleType: "CUSTOM",
    availabilityWindowsCustom: [span(day1)],
  };
  expect((await saveHours(host, fresh, dropDay2)).status).toBe(200);
  const second = await saveHours(host, stale, both);

  expect(second.status).toBe(409);
  expect(second.body.code).toBe("AVAILABILITY_CHANGED");
  const rows = await prisma.availabilityWindowCustom.findMany({
    where: { expertProfileId: host.expertProfileId },
    select: { startsAt: true },
  });
  expect(rows.map((row) => row.startsAt.toISOString())).toEqual([
    day1.toISOString(),
  ]);
});

const twoHoursFrom = (start: Date) => ({
  startsAt: start.toISOString(),
  endsAt: new Date(start.getTime() + 2 * HOUR_MS).toISOString(),
});

/** The custom dates the Availability page is given, with the digest it sends back. */
async function loadCustomPage(host: SeededHost & { domainId: string }) {
  const res = await GET(
    new NextRequest(
      `http://localhost/api/user/experts/${host.expertProfileId}`,
    ),
    { params: Promise.resolve({ id: host.expertProfileId }) },
  );
  expect(res.status).toBe(200);
  const { data } = (await res.json()) as {
    data: {
      availabilityDigest: string;
      availabilityWindowsCustom: { startsAt: string; endsAt: string }[];
    };
  };
  return {
    tab: { domainId: host.domainId, digest: data.availabilityDigest },
    dates: data.availabilityWindowsCustom.map(({ startsAt, endsAt }) => ({
      startsAt,
      endsAt,
    })),
  };
}

/** A custom expert with one upcoming date and one that ended a week ago, still stored. */
async function expertWithAnEndedDate(upcoming: Date) {
  const host = await seedExpert();
  const first = await saveHours(host, await loadTab(host), {
    scheduleType: "CUSTOM",
    availabilityWindowsCustom: [twoHoursFrom(upcoming)],
  });
  expect(first.status).toBe(200);
  const ended = futureAt(-7, 4, 30);
  await prisma.availabilityWindowCustom.create({
    data: {
      expertProfileId: host.expertProfileId,
      startsAt: ended,
      endsAt: new Date(ended.getTime() + 2 * HOUR_MS),
    },
  });
  return { host, ended };
}

const storedCustomStarts = async (host: SeededHost) =>
  (
    await prisma.availabilityWindowCustom.findMany({
      where: { expertProfileId: host.expertProfileId },
      select: { startsAt: true },
      orderBy: { startsAt: "asc" },
    })
  ).map((row) => row.startsAt.toISOString());

it("a custom date that has ended is left off the page, and the page still saves", async () => {
  const upcoming = futureAt(5, 4, 30);
  const added = futureAt(6, 4, 30);
  const { host } = await expertWithAnEndedDate(upcoming);

  const page = await loadCustomPage(host);
  expect(page.dates).toEqual([twoHoursFrom(upcoming)]);

  const saved = await saveHours(host, page.tab, {
    scheduleType: "CUSTOM",
    availabilityWindowsCustom: [...page.dates, twoHoursFrom(added)],
  });

  expect(saved.status).toBe(200);
  expect(await storedCustomStarts(host)).toEqual([
    upcoming.toISOString(),
    added.toISOString(),
  ]);
});

it("a save drops a stored date that has ended, and still refuses a new past date", async () => {
  const upcoming = futureAt(5, 4, 30);
  const { host, ended } = await expertWithAnEndedDate(upcoming);
  const page = await loadCustomPage(host);
  const neverStored = futureAt(-3, 4, 30);

  // The stored date that ended is dropped; the refusal still counts it.
  const withNewPast = await saveHours(host, page.tab, {
    scheduleType: "CUSTOM",
    availabilityWindowsCustom: [
      twoHoursFrom(ended),
      ...page.dates,
      twoHoursFrom(neverStored),
    ],
  });
  expect(withNewPast).toEqual({
    status: 400,
    body: expect.objectContaining({ code: "PAST", index: 2 }),
  });

  const withStoredPast = await saveHours(host, page.tab, {
    scheduleType: "CUSTOM",
    availabilityWindowsCustom: [twoHoursFrom(ended), ...page.dates],
  });
  expect(withStoredPast.status).toBe(200);
  expect(await storedCustomStarts(host)).toEqual([upcoming.toISOString()]);
});

it("a stale tab is told its hours changed before any refusal about what it sends", async () => {
  const host = await expertWithBothWindows();
  const stale = await loadTab(host);
  // Another tab switches to custom hours; a booking then lands on them.
  const day = futureAt(5, 4, 30);
  const custom: Hours = {
    scheduleType: "CUSTOM",
    availabilityWindowsCustom: [
      {
        startsAt: day.toISOString(),
        endsAt: new Date(day.getTime() + 2 * HOUR_MS).toISOString(),
      },
    ],
  };
  expect((await saveHours(host, await loadTab(host), custom)).status).toBe(200);
  await seedOneToOne(
    "consultation",
    host,
    await seedLearner(),
    { startsAt: day, endsAt: new Date(day.getTime() + HOUR_MS) },
    { status: "APPROVED", isTentative: false },
  );

  const second = await saveHours(host, stale, bothWeekly);

  expect(second).toEqual({
    status: 409,
    body: expect.objectContaining({ code: "AVAILABILITY_CHANGED" }),
  });
  expect(await weeklyRows(host)).toEqual([]);
});

it("a Profile save after an Availability change leaves the hours alone", async () => {
  const host = await expertWithBothWindows();
  const profileTab = await loadTab(host);
  const availabilityTab = await loadTab(host);

  expect((await saveHours(host, availabilityTab, morningOnly)).status).toBe(
    200,
  );
  const profileSave = await saveProfile(host, profileTab);

  expect(profileSave.status).toBe(200);
  expect(await weeklyRows(host)).toEqual(["Asia/Kolkata TUESDAY 600-720"]);
  const { headline } = await prisma.expertProfile.findUniqueOrThrow({
    where: { id: host.expertProfileId },
    select: { headline: true },
  });
  expect(headline).toBe("Career coach");
});

it("an older Availability tab saves its hours and leaves a newer profile edit alone", async () => {
  const host = await expertWithBothWindows();
  const res = await GET(
    new NextRequest(
      `http://localhost/api/user/experts/${host.expertProfileId}`,
    ),
    { params: Promise.resolve({ id: host.expertProfileId }) },
  );
  const { data: loaded } = (await res.json()) as {
    data: TExpertProfile & { availabilityDigest: string };
  };
  expect((await saveProfile(host, await loadTab(host))).status).toBe(200);

  const save = await put(host, {
    ...settingsSavePayload(getInitialFormData(loaded), {
      digest: loaded.availabilityDigest,
      scheduleType: "WEEKLY",
      weeklyTimezone: "Asia/Kolkata",
      availabilityWindowsWeekly: [MORNING],
    }),
  });

  expect(save.status).toBe(200);
  expect(await weeklyRows(host)).toEqual(["Asia/Kolkata TUESDAY 600-720"]);
  expect(
    await prisma.expertProfile.findUniqueOrThrow({
      where: { id: host.expertProfileId },
      select: { headline: true },
    }),
  ).toEqual({ headline: "Career coach" });
});

it("a save confirmed after a preview is refused once another save has landed", async () => {
  const host = await expertWithBothWindows();
  const previewing = await loadTab(host);
  const other = await loadTab(host);

  const preview = await saveHours(
    host,
    previewing,
    morningOnly,
    "?preview=availability",
  );
  expect(preview.status).toBe(200);
  expect(
    (
      await saveHours(host, other, {
        scheduleType: "WEEKLY",
        availabilityWindowsWeekly: [EVENING],
      })
    ).status,
  ).toBe(200);

  const confirmed = await saveHours(host, previewing, morningOnly);
  expect(confirmed.status).toBe(409);
  expect(confirmed.body.code).toBe("AVAILABILITY_CHANGED");
  const previewAgain = await saveHours(
    host,
    previewing,
    morningOnly,
    "?preview=availability",
  );
  expect(previewAgain.body.code).toBe("AVAILABILITY_CHANGED");
  expect(await weeklyRows(host)).toEqual(["Asia/Kolkata TUESDAY 1080-1200"]);
});

it("a stale Availability tab cannot undo a time-zone conversion", async () => {
  const host = await expertWithBothWindows();
  const stale = await loadTab(host);

  await prisma.user.update({
    where: { id: host.userId },
    data: { timezone: "Europe/London" },
  });
  const converted = await convertTo("Europe/London");
  expect(converted.status).toBe(200);

  const second = await saveHours(host, stale, bothWeekly);

  expect(second.status).toBe(409);
  expect(second.body.code).toBe("AVAILABILITY_CHANGED");
  expect(await weeklyRows(host)).toEqual([
    "Europe/London TUESDAY 1080-1200",
    "Europe/London TUESDAY 600-720",
  ]);
});

it("a conversion refuses when the profile zone changes after its first read", async () => {
  const host = await expertWithBothWindows();
  await prisma.user.update({
    where: { id: host.userId },
    data: { timezone: "Europe/London" },
  });
  nextTransactionHook.current = async () => {
    await prisma.user.update({
      where: { id: host.userId },
      data: { timezone: "America/New_York" },
    });
  };

  const converted = await convertTo("Europe/London");

  expect(converted.status).toBe(409);
  expect(((await converted.json()) as { code?: string }).code).toBe(
    "ZONE_NOT_PROFILE_ZONE",
  );
  expect(await weeklyRows(host)).toEqual([
    "Asia/Kolkata TUESDAY 1080-1200",
    "Asia/Kolkata TUESDAY 600-720",
  ]);
});

it("an hours save then a conversion: the conversion moves the saved hours", async () => {
  const host = await expertWithBothWindows();
  expect((await saveHours(host, await loadTab(host), morningOnly)).status).toBe(
    200,
  );
  await prisma.user.update({
    where: { id: host.userId },
    data: { timezone: "Europe/London" },
  });

  expect((await convertTo("Europe/London")).status).toBe(200);
  expect(await weeklyRows(host)).toEqual(["Europe/London TUESDAY 600-720"]);
});
