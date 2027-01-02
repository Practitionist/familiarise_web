/** A clock time on an organisation's page names its zone; a day alone does not. */
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { ZonedDay } from "@/app/dashboard/organization/[orgId]/billing/ZonedDay";
import { formatZonedDateTime } from "@/lib/time/display";
import { DisplayZoneProvider } from "@/lib/time/zoned-format";

const shown = (withTime: boolean) =>
  renderToStaticMarkup(
    <DisplayZoneProvider zone="Asia/Kolkata">
      <ZonedDay at="2027-01-14T05:30:00Z" withTime={withTime} />
    </DisplayZoneProvider>,
  );

it("says IST beside the time, and only there", () => {
  expect(shown(true)).toBe("14 January 2027, 11:00 AM IST");
  expect(shown(false)).toBe("14 January 2027");
});

it("names the zone once, also for a time the clocks repeat that night", () => {
  const at = (iso: string) =>
    formatZonedDateTime(new Date(iso), "America/New_York");
  expect(at("2027-11-07T05:30:00Z")).toBe("Sun, 7 Nov, 1:30 am EDT");
  expect(at("2027-11-07T06:30:00Z")).toBe("Sun, 7 Nov, 1:30 am EST");
  expect(at("2027-11-07T15:00:00Z")).toBe("Sun, 7 Nov, 10:00 am EST");
});
