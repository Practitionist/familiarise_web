/**
 * Three screens that print a start and an end outside the session lists: the
 * Next up card, the refused custom date in Settings and the onboarding Review
 * step. Each says which clock and which day the range ends on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useParams: () => ({}),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/hooks/scheduling/useLazyJoinMeeting", () => ({
  useLazyJoinMeeting: () => vi.fn(),
}));
vi.mock("@/hooks/useTimezone", () => ({
  useTimezone: () => ({ timezone: "America/New_York", isLoading: false }),
}));

import { customWindowRefusalMessage } from "@/app/dashboard/consultant/[consultantId]/(features)/settings/settings";
import ConsultantReviewForm from "@/app/form/onboarding/components/ConsultantReviewForm";
import { NextUpHero } from "@/components/appointments/NextUpHero";
import type { AppointmentActionAdapter } from "@/lib/appointments/adapter";
import { mapConsultantAppointments } from "@/lib/appointments/map-consultant";
import { ApiResponseError } from "@/lib/fetch-helpers";
import type { TAppointment } from "@/types/appointment";

const NEW_YORK = "America/New_York";
const NOW = new Date("2026-12-20T12:00:00Z");

/** One real hour across midnight, across the repeated hour, and on a plain day. */
const OVERNIGHT = ["2026-12-21T04:30:00.000Z", "2026-12-21T05:30:00.000Z"];
const REPEATED = ["2027-11-07T05:30:00.000Z", "2027-11-07T06:30:00.000Z"];
const PLAIN = ["2026-12-21T15:00:00.000Z", "2026-12-21T16:00:00.000Z"];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the Next up card", () => {
  const adapter: AppointmentActionAdapter = {
    role: "consultant",
    detailHref: () => null,
    primaryAction: () => ({ kind: "view", label: "View" }),
    overflowItems: () => [],
    renderDialogs: () => null,
  };

  const cardText = ([startsAt, endsAt]: string[], own = true) => {
    const appointment = {
      id: "appt_1",
      appointmentType: "CONSULTATION",
      payments: [],
      participants: [],
      occurrences: [
        {
          id: "occ_1",
          startsAt: new Date(startsAt),
          endsAt: new Date(endsAt),
          isTentative: false,
          completionStatus: "SCHEDULED",
        },
      ],
      consultation: {
        status: "APPROVED",
        consultationPlan: { title: "Career chat" },
        requestedBy: { user: { name: "Priya Nair", image: null } },
      },
    } as unknown as TAppointment;
    const [vm] = mapConsultantAppointments(
      { appointments: [appointment], consultantId: "cp_1" },
      NOW,
    );
    const { container } = render(
      <NextUpHero
        vm={vm}
        adapter={adapter}
        viewerZone={{ zone: NEW_YORK, own }}
        stats={[]}
      />,
    );
    return container.textContent;
  };

  it("dates the end of a session that runs past midnight", () => {
    expect(cardText(OVERNIGHT)).toContain(
      "Sun, 20 Dec · 11:30 PM – 12:30 AM (Mon 21 Dec)",
    );
  });

  it("tells the two 1:30s of the repeated hour apart", () => {
    expect(cardText(REPEATED)).toContain(
      "Sun, 7 Nov · 1:30 AM EDT – 1:30 AM EST",
    );
  });

  it("keeps a plain session short, and names the zone once when it is not the viewer's own", () => {
    expect(cardText(PLAIN)).toMatch(/Mon, 21 Dec · 10:00 AM – 11:00 AM(?! E)/);
    cleanup();
    expect(cardText(PLAIN, false)).toMatch(
      /Mon, 21 Dec · 10:00 AM – 11:00 AM EST(?! E)/,
    );
  });
});

describe("the refused custom date in Settings", () => {
  const sentence = ([startsAt, endsAt]: string[]) =>
    customWindowRefusalMessage(
      new ApiResponseError("Windows 1 and 2 overlap", {
        status: 400,
        code: "OVERLAP",
        fromServerBody: true,
        body: { error: "Windows 1 and 2 overlap", code: "OVERLAP", index: 0 },
      }),
      [{ startsAt, endsAt }],
      NEW_YORK,
    );

  it("dates an end past midnight and names both clocks of the repeated hour, in the editor's 24-hour time", () => {
    expect(sentence(OVERNIGHT)).toBe(
      "Sunday, December 20, 23:30 to 00:30 (Mon 21 Dec) overlaps another time on your list.",
    );
    expect(sentence(REPEATED)).toBe(
      "Sunday, November 7, 01:30 EDT to 01:30 EST overlaps another time on your list.",
    );
    expect(sentence(PLAIN)).toBe(
      "Monday, December 21, 10:00 to 11:00 overlaps another time on your list.",
    );
  });
});

describe("the onboarding Review step's custom dates", () => {
  const rowText = ([startsAt, endsAt]: string[], day: string) => {
    render(
      <ConsultantReviewForm
        onSubmit={() => undefined}
        onBack={() => undefined}
        formData={{
          timezone: NEW_YORK,
          scheduleType: "CUSTOM",
          customSlots: [{ startsAt, endsAt }],
        }}
      />,
    );
    return screen.queryByText(day)?.parentElement?.textContent;
  };

  it("keeps a window over the repeated hour, which lasts an hour though both ends read 1:30", () => {
    expect(rowText(REPEATED, "Sunday, November 7, 2027")).toBe(
      "Sunday, November 7, 2027 1:30 AM EDT to 1:30 AM EST",
    );
  });

  it("dates an end past midnight", () => {
    expect(rowText(OVERNIGHT, "Sunday, December 20, 2026")).toBe(
      "Sunday, December 20, 2026 11:30 PM to 12:30 AM (Mon 21 Dec)",
    );
  });

  it("keeps a whole day, midnight to midnight", () => {
    expect(
      rowText(
        ["2026-12-21T05:00:00.000Z", "2026-12-22T05:00:00.000Z"],
        "Monday, December 21, 2026",
      ),
    ).toBe("Monday, December 21, 2026 12:00 AM to 12:00 AM (Tue 22 Dec)");
  });

  it("still leaves out a window with no length", () => {
    expect(
      rowText([PLAIN[0], PLAIN[0]], "Monday, December 21, 2026"),
    ).toBeUndefined();
  });
});
