import { OfferingFormat } from "@prisma/client";
import { z } from "zod";
import { experienceValidation } from "@/schemas/shared";
import { isKnownTimeZone } from "@/utils/schedule/weekly-projection";
import { webUrlSchema } from "@/schemas/url";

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

/**
 * `PUT /api/user/experts/[id]`: the profile fields, plus `availability`
 * only from the Availability page. A save without it leaves the hours alone.
 */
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
    twitterUrl: webUrlSchema().nullable().optional().or(z.literal("")),
    githubUrl: webUrlSchema().nullable().optional().or(z.literal("")),
    videoIntroUrl: webUrlSchema().nullable().optional().or(z.literal("")),
    languages: z.array(z.string()).nullable().optional(),
    toolsAndTechnologies: z.array(z.string()).nullable().optional(),
    mentoringStyle: z.string().nullable().optional(),
    offeringFormats: z
      .array(z.nativeEnum(OfferingFormat))
      .nullable()
      .optional(),
    // Stored on User, not ExpertProfile.
    linkedinUrl: webUrlSchema().nullable().optional().or(z.literal("")),
  })
  // An unknown key is a 400, so a misspelt setting cannot be dropped silently.
  .strict();

export type ExpertSettingsSave = z.input<typeof expertSettingsSaveSchema>;
export type AvailabilitySaveInput = z.input<typeof availabilitySaveSchema>;

/** The typed refusal a stale Availability save or preview answers with. */
export const AVAILABILITY_CHANGED = {
  code: "AVAILABILITY_CHANGED",
  message:
    "Your hours were changed somewhere else since this page loaded. Check the latest hours, then make your changes again.",
} as const;
