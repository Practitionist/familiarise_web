/**
 * Calendar-day fields (date of birth, work and certification dates, PO dates)
 * hold the day as UTC midnight, so they render from UTC components in every
 * viewer's zone. The two instants below land on different local days in any
 * zone east or west of UTC, so a local-zone reader fails here wherever it runs.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

import { CertificationsSection } from "@/app/form/onboarding/components/experience/CertificationsSection";
import { WorkExperienceSection } from "@/app/form/onboarding/components/experience/WorkExperienceSection";
import {
  calendarYear,
  formatCalendarDay,
  isPastCalendarDay,
} from "@/utils/calendar-day";

const LATE_UTC = new Date("2020-01-31T20:00:00.000Z"); // 1 February in IST
const EARLY_UTC = new Date("2020-02-01T03:00:00.000Z"); // 31 January in Los Angeles

afterEach(() => vi.useRealTimers());

describe("calendar-day readers", () => {
  it("name the stored UTC day in every viewer zone", () => {
    const opts = { day: "2-digit", month: "short", year: "numeric" } as const;
    expect(formatCalendarDay(LATE_UTC, "en-IN", opts)).toBe("31 Jan 2020");
    expect(formatCalendarDay(EARLY_UTC.toISOString(), "en-IN", opts)).toBe(
      "01 Feb 2020",
    );
    expect(calendarYear(new Date("2019-12-31T20:00:00.000Z"))).toBe(2019);
    expect(calendarYear("2020-01-01T03:00:00.000Z")).toBe(2020);
  });

  it("keep a day current through the whole of that day in India", () => {
    const lastDay = new Date("2026-12-31T00:00:00.000Z");
    expect(
      isPastCalendarDay(lastDay, new Date("2026-12-31T12:00:00.000Z")),
    ).toBe(false);
    expect(
      isPastCalendarDay(lastDay, new Date("2026-12-31T20:00:00.000Z")),
    ).toBe(true);
  });

  it("shows a certification as valid on its last day, with its UTC months", () => {
    vi.useFakeTimers({ now: new Date("2026-12-31T12:00:00.000Z") });
    render(
      <CertificationsSection
        certifications={[
          {
            id: "c1",
            name: "Cert",
            issuingOrganization: "Board",
            issueDate: LATE_UTC,
            expiryDate: new Date("2026-12-31T00:00:00.000Z"),
          },
        ]}
        onUpdate={() => {}}
      />,
    );
    expect(screen.queryByText("Expired")).toBeNull();
    expect(screen.getByText(/Issued Jan 2020 · Expires Dec 2026/)).toBeTruthy();
  });

  it("shows a work period in its UTC months", () => {
    render(
      <WorkExperienceSection
        experiences={[
          {
            id: "w1",
            title: "Engineer",
            company: "Acme",
            startDate: LATE_UTC,
            endDate: EARLY_UTC,
            isCurrent: false,
          },
        ]}
        onUpdate={() => {}}
      />,
    );
    expect(screen.getByText("Jan 2020 - Feb 2020")).toBeTruthy();
  });
});
