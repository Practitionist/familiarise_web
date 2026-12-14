import { z } from "zod";
import {
  MAX_SHORT_FIELD_LENGTH,
  MAX_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
} from "@/lib/validation/input-limits";
import { endsAfterStart } from "@/lib/announcements/announcement-state";

/** Rendered as a link to every visitor, so only http(s) is accepted. */
const linkUrlSchema = z
  .string()
  .url()
  .max(MAX_TITLE_LENGTH)
  .refine((value) => /^https?:\/\//i.test(value), {
    message: "Link must start with http:// or https://",
  });

export const END_BEFORE_START_MESSAGE =
  "The end time must be after the start time.";

// Mirrors the announcement_date_order CHECK so a bad range is a 400.
const END_BEFORE_START = {
  message: END_BEFORE_START_MESSAGE,
  path: ["endDate"],
};

const windowEndsAfterStart = (dates: {
  startDate?: string | null;
  endDate?: string | null;
}) => endsAfterStart(dates.startDate, dates.endDate);

// Every user-typed string carries a .max().
export const CreateAnnouncementSchema = z
  .object({
    title: z.string().min(1, "Title is required").max(MAX_TITLE_LENGTH),
    content: z.string().min(1, "Content is required").max(MAX_TEXT_LENGTH),
    isActive: z.boolean().default(true),
    startDate: z.string().datetime().optional(),
    endDate: z.string().datetime().optional(),
    backgroundColor: z.string().max(MAX_SHORT_FIELD_LENGTH).default("#000000"),
    textColor: z.string().max(MAX_SHORT_FIELD_LENGTH).default("#FFFFFF"),
    linkUrl: linkUrlSchema.nullish(),
    linkText: z.string().max(MAX_TITLE_LENGTH).nullish(),
    /** Create-time action, not stored: also ring every eligible user's bell. */
    postToInbox: z.boolean().default(false),
  })
  .refine(windowEndsAfterStart, END_BEFORE_START);

/** A partial edit; `null` clears a date or link. The route checks a date sent alone against the stored one. */
export const UpdateAnnouncementSchema = z
  .object({
    title: z.string().min(1, "Title is required").max(MAX_TITLE_LENGTH),
    content: z.string().min(1, "Content is required").max(MAX_TEXT_LENGTH),
    isActive: z.boolean(),
    startDate: z.string().datetime().nullable(),
    endDate: z.string().datetime().nullable(),
    backgroundColor: z.string().max(MAX_SHORT_FIELD_LENGTH),
    textColor: z.string().max(MAX_SHORT_FIELD_LENGTH),
    linkUrl: linkUrlSchema.nullable(),
    linkText: z.string().max(MAX_TITLE_LENGTH).nullable(),
  })
  .partial()
  .strict()
  .refine(windowEndsAfterStart, END_BEFORE_START);
