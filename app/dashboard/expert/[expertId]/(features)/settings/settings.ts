import { TExpertProfile } from "@/types/expert";
import { timeRangeParts } from "@/lib/time/time-range";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { hasWeeklyRowLocalColumns } from "@/utils/schedule/weekly-projection";
import { z } from "zod";
import { ApiResponseError, requireJsonResponse } from "@/lib/fetch-helpers";
import type { ExpertSettingsSave } from "@/schemas/expert-settings";
import type { formatSlotsForApi } from "@/utils/schedule/formatting";
import { BookingMode, ScheduleType, OfferingFormat } from "@prisma/client";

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
  linkedinUrl: string; // Stored on User model, not ExpertProfile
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

/** Extracts editable form fields from an expert profile into initial form state. */
export const getInitialFormData = (expert: TExpertProfile): FormData => ({
  description: expert?.description ?? "",
  experience: expert?.experience ?? 0,
  scheduleType: expert?.scheduleType ?? ScheduleType.WEEKLY,
  domainId: expert?.domain?.id ?? "",
  subDomainIds: expert?.subDomains?.map((sd) => sd.id) ?? [],
  tagIds: expert?.tags?.map((t) => t.id) ?? [],
  // New fields
  headline: expert?.headline ?? "",
  websiteUrl: expert?.websiteUrl ?? "",
  twitterUrl: expert?.twitterUrl ?? "",
  githubUrl: expert?.githubUrl ?? "",
  linkedinUrl: expert?.user?.linkedinUrl ?? "", // From User model
  videoIntroUrl: expert?.videoIntroUrl ?? "",
  languages: expert?.languages ?? [],
  toolsAndTechnologies: expert?.toolsAndTechnologies ?? [],
  mentoringStyle: expert?.mentoringStyle ?? "",
  offeringFormats: expert?.offeringFormats ?? [],
});

/** The hours an Availability save sends, as the slot formatter builds them. */
export interface HoursOnTheWire {
  digest: string;
  scheduleType: ScheduleType;
  weeklyTimezone?: string;
  availabilityWindowsWeekly?: ReturnType<typeof formatSlotsForApi>;
  availabilityWindowsCustom?: ReturnType<typeof formatSlotsForApi>;
}

export type SettingsSaveBody =
  | (Omit<ExpertSettingsSave, "availability"> & { availability?: undefined })
  | { availability: HoursOnTheWire };

/**
 * The settings PUT body: the profile fields from the Profile page, the hours with
 * their digest and nothing else from the Availability page, so neither page's save
 * touches what only the other shows.
 */
export const settingsSavePayload = (
  formData: FormData,
  hours?: HoursOnTheWire,
): SettingsSaveBody =>
  hours
    ? { availability: hours }
    : {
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
      };

/**
 * The zone an expert's schedule is shown and typed in, weekly hours and
 * custom dates alike: the zone their weekly rows carry, else `fallback` (the
 * account's zone, then the device's) for a schedule with no weekly rows.
 */
export const scheduleTimeZone = (
  expert: TExpertProfile,
  fallback: string,
): string =>
  expert?.availabilityWindowsWeekly?.find(hasWeeklyRowLocalColumns)?.timezone ??
  fallback;

/** A save refusal that names one submitted window by its place in the list. */
const refusedWindowSchema = z.object({
  code: z.string(),
  index: z.number().int().min(0),
});

type SentWindows = ReturnType<typeof formatSlotsForApi>;

/** The submitted window a refused save names, with the refusal; null when it names none. */
function refusedWindow<T>(error: unknown, submitted: readonly T[] | undefined) {
  if (!(error instanceof ApiResponseError)) return null;
  const refusal = refusedWindowSchema.safeParse(error.body);
  if (!refusal.success) return null;
  const refused = submitted?.[refusal.data.index];
  return refused
    ? { refused, code: refusal.data.code, message: error.message }
    : null;
}

/** The refusal's reason with the window's own name in place of its number. */
function namedRefusal(named: string, code: string, message: string): string {
  if (code === "PAST") {
    return `${named} has already ended. Remove it or pick a later time.`;
  }
  if (code === "OVERLAP") {
    return `${named} overlaps another time on your list.`;
  }
  return `${named}: ${message.replace(/^Window \d+:\s*/, "")}`;
}

/** As {@link customWindowRefusalMessage}, for weekly hours: the day and the local times. */
export function weeklyWindowRefusalMessage(
  error: unknown,
  submitted: SentWindows | undefined,
  zone: string,
): string | null {
  const hit = refusedWindow(error, submitted);
  if (!hit || !("dayOfWeekforStartTimeInUTC" in hit.refused)) return null;
  const { dayOfWeekforStartTimeInUTC: day, startsAt, endsAt } = hit.refused;
  const clock = (at: string) =>
    formatInViewerZone(new Date(at), zone, "h:mm a");
  const named = `${day[0]}${day.slice(1).toLowerCase()}, ${clock(startsAt)} to ${clock(endsAt)}`;
  return namedRefusal(named, hit.code, hit.message);
}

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
  const hit = refusedWindow(error, submitted);
  if (!hit) return null;
  const startsAt = new Date(hit.refused.startsAt);
  const day = startsAt.toLocaleDateString("en-US", {
    timeZone: zone,
    weekday: "long",
    month: "long",
    day: "numeric",
  });
  const { from, to } = timeRangeParts(
    startsAt,
    new Date(hit.refused.endsAt),
    zone,
  );
  return namedRefusal(`${day}, ${from} to ${to}`, hit.code, hit.message);
}

/** The query every settings section and the Requests page's paused banner share. */
export const expertSettingsQueryKey = (expertId: string) =>
  ["expert-settings", expertId] as const;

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
  expert: TExpertProfile,
): BookingRequestSettings => ({
  bookingMode: expert?.bookingMode ?? BookingMode.INSTANT,
  isAcceptingRequests: expert?.isAcceptingRequests ?? true,
  maxOpenRequests: expert?.maxOpenRequests ?? null,
  maxActivePlanClients: expert?.maxActivePlanClients ?? null,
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
  expertId: string,
  change: BookingRequestSettingsChange,
): Promise<BookingRequestSettings> {
  const res = await fetch(`/api/user/experts/${expertId}`, {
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
      "Name, email, phone, password, signed-in devices and data rights",
  },
  {
    group: "Account",
    key: "notifications",
    label: "Notifications",
    slug: "notifications",
    description: "What we send you, and quiet hours",
  },
  {
    group: "Public profile",
    key: "profile",
    label: "Profile",
    slug: "profile",
    description: "Headline, skills, languages and links",
  },
  {
    group: "Public profile",
    key: "experience",
    label: "Experience & education",
    slug: "experience",
    description: "Work, education, certificates and achievements",
  },
  {
    group: "Public profile",
    key: "verification",
    label: "Verification",
    slug: "verification",
    description: "Proof that you are who you say you are",
  },
  {
    group: "Business",
    key: "booking",
    label: "Booking mode",
    slug: "booking",
    description: "How people book you, and how many at once",
  },
  {
    group: "Business",
    key: "get-paid",
    label: "Get paid",
    slug: "get-paid",
    description: "Bank account and tax details",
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

/** `/dashboard/expert/<id>/settings/<slug>` for a section. */
export function settingsSectionHref(
  basePath: string,
  section: Pick<SettingsSection, "slug">,
): string {
  return `${basePath}/settings/${section.slug}`;
}
