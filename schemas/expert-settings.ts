import { OfferingFormat } from "@prisma/client";
import { z } from "zod";
import { experienceValidation } from "@/schemas/shared";
import { isKnownTimeZone } from "@/utils/schedule/weekly-projection";
import { siteLinkSchema, webUrlSchema } from "@/schemas/url";

const uuidSchema = z.string().uuid();
const dateTimeSchema = z.string().datetime({ offset: true });
const DAY = z.enum([
  "MONDAY",
  "TUESDAY",
  "WEDNESDAY",
  "THURSDAY",
  "FRIDAY",
  "SATURDAY",
  "SUNDAY",
]);

// The wire names say UTC; the days they carry are the expert's local days.
const weeklySlotSchema = z.object({
  dayOfWeekforStartTimeInUTC: DAY,
  dayOfWeekforEndTimeInUTC: DAY,
  startsAt: dateTimeSchema,
  endsAt: dateTimeSchema,
});

const customSlotSchema = z.object({
  startsAt: dateTimeSchema,
  endsAt: dateTimeSchema,
});

/** The digest `GET /api/user/experts/[id]` returned with the hours the page shows. */
export const availabilityDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * The Availability page's hours. `digest` names the schedule they were edited
 * from; the save is refused when the stored schedule no longer matches it.
 */
export const availabilitySaveSchema = z
  .object({
    digest: availabilityDigestSchema,
    scheduleType: z.enum(["WEEKLY", "CUSTOM"]),
    availabilityWindowsWeekly: z.array(weeklySlotSchema).optional(),
    availabilityWindowsCustom: z.array(customSlotSchema).optional(),
    // Accepted only so a caller who sends an offset is checked against the
    // profile timezone instead of silently ignored; it never wins.
    utcOffsetMinutes: z.number().int().min(-840).max(840).optional(),
    // The zone the weekly slots were typed in; defaults to the profile zone.
    weeklyTimezone: z
      .string()
      .max(64)
      .refine(isKnownTimeZone, "Unknown time zone")
      .optional(),
  })
  .strict()
  .refine(
    (data) =>
      data.scheduleType === "WEEKLY"
        ? (data.availabilityWindowsWeekly?.length ?? 0) > 0
        : (data.availabilityWindowsCustom?.length ?? 0) > 0,
    {
      message: "Must provide corresponding slots array based on scheduleType",
      path: ["scheduleType"],
    },
  );

/** `PUT /api/user/experts/[id]` with the profile fields: the Profile page's save. Hours can come with them. */
export const expertSettingsSaveSchema = z
  .object({
    description: z.string().optional(),
    experience: experienceValidation,
    domainId: uuidSchema,
    subDomainIds: z.array(uuidSchema),
    tagIds: z.array(uuidSchema),
    availability: availabilitySaveSchema.optional(),
    headline: z.string().max(120).nullable().optional(),
    websiteUrl: webUrlSchema().nullable().optional().or(z.literal("")),
    twitterUrl: siteLinkSchema("x").nullable().optional(),
    githubUrl: siteLinkSchema("github").nullable().optional(),
    videoIntroUrl: webUrlSchema().nullable().optional().or(z.literal("")),
    languages: z.array(z.string()).nullable().optional(),
    toolsAndTechnologies: z.array(z.string()).nullable().optional(),
    mentoringStyle: z.string().nullable().optional(),
    offeringFormats: z
      .array(z.nativeEnum(OfferingFormat))
      .nullable()
      .optional(),
    // Stored on User, not ExpertProfile.
    linkedinUrl: siteLinkSchema("linkedin").nullable().optional(),
  })
  // An unknown key is a 400, so a misspelt setting cannot be dropped silently.
  .strict();

/** The Availability page's save: the hours alone. */
const hoursOnlySaveSchema = z
  .object({ availability: availabilitySaveSchema })
  .strict();

/**
 * `PUT /api/user/experts/[id]`. A page sends, and the save writes, only what the page shows: the Profile page's leaves
 * the hours alone and the Availability page's leaves the profile alone, however old the tab is.
 */
export function parseExpertSettingsSave(body: unknown) {
  const sent = z.record(z.string(), z.unknown()).safeParse(body);
  return sent.success && Object.keys(sent.data).join() === "availability"
    ? hoursOnlySaveSchema.safeParse(body)
    : expertSettingsSaveSchema.safeParse(body);
}

export type ExpertSettingsSave = z.input<typeof expertSettingsSaveSchema>;
export type AvailabilitySaveInput = z.input<typeof availabilitySaveSchema>;

/** The typed refusal a stale Availability save or preview answers with. */
export const AVAILABILITY_CHANGED = {
  code: "AVAILABILITY_CHANGED",
  message:
    "Your hours were changed somewhere else since this page loaded. Check the latest hours, then make your changes again.",
} as const;
