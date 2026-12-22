/**
 * The owner's profile read as the Availability page receives it, and the JSON
 * response shape the settings form's fetches read.
 */
import { consultantPublicApiSchema } from "@/lib/data/consultant-public";
import type { TConsultantProfile } from "@/types/consultant";

const DOMAIN = "6f1d8a52-3b8e-4c34-9a55-0b6f3d1c2e10";

/**
 * The owner GET's `data` as the browser receives it (JSON, dates as strings):
 * an Asia/Kolkata expert with one weekly window on Tuesday, `window` being its
 * local start and end minutes.
 */
export function ownerRead(
  digest: string,
  window: { start: number; end: number },
): TConsultantProfile {
  const row = {
    id: "cp-1",
    userId: "u-1",
    domainId: DOMAIN,
    description: "Coach",
    experience: 5,
    scheduleType: "WEEKLY",
    domain: { id: DOMAIN, name: "Careers" },
    subDomains: [],
    tags: [],
    user: { id: "u-1", timezone: "Asia/Kolkata", linkedinUrl: null },
    availabilityWindowsWeekly: [
      {
        id: "w-1",
        expertProfileId: "cp-1",
        timezone: "Asia/Kolkata",
        localStartDay: "TUESDAY",
        localEndDay: "TUESDAY",
        localStartMinutes: window.start,
        localEndMinutes: window.end,
        startDay: "TUESDAY",
        endDay: "TUESDAY",
        startTimeUtc: window.start - 330,
        endTimeUtc: window.end - 330,
        utcOffsetMinutes: 330,
      },
    ],
    availabilityWindowsCustom: [],
    availabilityDigest: digest,
  };
  return JSON.parse(JSON.stringify(consultantPublicApiSchema.parse(row)));
}

/** The same profile on custom dates, holding the given windows, with the account in `accountZone`. */
export function ownerReadCustom(
  digest: string,
  windows: { startsAt: string; endsAt: string }[],
  accountZone = "Asia/Kolkata",
): TConsultantProfile {
  const weekly = ownerRead(digest, { start: 600, end: 720 });
  return {
    ...weekly,
    user: { ...weekly.user, timezone: accountZone },
    scheduleType: "CUSTOM",
    availabilityWindowsWeekly: [],
    availabilityWindowsCustom: JSON.parse(
      JSON.stringify(
        windows.map((window, index) => ({
          id: `c-${index + 1}`,
          expertProfileId: "cp-1",
          ...window,
        })),
      ),
    ),
  };
}

/** The parts of a fetch Response the settings form reads; jsdom has no Response. */
export const jsonResponse = (status: number, body: unknown) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ "Content-Type": "application/json" }),
    json: async () => body,
  }) as unknown as Response;
