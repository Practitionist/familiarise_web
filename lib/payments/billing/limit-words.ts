import { longDay } from "@/lib/dashboard/org-commerce/days";

/** Which limit a mentorship is judged by, after "your organisation's limit": today's, or that of the later period it starts in. */
export const limitPeriodWords = (from: string | null): string =>
  from ? `for the period that starts on ${longDay(from)}` : "now";
