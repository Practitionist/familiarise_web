import { TConsultantProfile } from "@/types/consultant";
import { convertUtcToTimezone, sortSlotsByTime } from "@/utils/dateTimeUtils";
import { minutesToTimeString } from "@/utils/scheduling-engine/slotTimeUtils";
import { hasWeeklyRowLocalColumns } from "@/utils/schedule/weekly-projection";
import { isValidTimeRange } from "@/utils/scheduling-engine/interval-validation";
import type { SlotsType } from "@/utils/schedule/types";
import { z } from "zod";
import { ApiResponseError, requireJsonResponse } from "@/lib/fetch-helpers";
import type { ConsultantSettingsSave } from "@/schemas/consultant-settings";
import type { formatSlotsForApi } from "@/utils/schedule/formatting";
import {
  BookingMode,
  DayOfWeek,
  ScheduleType,
  OfferingFormat,
} from "@prisma/client";

export interface FormData {
  description: string;
  experience: number;
  scheduleType: ScheduleType;
  domainId: string;
  subDomainIds: string[];
  tagIds: string[];
  // New fields
  headline: string;
  websiteUrl: string;
  twitterUrl: string;
  githubUrl: string;
  linkedinUrl: string; // Stored on User model, not ConsultantProfile
  videoIntroUrl: string;
  languages: string[];
  toolsAndTechnologies: string[];
  mentoringStyle: string;
  offeringFormats: OfferingFormat[];
}

export interface Domain {
  id: string;
  name: string;
}

export interface SubDomain {
  id: string;
  name: string;
  domainId: string;
}

export interface Tag {
  id: string;
  name: string;
  domainId: string;
}

export const DAYS_OF_WEEK: DayOfWeek[] = [
  DayOfWeek.MONDAY,
  DayOfWeek.TUESDAY,
  DayOfWeek.WEDNESDAY,
  DayOfWeek.THURSDAY,
  DayOfWeek.FRIDAY,
  DayOfWeek.SATURDAY,
  DayOfWeek.SUNDAY,
];

/** Extracts editable form fields from a consultant profile into initial form state. */
export const getInitialFormData = (
  consultant: TConsultantProfile,
): FormData => ({
  description: consultant?.description ?? "",
  experience: consultant?.experience ?? 0,
  scheduleType: consultant?.scheduleType ?? ScheduleType.WEEKLY,
  domainId: consultant?.domain?.id ?? "",
  subDomainIds: consultant?.subDomains?.map((sd) => sd.id) ?? [],
  tagIds: consultant?.tags?.map((t) => t.id) ?? [],
  // New fields
  headline: consultant?.headline ?? "",
  websiteUrl: consultant?.websiteUrl ?? "",
  twitterUrl: consultant?.twitterUrl ?? "",
  githubUrl: consultant?.githubUrl ?? "",
  linkedinUrl: consultant?.user?.linkedinUrl ?? "", // From User model
  videoIntroUrl: consultant?.videoIntroUrl ?? "",
  languages: consultant?.languages ?? [],
  toolsAndTechnologies: consultant?.toolsAndTechnologies ?? [],
  mentoringStyle: consultant?.mentoringStyle ?? "",
  offeringFormats: consultant?.offeringFormats ?? [],
});

/** The hours an Availability save sends, as the slot formatter builds them. */
export interface HoursOnTheWire {
  digest: string;
  scheduleType: ScheduleType;
  weeklyTimezone?: string;
  availabilityWindowsWeekly?: ReturnType<typeof formatSlotsForApi>;
  availabilityWindowsCustom?: ReturnType<typeof formatSlotsForApi>;
}

export type SettingsSaveBody = Omit<ConsultantSettingsSave, "availability"> & {
  availability?: HoursOnTheWire;
};

/**
 * The settings PUT body. The Profile page sends no `hours`, so its save never
 * touches the schedule; the Availability page sends them with their digest.
 */
export const settingsSavePayload = (
  formData: FormData,
  hours?: HoursOnTheWire,
): SettingsSaveBody => ({
  description: formData.description,
  experience: formData.experience,
  domainId: formData.domainId,
  subDomainIds: formData.subDomainIds,
  tagIds: formData.tagIds,
  headline: formData.headline || null,
  websiteUrl: formData.websiteUrl || null,
  twitterUrl: formData.twitterUrl || null,
  githubUrl: formData.githubUrl || null,
  linkedinUrl: formData.linkedinUrl || null,
  videoIntroUrl: formData.videoIntroUrl || null,
  languages: formData.languages || [],
  toolsAndTechnologies: formData.toolsAndTechnologies || [],
  mentoringStyle: formData.mentoringStyle || null,
  offeringFormats: formData.offeringFormats || [],
  ...(hours ? { availability: hours } : {}),
});

/**
 * The zone a consultant's weekly hours are kept in: the zone their rows carry,
 * else `fallback` (the profile zone) for a schedule with no rows yet.
 */
export const weeklyScheduleZone = (
  consultant: TConsultantProfile,
  fallback: string,
): string =>
  consultant?.availabilityWindowsWeekly?.find(hasWeeklyRowLocalColumns)
    ?.timezone ?? fallback;

/**
 * A consultant's weekly rows as editable wall-clock slots, read straight from
 * their local columns and grouped by lowercase local day. Rows without local
 * columns are a data error and are left out.
 */
export const getInitialWeeklySlots = (
  consultant: TConsultantProfile,
): SlotsType => {
  if (!consultant?.availabilityWindowsWeekly?.length) return {};

  const formattedWeeklySlots: SlotsType = {};
  for (const slot of consultant.availabilityWindowsWeekly) {
    if (!slot || !hasWeeklyRowLocalColumns(slot)) {
      console.warn("Weekly slot without usable local columns");
      continue;
    }
    const day = slot.localStartDay.toLowerCase();
    const startTime = minutesToTimeString(slot.localStartMinutes);
    const endTime = minutesToTimeString(slot.localEndMinutes);
    if (!isValidTimeRange(startTime, endTime)) {
      console.warn("Invalid time range for weekly slot:", {
        day,
        startTime,
        endTime,
      });
      continue;
    }
    // Preserve the overnight-in-UTC hint when the local times don't show it.
    const isOvernightUTC = slot.startDay !== slot.endDay && startTime < endTime;
    const daySlots = formattedWeeklySlots[day] ?? [];
    daySlots.push({
      startTime,
      endTime,
      isValid: true,
      ...(isOvernightUTC ? { isOvernightUTC: true } : {}),
    });
    formattedWeeklySlots[day] = daySlots;
  }

  // Sort slots chronologically within each day
  Object.keys(formattedWeeklySlots).forEach((day) => {
    formattedWeeklySlots[day] = sortSlotsByTime(formattedWeeklySlots[day]);
  });

  return formattedWeeklySlots;
};

/** The calendar day `instant` falls on in `zone`: the YYYY-MM-DD key custom dates are grouped under. */
export const customDateKey = (instant: Date, zone: string): string =>
  instant.toLocaleDateString("en-CA", { timeZone: zone });

/** A save refusal that names one submitted window by its place in the list. */
const refusedWindowSchema = z.object({
  code: z.string(),
  index: z.number().int().min(0),
});

/**
 * The sentence for a save the server refused over one custom window, naming
 * the window by its date and time in `zone` instead of its place in the
 * submitted list. Null when the refusal names no submitted window.
 */
export function customWindowRefusalMessage(
  error: unknown,
  submitted: readonly { startsAt: string; endsAt: string }[] | undefined,
  zone: string,
): string | null {
  if (!(error instanceof ApiResponseError)) return null;
  const refusal = refusedWindowSchema.safeParse(error.body);
  if (!refusal.success) return null;
  const refused = submitted?.[refusal.data.index];
  if (!refused) return null;
  const day = new Date(refused.startsAt).toLocaleDateString("en-US", {
    timeZone: zone,
    weekday: "long",
    month: "long",
    day: "numeric",
  });
  const named = `${day}, ${convertUtcToTimezone(refused.startsAt, zone)} to ${convertUtcToTimezone(refused.endsAt, zone)}`;
  if (refusal.data.code === "PAST") {
    return `${named} has already ended. Remove it or pick a later time.`;
  }
  if (refusal.data.code === "OVERLAP") {
    return `${named} overlaps another time on your list.`;
  }
  return `${named}: ${error.message.replace(/^Window \d+:\s*/, "")}`;
}

/**
 * Converts a consultant's persisted custom availability (UTC) into local-time
 * SlotType entries grouped by YYYY-MM-DD date key.
 */
export const getInitialCustomSlots = (
  consultant: TConsultantProfile,
  timezone: string = "UTC",
): SlotsType => {
  if (!consultant?.availabilityWindowsCustom?.length) return {};

  const formattedCustomSlots: SlotsType = {};
  try {
    consultant.availabilityWindowsCustom.forEach((slot) => {
      try {
        if (!slot || !slot.startsAt || !slot.endsAt) {
          console.warn("Invalid custom slot data:", slot);
          return;
        }

        const startDate = new Date(slot.startsAt);
        const endDate = new Date(slot.endsAt);

        if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
          console.warn(
            "Invalid date in custom slot:",
            slot.startsAt,
            slot.endsAt,
          );
          return;
        }

        const dateString = customDateKey(startDate, timezone);

        const startTime = convertUtcToTimezone(
          slot.startsAt.toString(),
          timezone,
        );
        const endTime = convertUtcToTimezone(slot.endsAt.toString(), timezone);

        // Only add valid slots with proper error handling
        if (isValidTimeRange(startTime, endTime)) {
          if (!formattedCustomSlots[dateString]) {
            formattedCustomSlots[dateString] = [];
          }
          formattedCustomSlots[dateString].push({
            startTime,
            endTime,
            isValid: true,
          });
        } else {
          console.warn("Invalid time range for custom slot:", {
            dateString,
            startTime,
            endTime,
          });
        }
      } catch (error) {
        console.error("Error processing custom slot:", error, slot);
      }
    });
  } catch (error) {
    console.error("Error in getInitialCustomSlots:", error);
  }

  // Sort slots chronologically within each date
  Object.keys(formattedCustomSlots).forEach((dateString) => {
    formattedCustomSlots[dateString] = sortSlotsByTime(
      formattedCustomSlots[dateString],
    );
  });

  return formattedCustomSlots;
};

/** Returns a human-readable "Month Year" string (e.g., "January 2025") for the calendar header. */
export const getMonthYearString = (date: Date) => {
  return date.toLocaleString("default", {
    month: "long",
    year: "numeric",
  });
};

/** The query every settings section and the Requests page's paused banner share. */
export const consultantSettingsQueryKey = (consultantId: string) =>
  ["consultant-settings", consultantId] as const;

/** The "Booking mode" settings; a null cap means no limit. */
export interface BookingRequestSettings {
  bookingMode: BookingMode;
  isAcceptingRequests: boolean;
  maxOpenRequests: number | null;
  /** The most live 1:1 plan clients at once; null means no limit. */
  maxActivePlanClients: number | null;
}

/** The profile's booking settings, with the schema defaults when absent. */
export const getInitialBookingRequestSettings = (
  consultant: TConsultantProfile,
): BookingRequestSettings => ({
  bookingMode: consultant?.bookingMode ?? BookingMode.INSTANT,
  isAcceptingRequests: consultant?.isAcceptingRequests ?? true,
  maxOpenRequests: consultant?.maxOpenRequests ?? null,
  maxActivePlanClients: consultant?.maxActivePlanClients ?? null,
});

/** Only the fields the user changed, each with the value the screen showed. */
export interface BookingRequestSettingsChange {
  set: Partial<BookingRequestSettings>;
  expect: Partial<BookingRequestSettings>;
}

/** The change from `shown` to `next`, or null when nothing changed. */
export function bookingRequestSettingsChange(
  shown: BookingRequestSettings,
  next: BookingRequestSettings,
): BookingRequestSettingsChange | null {
  const change: BookingRequestSettingsChange = { set: {}, expect: {} };
  if (shown.bookingMode !== next.bookingMode) {
    change.set.bookingMode = next.bookingMode;
    change.expect.bookingMode = shown.bookingMode;
  }
  if (shown.isAcceptingRequests !== next.isAcceptingRequests) {
    change.set.isAcceptingRequests = next.isAcceptingRequests;
    change.expect.isAcceptingRequests = shown.isAcceptingRequests;
  }
  if (shown.maxOpenRequests !== next.maxOpenRequests) {
    change.set.maxOpenRequests = next.maxOpenRequests;
    change.expect.maxOpenRequests = shown.maxOpenRequests;
  }
  if (shown.maxActivePlanClients !== next.maxActivePlanClients) {
    change.set.maxActivePlanClients = next.maxActivePlanClients;
    change.expect.maxActivePlanClients = shown.maxActivePlanClients;
  }
  return Object.keys(change.set).length > 0 ? change : null;
}

/**
 * Saves the Booking mode settings through their own PATCH, the only
 * writer of them. Throws the server's refusal (409 SETTINGS_CHANGED when they
 * changed elsewhere since the screen was drawn) for the caller's toast.
 */
export async function saveBookingRequestSettings(
  consultantId: string,
  change: BookingRequestSettingsChange,
): Promise<BookingRequestSettings> {
  const res = await fetch(`/api/user/consultants/${consultantId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(change),
  });
  const { data } = (await requireJsonResponse(
    res,
    "Couldn't save your booking settings",
  )) as { data: BookingRequestSettings };
  return data;
}

/**
 * The Settings hub's sections in the locked order. One entry is
 * one URL under `/settings/<slug>`; `group` is the titled block the left nav
 * shows it under. Settings stays ONE sidebar entry with these inside it —
 * Material's settings pattern says to group with specific titles and never to
 * split into synonyms such as "Preferences". Account leads (security, password
 * and sessions); "Public profile" has room for Experience & education.
 */
export interface SettingsSection {
  group: string;
  key: SettingsSectionKey;
  label: string;
  slug: string;
  description: string;
}

export type SettingsSectionKey =
  | "account"
  | "notifications"
  | "profile"
  | "experience"
  | "verification"
  | "booking"
  | "get-paid";

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    group: "Account",
    key: "account",
    label: "Account",
    slug: "account",
    description:
      "Your details, password, sessions, connected accounts and data rights",
  },
  {
    group: "Account",
    key: "notifications",
    label: "Notifications",
    slug: "notifications",
    description: "Which updates reach you, and on which channel",
  },
  {
    group: "Public profile",
    key: "profile",
    label: "Profile",
    slug: "profile",
    description: "Your expertise, background and the links on your public page",
  },
  {
    group: "Public profile",
    key: "experience",
    label: "Experience & education",
    slug: "experience",
    description:
      "Work history, education, certifications and achievements on your page",
  },
  {
    group: "Public profile",
    key: "verification",
    label: "Verification",
    slug: "verification",
    description: "The documents that put the verified mark on your profile",
  },
  {
    group: "Business",
    key: "booking",
    label: "Booking mode",
    slug: "booking",
    description:
      "Whether people book you instantly or ask first, and how many can wait",
  },
  {
    group: "Business",
    key: "get-paid",
    label: "Get paid",
    slug: "get-paid",
    description:
      "Where your earnings go, and the tax details the law asks us to hold",
  },
];

/** Sections that read the signed-in viewer's own account, so only the owner opens them. */
const SELF_ONLY: ReadonlySet<SettingsSectionKey> = new Set([
  "account",
  "notifications",
]);

export type SettingsHubSection = SettingsSection & { show: boolean };

/** The sections in nav order, grouped under their titles; "Your …" copy and self-only sections for the owner only. */
export function settingsSectionGroups(viewerOwnsProfile = true): {
  title: string;
  sections: SettingsHubSection[];
}[] {
  const groups: { title: string; sections: SettingsHubSection[] }[] = [];
  for (const section of SETTINGS_SECTIONS) {
    const entry = {
      ...section,
      description: viewerOwnsProfile ? section.description : "",
      show: viewerOwnsProfile || !SELF_ONLY.has(section.key),
    };
    const last = groups[groups.length - 1];
    if (last?.title === section.group) {
      last.sections.push(entry);
    } else {
      groups.push({ title: section.group, sections: [entry] });
    }
  }
  return groups;
}

/** `/dashboard/consultant/<id>/settings/<slug>` for a section. */
export function settingsSectionHref(
  basePath: string,
  section: Pick<SettingsSection, "slug">,
): string {
  return `${basePath}/settings/${section.slug}`;
}
