/**
 * @vitest-environment node
 */

/**
 * An announcement's state comes from one function over its active flag and
 * two dates. The list filter and the public banner read use the `where` beside
 * it, which must pick exactly the rows the function names.
 */

import { describe, expect, it } from "vitest";
import type { Prisma } from "@prisma/client";

import {
  changeConfirm,
  createAnnouncementBody,
  draftProblem,
  NEW_ANNOUNCEMENT_DRAFT,
  updateAnnouncementBody,
} from "@/lib/announcements/announcement-draft";
import {
  ANNOUNCEMENT_STATES,
  announcementState,
  announcementStateWhere,
  type AnnouncementWindow,
} from "@/lib/announcements/announcement-state";
import {
  CreateAnnouncementSchema,
  UpdateAnnouncementSchema,
} from "@/schemas/announcements";

const NOW = new Date("2026-12-11T10:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
const HOUR = 3_600_000;

const row = (
  isActive: boolean,
  startDate: Date | null,
  endDate: Date | null,
): AnnouncementWindow => ({ isActive, startDate, endDate });

describe("announcementState", () => {
  it.each([
    ["active with no dates", row(true, null, null), "live"],
    ["active, started, no end", row(true, at(-HOUR), null), "live"],
    ["active, no start, ends later", row(true, null, at(HOUR)), "live"],
    ["active inside its window", row(true, at(-HOUR), at(HOUR)), "live"],
    ["active before its start", row(true, at(HOUR), null), "scheduled"],
    [
      "active before its window",
      row(true, at(HOUR), at(2 * HOUR)),
      "scheduled",
    ],
    ["inactive with no dates", row(false, null, null), "draft"],
    ["inactive before its start", row(false, at(HOUR), null), "draft"],
    ["inactive inside its window", row(false, at(-HOUR), at(HOUR)), "draft"],
    ["active past its end", row(true, at(-2 * HOUR), at(-HOUR)), "ended"],
    ["inactive past its end", row(false, null, at(-HOUR)), "ended"],
  ] as const)("%s is %s", (_name, announcement, state) => {
    expect(announcementState(announcement, NOW)).toBe(state);
  });

  it("is live at the very instant it starts and scheduled a millisecond before", () => {
    expect(announcementState(row(true, at(0), null), NOW)).toBe("live");
    expect(announcementState(row(true, at(1), null), NOW)).toBe("scheduled");
  });

  it("is live at the very instant it ends and ended a millisecond after", () => {
    expect(announcementState(row(true, null, at(0)), NOW)).toBe("live");
    expect(announcementState(row(true, null, at(-1)), NOW)).toBe("ended");
  });

  it("reads dates given as ISO strings, as the list sends them", () => {
    expect(
      announcementState(
        { isActive: true, startDate: at(HOUR).toISOString(), endDate: null },
        NOW,
      ),
    ).toBe("scheduled");
  });
});

/** Evaluates the small part of a Prisma `where` the announcement filters use. */
function matches(
  where: Prisma.AnnouncementWhereInput,
  announcement: AnnouncementWindow,
): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") {
      return (condition as Prisma.AnnouncementWhereInput[]).some((branch) =>
        matches(branch, announcement),
      );
    }
    const value = announcement[key as keyof AnnouncementWindow];
    if (condition === null || typeof condition !== "object") {
      return value === condition;
    }
    if (condition instanceof Date) {
      return value instanceof Date && value.getTime() === condition.getTime();
    }
    const time = value instanceof Date ? value.getTime() : null;
    const bound = condition as Record<string, Date>;
    if (time === null) return false;
    return Object.entries(bound).every(([op, limit]) => {
      const edge = limit.getTime();
      if (op === "lt") return time < edge;
      if (op === "lte") return time <= edge;
      if (op === "gt") return time > edge;
      if (op === "gte") return time >= edge;
      throw new Error(`unhandled operator ${op}`);
    });
  });
}

describe("announcementStateWhere", () => {
  const instants = [null, at(-HOUR), at(-1), at(0), at(1), at(HOUR)];
  const grid = [true, false].flatMap((isActive) =>
    instants.flatMap((startDate) =>
      instants.map((endDate) => row(isActive, startDate, endDate)),
    ),
  );

  it("puts every row in exactly the state the function names", () => {
    expect(grid).toHaveLength(72);
    for (const announcement of grid) {
      const picked = ANNOUNCEMENT_STATES.filter((state) =>
        matches(announcementStateWhere(state, NOW), announcement),
      );
      expect({ announcement, picked }).toEqual({
        announcement,
        picked: [announcementState(announcement, NOW)],
      });
    }
  });

  it("keeps the public banner's read: active, started and not yet ended", () => {
    expect(announcementStateWhere("live", NOW)).toEqual({
      isActive: true,
      OR: [
        { startDate: null, endDate: null },
        { startDate: { lte: NOW }, endDate: null },
        { startDate: null, endDate: { gte: NOW } },
        { startDate: { lte: NOW }, endDate: { gte: NOW } },
      ],
    });
  });
});

describe("end after start", () => {
  const start = "2026-12-12T04:30:00.000Z";
  const base = { title: "Diwali hours", content: "Closed on Friday" };

  it("is refused on create when the end is at or before the start", () => {
    for (const endDate of [start, "2026-12-12T04:00:00.000Z"]) {
      const parsed = CreateAnnouncementSchema.safeParse({
        ...base,
        startDate: start,
        endDate,
      });
      expect(parsed.success).toBe(false);
    }
    expect(
      CreateAnnouncementSchema.safeParse({
        ...base,
        startDate: start,
        endDate: "2026-12-12T04:30:00.001Z",
      }).success,
    ).toBe(true);
  });

  it("is refused on an edit that sends both ends the wrong way round", () => {
    expect(
      UpdateAnnouncementSchema.safeParse({
        startDate: start,
        endDate: "2026-12-12T04:00:00.000Z",
      }).success,
    ).toBe(false);
    expect(
      UpdateAnnouncementSchema.safeParse({ startDate: start, endDate: null })
        .success,
    ).toBe(true);
  });

  it("is said in the form before anything is sent", () => {
    expect(
      draftProblem({
        ...NEW_ANNOUNCEMENT_DRAFT,
        startWall: "2026-12-12T10:00",
        endWall: "2026-12-12T09:00",
      }),
    ).toBe("The end time must be after the start time.");
    expect(
      draftProblem({
        ...NEW_ANNOUNCEMENT_DRAFT,
        startWall: "2026-12-12T10:00",
        endWall: "2026-12-12T10:01",
      }),
    ).toBeNull();
  });
});

describe("the bodies the form sends", () => {
  const draft = {
    ...NEW_ANNOUNCEMENT_DRAFT,
    title: "Diwali hours",
    content: "Closed on Friday",
    // India wall times: 10:00 IST is 04:30 UTC.
    startWall: "2026-12-12T10:00",
    endWall: "2026-12-13T18:30",
  };

  it("sends start and end as the instants the India wall times name", () => {
    const body = createAnnouncementBody(draft, false);
    expect(body).toMatchObject({
      startDate: "2026-12-12T04:30:00.000Z",
      endDate: "2026-12-13T13:00:00.000Z",
      postToInbox: false,
    });
    expect(CreateAnnouncementSchema.safeParse(body).success).toBe(true);
    expect(updateAnnouncementBody(draft)).toMatchObject({
      startDate: "2026-12-12T04:30:00.000Z",
      endDate: "2026-12-13T13:00:00.000Z",
    });
    expect(
      UpdateAnnouncementSchema.safeParse(updateAnnouncementBody(draft)).success,
    ).toBe(true);
  });

  it("leaves an unset date out of a create and clears it with null on an edit", () => {
    const undated = { ...draft, startWall: "", endWall: "" };
    const created = createAnnouncementBody(undated, false);
    expect("startDate" in created).toBe(false);
    expect("endDate" in created).toBe(false);
    expect(CreateAnnouncementSchema.safeParse(created).success).toBe(true);
    expect(updateAnnouncementBody(undated)).toMatchObject({
      startDate: null,
      endDate: null,
    });
  });
});

describe("changeConfirm", () => {
  const live = row(true, null, null);

  it("asks before a live banner comes off the site", () => {
    expect(
      changeConfirm(live, { ...live, isActive: false }, NOW),
    ).toMatchObject({
      title: "Remove this banner for everyone now?",
      tone: "destructive",
    });
    // Moving its start into the future takes it off the site as well.
    expect(changeConfirm(live, row(true, at(HOUR), null), NOW)?.title).toBe(
      "Remove this banner for everyone now?",
    );
  });

  it("asks before a banner goes on everyone's screen", () => {
    const draft = row(false, null, null);
    expect(changeConfirm(draft, { ...draft, isActive: true }, NOW)?.title).toBe(
      "Show this banner to everyone now?",
    );
    // A new announcement created active is shown at once.
    expect(changeConfirm(null, live, NOW)?.title).toBe(
      "Show this banner to everyone now?",
    );
  });

  it("asks before a newly activated banner is scheduled, naming when it starts", () => {
    const ask = changeConfirm(
      row(false, at(HOUR), null),
      row(true, at(HOUR), null),
      NOW,
    );
    expect(ask?.title).toBe("Schedule this banner for everyone?");
    expect(ask?.description).toContain("11 Dec 2026, 4:30 pm IST");
  });

  it("asks nothing when the change shows or hides nothing", () => {
    // Text edited on a live banner.
    expect(changeConfirm(live, live, NOW)).toBeNull();
    // A scheduled banner deactivated before it ever showed.
    const scheduled = row(true, at(HOUR), null);
    expect(
      changeConfirm(scheduled, { ...scheduled, isActive: false }, NOW),
    ).toBeNull();
    // A draft saved as a draft.
    expect(changeConfirm(null, row(false, null, null), NOW)).toBeNull();
  });
});
