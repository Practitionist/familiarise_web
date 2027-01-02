/** A clock time on an organisation's page names its zone; a day alone does not. */
import { expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import { ZonedDay } from "@/app/dashboard/organization/[orgId]/billing/ZonedDay";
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
