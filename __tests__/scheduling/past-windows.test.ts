/**
 * @vitest-environment node
 */

import { describe, expect, it } from "vitest";
import {
  dropUnchangedPastWindows,
  hasCustomWindowEnded,
  liveCustomWindowWhere,
} from "@/lib/scheduling/past-windows";

const now = new Date("2026-09-25T12:00:00.000Z");
const at = (iso: string) => new Date(iso);

describe("hasCustomWindowEnded", () => {
  it("is true once the end instant is at or before now", () => {
    expect(
      hasCustomWindowEnded({ endsAt: at("2026-09-25T11:59:59.999Z") }, now),
    ).toBe(true);
    expect(hasCustomWindowEnded({ endsAt: new Date(now.getTime()) }, now)).toBe(
      true,
    );
  });

  it("is false while the window is still running or yet to start", () => {
    expect(
      hasCustomWindowEnded({ endsAt: at("2026-09-25T12:00:00.001Z") }, now),
    ).toBe(false);
    expect(
      hasCustomWindowEnded({ endsAt: at("2026-10-01T09:00:00.000Z") }, now),
    ).toBe(false);
  });
});

describe("liveCustomWindowWhere", () => {
  it("filters to custom windows that end after the instant it is given", () => {
    expect(liveCustomWindowWhere(now)).toEqual({ endsAt: { gt: now } });
  });

  it("keeps exactly the windows the instant form says have not ended", () => {
    const { gt } = liveCustomWindowWhere(now).endsAt;
    const rows = [
      { endsAt: at("2026-09-20T11:00:00.000Z") },
      { endsAt: new Date(now.getTime()) },
      { endsAt: at("2026-09-25T12:00:00.001Z") },
      { endsAt: at("2026-09-30T11:00:00.000Z") },
    ];
    expect(rows.filter((row) => row.endsAt.getTime() > gt.getTime())).toEqual(
      rows.filter((row) => !hasCustomWindowEnded(row, now)),
    );
  });
});

describe("dropUnchangedPastWindows", () => {
  const ended = {
    startsAt: at("2026-09-20T10:00:00.000Z"),
    endsAt: at("2026-09-20T11:00:00.000Z"),
  };
  const endingNow = {
    startsAt: at("2026-09-25T11:00:00.000Z"),
    endsAt: new Date(now.getTime()),
  };
  const upcoming = {
    startsAt: at("2026-09-30T10:00:00.000Z"),
    endsAt: at("2026-09-30T11:00:00.000Z"),
  };

  it("drops a stored window that ended, including one that ends exactly now", () => {
    expect(
      dropUnchangedPastWindows(
        [ended, endingNow, upcoming],
        [ended, endingNow],
        now,
      ),
    ).toEqual([upcoming]);
  });

  it("keeps a new window that has already ended, so the validator refuses it", () => {
    expect(dropUnchangedPastWindows([ended, upcoming], [], now)).toEqual([
      ended,
      upcoming,
    ]);
  });
});
