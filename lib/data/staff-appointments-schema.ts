/**
 * The staff appointments payload as a Zod schema, shared by the reader that
 * builds it and the screen that parses it. Client-safe: no Prisma here.
 */

import {
  AppointmentStatus,
  BookingSource,
  OccurrenceOutcome,
  PaymentGateway,
  PaymentStatus,
  RescheduleInitiatorRole,
  RescheduleRequestStatus,
  TrialStatus,
  ScheduledEventStatus,
} from "@prisma/client";
import { z } from "zod";

/** The list's tabs that read bookings; each is a view over session time and lifecycle. */
export const STAFF_APPOINTMENT_TABS = [
  "upcoming",
  "today",
  "past",
  "cancelled",
  "all",
] as const;
export type StaffAppointmentTab = (typeof STAFF_APPOINTMENT_TABS)[number];

/** The status filter's values, each a group of stored lifecycle statuses. */
export const STAFF_STATUS_FILTERS = [
  "requested",
  "awaiting-payment",
  "scheduled",
  "completed",
  "cancelled",
  "declined",
] as const;
export type StaffStatusFilter = (typeof STAFF_STATUS_FILTERS)[number];

/** What one list read asks for; the page's server prefetch uses the default. */
export interface StaffAppointmentsListArgs {
  page: number;
  tab: StaffAppointmentTab;
  type: string;
  status: string;
  search: string;
  from: string | null;
  to: string | null;
  /** The order of When; null is the tab's own order. */
  sort: "asc" | "desc" | null;
}

export const DEFAULT_STAFF_APPOINTMENTS_ARGS: StaffAppointmentsListArgs = {
  page: 1,
  tab: "upcoming",
  type: "all",
  status: "all",
  search: "",
  from: null,
  to: null,
  sort: null,
};

/** The list's query key: structural, so the prefetch and the client agree. */
export const staffAppointmentsKey = (args: StaffAppointmentsListArgs) =>
  ["staff-appointments", args] as const;

/** The row's kind, lowercased from `AppointmentsType`. */
export const STAFF_APPOINTMENT_TYPES = [
  "consultation",
  "mentorship",
  "webinar",
  "class",
  "trial",
  "extra",
] as const;
export type StaffAppointmentType = (typeof STAFF_APPOINTMENT_TYPES)[number];

/** The row's status: its lifecycle row's stored status, lowercased. */
const LIFECYCLE_STATUSES = new Set(
  [AppointmentStatus, TrialStatus, ScheduledEventStatus].flatMap((e) =>
    Object.values(e).map((v) => v.toLowerCase()),
  ),
);

export const STAFF_ISSUE_TYPES = [
  "Removed",
  "Cancelled",
  "Payment pending",
] as const;

const participantSchema = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    email: z.string().nullable(),
    avatar: z.string().nullable(),
  })
  .nullable();

export const staffAppointmentSchema = z.object({
  id: z.string(),
  type: z.enum(STAFF_APPOINTMENT_TYPES),
  title: z.string(),
  expert: participantSchema,
  learner: participantSchema,
  /** When the shown session starts; null for a booking with no session yet. */
  scheduledAt: z.string().nullable(),
  endsAt: z.string().optional(),
  /** The shown session's outcome, once one is recorded. */
  outcome: z.nativeEnum(OccurrenceOutcome).nullable(),
  /** The class behind a class booking, whose series has its own page. */
  seriesId: z.string().nullable(),
  duration: z.number(),
  status: z.string().refine((v) => LIFECYCLE_STATUSES.has(v), {
    message: "not a booking status",
  }),
  /** DIRECT_CHECKOUT or REQUEST_SUBMITTED for a 1:1 or plan; null otherwise. */
  bookingSource: z.nativeEnum(BookingSource).nullable(),
  /** Nothing is charged for this booking, so it has no payment to wait for. */
  free: z.boolean(),
  /** The booking was soft-deleted; it is still listed, marked removed. */
  removed: z.boolean(),
  /** Sessions parked for ops; any makes a finished booking wait on that decision. */
  parkedSessions: z.number().int().nonnegative(),
  /** A mentorship's plan end has passed; false for every other kind. */
  planEnded: z.boolean(),
  hasIssue: z.boolean(),
  issueType: z.enum(STAFF_ISSUE_TYPES).nullable(),
  payment: z
    .object({
      id: z.string(),
      amountPaise: z.number(),
      currency: z.string(),
      status: z.nativeEnum(PaymentStatus),
      gateway: z.nativeEnum(PaymentGateway),
      /** When a pending order's pay window closes. */
      expiresAt: z.string().nullable().optional(),
    })
    .nullable(),
  /** An open reschedule proposal (pending review or countered). */
  reschedule: z
    .object({
      status: z.nativeEnum(RescheduleRequestStatus),
      initiatorRole: z.nativeEnum(RescheduleInitiatorRole),
      expiresAt: z.string(),
      releasedFirst: z.boolean().optional(),
    })
    .nullable(),
  createdAt: z.string(),
});
export type StaffAppointment = z.infer<typeof staffAppointmentSchema>;

export const staffAppointmentsPayloadSchema = z.object({
  appointments: z.array(staffAppointmentSchema),
  counts: z.object({
    upcoming: z.number(),
    today: z.number(),
    past: z.number(),
    cancelled: z.number(),
    all: z.number(),
  }),
  pagination: z.object({
    total: z.number(),
    page: z.number(),
    limit: z.number(),
    totalPages: z.number(),
    hasMore: z.boolean(),
  }),
});
export type StaffAppointmentsPayload = z.infer<
  typeof staffAppointmentsPayloadSchema
>;
