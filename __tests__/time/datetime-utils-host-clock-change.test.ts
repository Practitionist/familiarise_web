/**
 * @vitest-environment node
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  convertTimezoneToUtc,
  convertTimezoneToUtcWithOvernight,
  convertUtcToTimezone,
} from "@/utils/dateTimeUtils";

const HOST_ZONE = process.env.TZ;

afterEach(() => {
  if (HOST_ZONE === undefined) delete process.env.TZ;
  else process.env.TZ = HOST_ZONE;
});

/** 02:30 on 8 March 2026 does not exist on a Los Angeles clock. */
describe("a time the host's own clock skips", () => {
  for (const host of ["UTC", "America/Los_Angeles", "Asia/Kolkata"]) {
    it(`means the expert's 02:30 on a ${host} host`, () => {
      process.env.TZ = host;
      expect(convertTimezoneToUtc("02:30", "2026-03-08", "Asia/Kolkata")).toBe(
        "2026-03-07T21:00:00.000Z",
      );
      expect(
        convertTimezoneToUtcWithOvernight(
          "02:30",
          "2026-03-07",
          "Asia/Kolkata",
          true,
          "23:00",
        ),
      ).toBe("2026-03-07T21:00:00.000Z");
      expect(
        convertUtcToTimezone("2026-03-07T21:00:00.000Z", "Asia/Kolkata"),
      ).toBe("02:30");
    });
  }

  it("still answers a failed conversion with an empty string", () => {
    expect(convertTimezoneToUtc("25:00", "2026-03-08", "UTC")).toBe("");
    expect(convertTimezoneToUtc("09:00", "not-a-date", "UTC")).toBe("");
    expect(convertTimezoneToUtc("09:00", "2026-03-08", "Mars/Base")).toBe("");
  });
});
