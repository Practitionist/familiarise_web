import type { readLearnerEvents } from "@/lib/data/learner-events-read";

/** The learner's bookings exactly as the reader selects them, so a screen can only read what it fetched. */
export type TLearnerEventsResponse = Awaited<
  ReturnType<typeof readLearnerEvents>
>;

export type TLearnerConsultation =
  TLearnerEventsResponse["consultations"][number];
export type TLearnerMentorship = TLearnerEventsResponse["mentorships"][number];
export type TLearnerWebinar = TLearnerEventsResponse["webinars"][number];
export type TLearnerClass = TLearnerEventsResponse["classes"][number];
export type TLearnerTrial = TLearnerEventsResponse["trials"][number];
