import type { EmailCategoryColumn } from "@/lib/email/preferences";
import {
  SERVICE_EMAIL_LABEL,
  joinWithAnd,
} from "@/lib/notifications/required-notices";

export interface SwitchCopy {
  label: string;
  /** What the switch turns off, and what it never turns off. */
  description: string;
}

/** How Settings names each category switch; the unsubscribe page names a category the same way. */
export const CATEGORY_SWITCH: Record<EmailCategoryColumn, SwitchCopy> = {
  appointmentReminders: {
    label: "Bookings & sessions",
    description: `Turns off notices about bookings, the 1-hour and 15-minute reminders, unread chat, recordings, documents, recording and product file uploads, schedule changes on plans you co-host and the reminder before a co-hosting invitation lapses. ${capitalise(
      joinWithAnd([
        SERVICE_EMAIL_LABEL.APPOINTMENT_BOOKED,
        SERVICE_EMAIL_LABEL.APPOINTMENT_CANCELLED,
        SERVICE_EMAIL_LABEL.APPOINTMENT_REMINDER,
      ]),
    )} for your own bookings are always emailed, and changes someone else makes to your booking or your co-hosting are always sent`,
  },
  paymentNotifications: {
    label: "Payments & earnings",
    description: `Turns off notices about payment links, refunds, disputes, payouts and referral credit. ${capitalise(
      joinWithAnd([
        SERVICE_EMAIL_LABEL.PAYMENT_LINK,
        SERVICE_EMAIL_LABEL.PAYMENT_SUCCESS,
        SERVICE_EMAIL_LABEL.REFUND_PROCESSED,
      ]),
    )} for your own bookings are always emailed`,
  },
  supportUpdates: {
    label: "Support Cases",
    description: "Turns off updates on your support cases",
  },
  feedbackAlerts: {
    label: "Feedback & reviews",
    description:
      "Turns off notices about reviews, product feedback replies and moderation outcomes",
  },
  trialNotifications: {
    label: "Trial sessions",
    description: "Turns off trial session requests and updates",
  },
  mentorshipAlerts: {
    label: "Subscriptions",
    description: "Turns off subscription starts, renewals and cancellations",
  },
  orgBillingAlerts: {
    label: "Billing & payouts",
    description:
      "Turns off invoices, overdue-payment reminders, wallet balance, payouts, and extra charges",
  },
  orgMembershipAlerts: {
    label: "Membership",
    description: "Turns off invitations, roster changes, and role updates",
  },
  orgProgramAlerts: {
    label: "Programs",
    description:
      "Turns off notices about seats, cap warnings, exhausted programs, and renewals",
  },
};

export function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
