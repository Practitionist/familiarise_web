/**
 * In-app copy for every B2C workflow. Payload fields are documented on the
 * types in `../workflows`; unit-free names carry human values (`dateTime`,
 * `amountFormatted`), the suffixed twins carry raw ones.
 */

import { NOVU_WORKFLOWS as W } from "../workflows";
import type { WorkflowTemplate } from "./types";

/** `FAM-2026-000007 — Support for Basic Consultation`, or just the title. */
const TICKET =
  "{% if payload.reference %}{{payload.reference}} — {% endif %}{{payload.ticketTitle}}";

const CANCELLED_COUNT =
  "{% if payload.appointmentsCancelled > 0 %} {{payload.appointmentsCancelled}} upcoming appointment{% if payload.appointmentsCancelled != 1 %}s were{% else %} was{% endif %} cancelled.{% endif %}";

export const B2C_TEMPLATES: WorkflowTemplate[] = [
  // ── Appointments ────────────────────────────────────────────────────────
  {
    workflowId: W.APPOINTMENT_BOOKED,
    name: "Appointment booked",
    description:
      "Both parties, once a booking is confirmed (the buyer alone for a webinar or class seat); `paidBy` tells the learner which organisation paid. With `subscribed`, only the expert, when a mentorship is bought before any session; `shortfallText` then says how many of its first sessions fit their open hours and what happens at 48 hours.",
    category: "APPOINTMENTS",
    inApp: {
      subject:
        "{% if payload.subscribed %}New mentorship{% else %}Booking confirmed{% endif %}",
      body: "{% if payload.subscribed %}{{payload.learnerName}} booked your mentorship {{payload.planTitle}} — schedule their sessions.{% if payload.shortfallText %} {{payload.shortfallText}}{% endif %}{% else %}Your {{payload.appointmentType}} for {{payload.planTitle}} is booked{% if payload.dateTime %} for {{payload.dateTime}}{% endif %}.{% if payload.paidBy %} Booked by {{payload.paidBy}} — nothing for you to pay.{% endif %}{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.EVENT_SEATS_SOLD,
    name: "Seats sold",
    description:
      "The host and each co-host of a webinar or class, once a day at 20:00 their time, on a day people joined: one line per event.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "{{payload.subject}}",
      body: "{{payload.summary}}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.CLASS_DATES_LOW,
    name: "Class dates low",
    description:
      "The host of a sold class with sessions that have no date: once below 14 days of dates, once below 7 and once with none ahead. One bell a day, one line per class.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Your class needs more dates",
      body: "{{payload.summary}}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.CLASS_DATES_ADDED,
    name: "Class dates added",
    description:
      "Seat holders, and the plan's team, when the host dates more sessions of a sold class: every new date, the ones a learner is already busy on or that fall outside the usual days, and until when those may be given back.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Your class has new dates",
      body: "New sessions of {{payload.planTitle}}: {{payload.dates}}.{% if payload.clashes != '' %} You already have a booking on {{payload.clashes}}.{% endif %}{% if payload.outsideDays and payload.outsideDays != '' %} Not on the class's usual days: {{payload.outsideDays}}.{% endif %}{% if payload.giveBackBy != '' %} You can give such a session back, with its refund, until {{payload.giveBackBy}}.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.APPOINTMENT_PARTIALLY_SCHEDULED,
    name: "Appointment partly scheduled",
    description:
      "Both parties, when only some of a programme's sessions fit the calendar.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Partly scheduled",
      body: "{{payload.placedSessions}} of {{payload.requiredSessions}} sessions for {{payload.planTitle}} are booked. The remaining {{payload.unplacedSessions}} will be scheduled as availability opens.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.APPOINTMENT_CANCELLED,
    name: "Appointment cancelled",
    description:
      "Both parties. `cancelledBy` is a name or a capitalised role; with `seatRemoved`, the attendee a host removed from a class or webinar that goes ahead; `removalNote` carries a conduct removal's reason and its support case; with `declined`, the buyer whose request was declined, and `moneyText` says what happens to their payment.",
    category: "APPOINTMENTS",
    inApp: {
      subject:
        "{% if payload.seatRemoved %}Removed from {{payload.planTitle}}{% elsif payload.declined %}Request declined{% else %}Session cancelled{% endif %}",
      body: "{% if payload.seatRemoved %}{{payload.cancelledBy}} removed you from the {{payload.appointmentType}} {{payload.planTitle}}, so you no longer have a seat in it.{% if payload.removalNote %} {{payload.removalNote}}{% endif %}{% elsif payload.declined %}{{payload.cancelledBy}} declined your request for the {{payload.appointmentType}} {{payload.planTitle}}{% if payload.dateTime %} on {{payload.dateTime}}{% endif %}.{% if payload.moneyText %} {{payload.moneyText}}{% endif %}{% else %}{{payload.cancelledBy}} cancelled the {{payload.appointmentType}} for {{payload.planTitle}}{% if payload.dateTime %} on {{payload.dateTime}}{% endif %}. Reason: {{payload.reason}}.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  // #1780 row 4 — the class make-up machine; staged in the writer's transaction.
  {
    workflowId: W.CLASS_SESSION_CANCELLED,
    name: "Class session cancelled",
    description:
      "Seat holders, and the plan's team in a sentence of their own, when one session of a class is cancelled.",
    category: "APPOINTMENTS",
    inApp: {
      subject:
        "{% if payload.voided %}A class session did not count{% else %}A class session was cancelled{% endif %}",
      body: "{% if payload.forTeam %}The {{payload.dateTime}} session of {{payload.planTitle}} {% if payload.voided %}did not count as held{% else %}was cancelled{% endif %}.{% else %}{% if payload.voided %}Your {{payload.dateTime}} session of {{payload.planTitle}} lost too much time to count as held{% else %}Your {{payload.dateTime}} session of {{payload.planTitle}} was cancelled{% endif %} — {{payload.expertName}} has until {{payload.makeUpBy}} to schedule a make-up, or that session is refunded automatically.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.CLASS_MAKEUP_SCHEDULED,
    name: "Class make-up scheduled",
    description:
      "Seat holders, when the host schedules a cancelled session's make-up.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Make-up session scheduled",
      body: "The make-up session of {{payload.planTitle}} is on {{payload.dateTime}}.{% if payload.clash %} You already have a session then.{% endif %}{% if payload.leaveBy %} Keep your seat — nothing to do. Can't make it? Leave the class with a full refund of the sessions still to come until {{payload.leaveBy}}.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.CLASS_SESSION_REFUNDED,
    name: "Class session refunded",
    description:
      "A seat holder, when a missed session was not made up in time.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Session refunded",
      body: "A missed session of {{payload.planTitle}} was not made up, so {% if payload.returnedTo == 'ORGANISATION' %}{{payload.amount}} went back to your sponsoring organisation's balance{% elsif payload.returnedTo == 'CREDITS' %}your credits have been restored{% elsif payload.refundStarted %}your {{payload.amount}} refund has started and usually reaches you in 5–7 working days{% else %}{{payload.amount}} is on its way back to you{% endif %}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.CLASS_EXIT_AVAILABLE,
    name: "Class exit available",
    description:
      "A seat holder, when missed sessions (host cancellations and voided sessions) give them the right to leave with a full refund of the remaining sessions.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "You can leave with a full refund",
      body: "{{payload.planTitle}} has had {{payload.misses}} missed session{% if payload.misses != 1 %}s{% endif %}. You may leave the series with a full refund of the sessions still to come.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.SESSION_OUTCOME_PROPOSED,
    name: "Session outcome proposed",
    description:
      "Both sides of a session the sweep recorded as host-absent, cut short or learner-absent: what was recorded, when the report window closes and what happens if nobody reports.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "{{payload.subject}}",
      body: "{{payload.message}}",
      redirect: "reportUrl",
    },
  },
  {
    workflowId: W.SESSION_OUTCOME_REVIEWED,
    name: "Session outcome reviewed",
    description:
      "Both sides of a session whose host-absent, cut-short or learner-absent verdict ops changed through set-outcome.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "{{payload.subject}}",
      body: "{{payload.message}}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.SESSION_MISSED_RECORDING,
    name: "Group session missed, recording available",
    description:
      "A class or webinar seat holder who was not in a held session, sent only when that session was recorded.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Sorry we missed you",
      body: "Sorry we missed you in the {{payload.dateTime}} session of {{payload.planTitle}} — here's the recording.",
      redirect: "recordingUrl",
    },
  },
  {
    // #1778 — notify-only: nothing is reserved, first to book wins.
    workflowId: W.WINDOW_OPENED,
    name: "Window opened",
    description: "A learner who asked to hear when a held 1:1 time frees up.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "A time you wanted just opened",
      body: "{{payload.windowText}} with {{payload.expertName}} is free again — first to book gets it.",
      redirect: "dashboardUrl",
    },
  },
  {
    // Notify-only: every waiter is told at once and the first to pay gets the seat.
    workflowId: W.EVENT_SEAT_OPENED,
    name: "Event seat opened",
    description:
      "Learners waiting on a sold-out webinar or class, when a seat frees; with `datesSet`, on a class whose sessions all got times; with `rejoinText`, a removed learner whose block was lifted; with `passedOver`, a waiter the seat is not for, told why.",
    category: "APPOINTMENTS",
    inApp: {
      subject:
        "{% if payload.rejoinText %}You can come back{% elsif payload.datesSet %}The dates are set{% elsif payload.passedOver %}A seat opened, but not for you{% else %}A seat just opened{% endif %}",
      body: "{% if payload.rejoinText %}{{payload.rejoinText}}{% elsif payload.datesSet %}{{payload.planTitle}} now has its dates and is open for enrolment. Nothing is held for you; first come, first served.{% elsif payload.passedOver %}A seat opened in {{payload.planTitle}}. {{payload.passedOver}} You keep your place on the list.{% else %}A seat opened in {{payload.planTitle}}. It may already be gone; first come, first served.{% endif %}",
      redirect: "checkoutUrl",
    },
  },
  {
    workflowId: W.APPOINTMENT_RESCHEDULED,
    name: "Appointment rescheduled",
    description:
      "Both parties. `outcome` is MOVED (with `movesText` for a series), PROPOSED (with `respondBy`), RELEASED (with `keepsTime` while a new time is only asked for), DECLINED, WITHDRAWN or EXPIRED.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Schedule change",
      body: "{% if payload.outcome == 'MOVED' %}{% if payload.movesText %}{{payload.movedCount}} sessions of your {{payload.appointmentType}} for {{payload.planTitle}} moved: {{payload.movesText}}.{% elsif payload.onlySessions %}One session of your {{payload.appointmentType}} for {{payload.planTitle}} moved from {{payload.oldDateTime}} to {{payload.newDateTime}}.{% else %}Your {{payload.appointmentType}} for {{payload.planTitle}} moved from {{payload.oldDateTime}} to {{payload.newDateTime}}.{% endif %}{% if payload.onlySessions %} The other sessions keep their times.{% endif %}{% if payload.clash %} You already have a session then.{% endif %}{% if payload.shareBack %} Can't make it? Keep your seat and take that session's share back until it starts{% unless payload.movesText %} on {{payload.newDateTime}}{% endunless %}.{% endif %}{% if payload.leaveBy %} Keep your seat — nothing to do. Can't make it? Leave with a full refund until {{payload.leaveBy}}.{% endif %}{% elsif payload.outcome == 'PROPOSED' %}A new time was proposed for your {{payload.appointmentType}} for {{payload.planTitle}}: {{payload.newDateTime}} instead of {{payload.oldDateTime}}. Please review it{% if payload.respondBy %} by {{payload.respondBy}}, or the original time stands{% endif %}.{% elsif payload.outcome == 'RELEASED' and payload.keepsTime %}A new time was asked for your {{payload.appointmentType}} for {{payload.planTitle}}. It {% if payload.oldDateTime %}stays on {{payload.oldDateTime}}{% else %}keeps its time{% endif %} until a new time is set.{% elsif payload.outcome == 'RELEASED' %}The {{payload.appointmentType}} for {{payload.planTitle}}{% if payload.oldDateTime %} on {{payload.oldDateTime}}{% endif %} was released. {% if payload.endsText %}{{payload.endsText}}{% else %}The expert sets the new time next.{% endif %}{% elsif payload.outcome == 'DECLINED' %}The proposed new time for your {{payload.appointmentType}} for {{payload.planTitle}} was declined{% if payload.oldDateTime %}; it stays on {{payload.oldDateTime}}{% endif %}.{% elsif payload.outcome == 'EXPIRED' %}The proposed new time for your {{payload.appointmentType}} for {{payload.planTitle}} expired, so your original time stands{% if payload.oldDateTime %}: {{payload.oldDateTime}}{% endif %}.{% else %}The proposed new time for your {{payload.appointmentType}} for {{payload.planTitle}} was withdrawn, so your original time stands{% if payload.oldDateTime %}: {{payload.oldDateTime}}{% endif %}.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.APPOINTMENT_REMINDER,
    name: "Appointment reminder",
    description: "Both parties, ahead of the start time.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Coming up",
      body: "Your {{payload.appointmentType}} for {{payload.planTitle}} is coming up — {{payload.dateTime}}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.SESSION_HOST_LIVE,
    name: "Host is live",
    description:
      "Paid seats, once per session, when the host first joins it through the app.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Your host is live",
      body: "{{payload.expertName}} has joined your {{payload.appointmentType}} for {{payload.planTitle}}. Join now.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.APPOINTMENT_COMPLETED,
    name: "Appointment completed",
    description:
      "Both parties, when the auto-complete sweep closes a session, or when a host ends a class early.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Session complete",
      body: "{% if payload.endedEarlyText %}{{payload.expertName}} ended {{payload.planTitle}} early. {{payload.endedEarlyText}} It stays on your bookings with its recordings.{% else %}Your {{payload.appointmentType}} for {{payload.planTitle}} has ended. Open it to rate the session or find the recording.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.CHAT_UNREAD_DIGEST,
    name: "Unread chat messages",
    description:
      "One digest per user per 30-minute window from Stream's unread reminder. Never quotes message text.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Unread messages",
      body: "{{payload.summary}}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.NEW_BOOKING_REQUEST,
    name: "New booking request",
    description:
      "The expert, when a request needs their approval; with `expiresAt`, a request 6 hours from lapsing unanswered; with `nudgeHours`, a paid plan still waiting for session times (with `refundAt`, when the buyer is refunded); with `weekSummary`, the daily reminder for plan weeks with sessions still to place. The operators of the organisation that pays hear of a new request too, and of a week still without times on the expert's last reminder (`forOperators`).",
    category: "APPOINTMENTS",
    inApp: {
      subject:
        "{% if payload.weekSummary %}Sessions to schedule this week{% elsif payload.expiresAt %}A request is about to lapse{% elsif payload.nudgeHours %}Waiting for session times{% else %}New booking request{% endif %}",
      body: "{% if payload.weekSummary %}{{payload.weekSummary}}{% unless payload.forOperators %} Open it to auto-schedule in one tap.{% endunless %}{% elsif payload.expiresAt %}{{payload.learnerName}}'s request for {{payload.planTitle}} lapses at {{payload.expiresAt}} unless you approve or decline it.{% elsif payload.nudgeHours %}{{payload.learnerName}}'s {{payload.appointmentType}} for {{payload.planTitle}} is waiting for session times — {{payload.nudgeHours}}h since payment. Schedule cycle 1 {% if payload.refundAt %}by {{payload.refundAt}}{% else %}within 48h{% endif %} or {{payload.learnerName}} is refunded in full.{% else %}{{payload.learnerName}} requested a {{payload.appointmentType}} for {{payload.planTitle}}{% if payload.requestedDateTime %} on {{payload.requestedDateTime}}{% endif %}.{% endif %}",
      redirect: "dashboardUrl",
    },
  },

  // ── Money ───────────────────────────────────────────────────────────────
  {
    workflowId: W.PAYMENT_LINK,
    name: "Payment due",
    description:
      "The learner, when an approved booking awaits payment or is nudged.",
    category: "PAYMENTS",
    inApp: {
      subject:
        "{% if payload.reminder %}Reminder: payment due{% else %}Payment required{% endif %}",
      body: "{% if payload.reminder %}Reminder: {{payload.amountFormatted}} is still due{% else %}{{payload.amountFormatted}} is due{% endif %} to confirm your {{payload.appointmentType}}{% if payload.planTitle %} for {{payload.planTitle}}{% endif %} with {{payload.expertName}}{% if payload.expiresAt %} (pay by {{payload.expiresAt}}){% endif %}.",
      redirect: "paymentUrl",
    },
  },
  {
    workflowId: W.PAYMENT_SUCCESS,
    name: "Payment received",
    description: "The payer, on capture.",
    category: "PAYMENTS",
    inApp: {
      subject: "Payment received",
      body: "Payment of {{payload.amountFormatted}} received for {{payload.planTitle}} with {{payload.expertName}}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.PAYMENT_FAILED,
    name: "Payment failed",
    description: "The payer. `failureReason` is a sentence.",
    category: "PAYMENTS",
    inApp: {
      subject: "Payment failed",
      body: "Your payment of {{payload.amountFormatted}}{% if payload.planTitle %} for {{payload.planTitle}}{% endif %} did not go through{% if payload.failureReason %}: {{payload.failureReason}}{% endif %}.",
      redirect: "retryUrl",
    },
  },
  {
    workflowId: W.REFUND_REQUESTED,
    name: "Refund requested",
    description: "The expert and ops, when a refund is raised.",
    category: "PAYMENTS",
    inApp: {
      subject: "Refund requested",
      body: "A refund of {{payload.amountFormatted}} was requested{% if payload.expertName %} for a session with {{payload.expertName}}{% endif %}.{% if payload.reason %} Reason: {{payload.reason}}.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.REFUND_PROCESSED,
    name: "Refund processed",
    description: "The payer, once the gateway confirms the refund.",
    category: "PAYMENTS",
    inApp: {
      subject:
        "{% if payload.returnedTo == 'ORGANISATION' %}Refunded to your organisation{% elsif payload.returnedTo == 'CREDITS' %}Credits restored{% else %}Refund on its way{% endif %}",
      body: "{% if payload.returnedTo == 'ORGANISATION' %}{{payload.amountFormatted}}{% if payload.expertName %} for the session with {{payload.expertName}}{% endif %} went back to your organisation's balance.{% if payload.note %} {{payload.note}}{% endif %} You were not charged, so nothing will reach your bank account.{% elsif payload.returnedTo == 'CREDITS' %}{{payload.amountFormatted}} in credits is back on your account.{% if payload.note %} {{payload.note}}{% endif %}{% else %}Your refund of {{payload.amountFormatted}}{% if payload.expertName %} for the session with {{payload.expertName}}{% endif %} has been processed.{% if payload.note %} {{payload.note}}{% endif %} Banks usually post it within 5–7 working days.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.REFUND_FAILED,
    name: "Refund failed",
    description:
      "The payer, when a refund can’t be sent and a person takes it over.",
    category: "PAYMENTS",
    inApp: {
      subject: "Refund needs attention",
      body: "We could not send your refund of {{payload.amountFormatted}} back to the card or UPI you paid with. Our team has it now. If it can’t go back there, we will ask you for a bank account or UPI ID in your own name and pay it within 5 working days of your answer.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.EARNINGS_AVAILABLE,
    name: "Earnings available",
    description:
      "The expert, at most once a day, when held earnings become available.",
    category: "PAYMENTS",
    inApp: {
      subject: "Earnings available",
      body: "{{payload.amount}} from your sessions is now available. See when it will be paid on your Earnings page.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.PAYOUT_PROCESSED,
    name: "Payout sent",
    description: "The expert, when a payout leaves for their bank.",
    category: "PAYMENTS",
    inApp: {
      subject: "Payout sent",
      body: "A payout of {{payload.amount}} has been sent to your bank account.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.PAYOUT_FAILED,
    name: "Payout failed",
    description:
      "The expert, when a payout fails or is reversed (earnings return to READY for the next batch).",
    category: "PAYMENTS",
    inApp: {
      subject:
        "{% if payload.delayed %}Payout delayed{% elsif payload.kind == 'REVERSED' %}Payout reversed{% else %}Payout needs attention{% endif %}",
      body: "{% if payload.message %}{{payload.message}}{% elsif payload.delayed %}Your payout of {{payload.amount}} is delayed while we check it with the bank. Nothing is needed from you; we will confirm once it is settled.{% else %}{% if payload.kind == 'REVERSED' %}Your payout of {{payload.amount}} was reversed by the bank.{% else %}Your payout of {{payload.amount}} could not be completed.{% endif %} {% if payload.accountPaused %}The earnings are back in your balance and payouts to that account are paused: check its details or choose another account, then contact support to resume.{% else %}The earnings are back in your balance for the next payout run.{% endif %}{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.PAYOUT_CLAWBACK,
    name: "Payout adjustment",
    description:
      "The expert, when a refund or chargeback after a payout raises what they owe back, or a payout deducts, releases or cancels it.",
    category: "PAYMENTS",
    inApp: {
      subject:
        "{% if payload.eventKind == 'RAISED' %}Payout adjustment{% elsif payload.eventKind == 'OFFSET_RESERVED' %}Adjustment deducted{% elsif payload.eventKind == 'OFFSET_RELEASED' %}Deduction released{% elsif payload.eventKind == 'REPAID' %}Payment recorded{% elsif payload.eventKind == 'SENT' %}Money sent to you{% else %}Adjustment cancelled{% endif %}",
      body: "{% if payload.message %}{{payload.message}}{% elsif payload.eventKind == 'RAISED' %}A booking paid out earlier was refunded or lost to a chargeback, so {{payload.amount}} is owed back. It will be deducted from your next payouts; nothing is taken from a bank account.{% elsif payload.eventKind == 'OFFSET_RESERVED' %}{{payload.amount}} owed from an earlier adjustment is being deducted from a payout being prepared. If that payout does not complete, the deduction is released.{% elsif payload.eventKind == 'OFFSET_RELEASED' %}A payout did not complete, so its {{payload.amount}} deduction was released. The amount is still owed and comes off a later payout.{% else %}The bank returned a payout, so {{payload.amount}} still owed against it was cancelled to avoid deducting it twice.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.DISPUTE_CREATED,
    name: "Dispute opened",
    description: "The buyer whose bank raised it.",
    category: "PAYMENTS",
    inApp: {
      subject: "Payment dispute",
      body: "A payment dispute of {{payload.amount}} was opened{% if payload.learnerName %} by {{payload.learnerName}}{% endif %}{% if payload.reason %}: {{payload.reason}}{% endif %}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.DISPUTE_UPDATED,
    name: "Dispute updated",
    description: "Ops reminder when a chargeback response deadline approaches.",
    category: "PAYMENTS",
    inApp: {
      subject: "Dispute deadline reminder",
      body: "{% if payload.title %}{{payload.title}}{% else %}A payment dispute of {{payload.amount}} needs attention{% endif %}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.DISPUTE_RESOLVED,
    name: "Dispute resolved",
    description: "The buyer who raised it, once their bank has decided.",
    category: "PAYMENTS",
    inApp: {
      subject: "Your bank's decision",
      body: "{% if payload.outcome %}{{payload.outcome}}{% else %}The dispute of {{payload.amount}} has been decided.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.REFERRAL_BONUS_EARNED,
    name: "Referral bonus earned",
    description: "The referrer, after an eligible referral reward vests.",
    category: "PAYMENTS",
    inApp: {
      subject: "Referral bonus",
      body: "{{payload.refereeName}} qualified through your referral link — {{payload.bonusAmount}} in credits has been added to your account.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.REFEREE_WELCOME_BONUS,
    name: "Welcome discount",
    description:
      "The new user who signed up through a referral, with the first-booking discount cap.",
    category: "PAYMENTS",
    inApp: {
      subject: "Welcome discount",
      body: "Through {{payload.referrerName}}'s referral, you may qualify for a first-booking discount of up to {{payload.bonusAmount}}. Checkout shows the exact discount.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.REFERRAL_CREDITS_APPLIED,
    name: "Credits applied",
    description: "The payer, when a confirmed booking used referral credits.",
    category: "PAYMENTS",
    inApp: {
      subject: "Credits applied",
      body: "{{payload.creditsUsed}} in referral credits was applied to your {{payload.appointmentType}}. {{payload.remainingCredits}} remains.",
      redirect: "dashboardUrl",
    },
  },

  // ── Mentorships & trials ──────────────────────────────────────────────
  {
    workflowId: W.MENTORSHIP_STARTED,
    name: "Mentorship started",
    description: "The learner, once the mentorship is approved and paid.",
    category: "MENTORSHIPS",
    inApp: {
      subject: "Mentorship active",
      body: "Your mentorship {{payload.planTitle}} with {{payload.expertName}} is now active.",
      redirect: "dashboardUrl",
    },
  },
  {
    // The event is the plan's next batch becoming bookable, not a renewal charge; it claims no session was delivered.
    workflowId: W.MENTORSHIP_RENEWED,
    name: "Mentorship cycle done",
    description:
      "The learner, when the verdict on a plan's last scheduled session leaves a next batch to book.",
    category: "MENTORSHIPS",
    inApp: {
      subject: "Next sessions coming",
      body: "{{payload.planTitle}} is ready for its next sessions: {{payload.expertName}} can now schedule your next {% if payload.nextBatch == 1 %}session{% else %}{{payload.nextBatch}} sessions{% endif %} ({{payload.remainingSessions}} left).",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.MENTORSHIP_ENDING,
    name: "Mentorship ends soon",
    description:
      "The learner, once, a week before a mentorship ends, with the renewal when the plan can be renewed.",
    category: "MENTORSHIPS",
    inApp: {
      subject: "Your mentorship ends soon",
      body: "{{payload.planTitle}} with {{payload.expertName}} ends {% if payload.endsOn %}on {{payload.endsOn}}{% else %}in about a week{% endif %}.{% if payload.unplacedSessions == 1 %} 1 session still has no time; if it is not held by then, it is refunded.{% elsif payload.unplacedSessions > 1 %} {{payload.unplacedSessions}} sessions still have no time; any not held by then is refunded.{% endif %}{% if payload.renewable %} To go on, renew it: the new one starts when this one ends.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    // #1775 C-6 — staged inside the 48 h sweep's CAS transaction.
    workflowId: W.MENTORSHIP_UNALLOCATED_REFUNDED,
    name: "Plan refunded — not scheduled",
    description:
      "Both parties, when a paid plan's first cycle was not scheduled within 48 h of payment.",
    category: "MENTORSHIPS",
    inApp: {
      subject: "Plan refunded in full",
      body: "{{payload.planTitle}} was not scheduled within 48 h of payment, so {{payload.learnerName}} is refunded in full.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.TRIAL_SESSION_SCHEDULED,
    name: "Trial scheduled",
    description: "Both parties, once the trial is confirmed.",
    category: "TRIALS",
    inApp: {
      subject: "Trial scheduled",
      body: "The trial session for {{payload.planTitle}} between {{payload.learnerName}} and {{payload.expertName}} is scheduled for {{payload.dateTime}}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.TRIAL_SESSION_COMPLETED,
    name: "Trial completed",
    description:
      "Both parties; the learner's copy carries `continueWith` and opens the plan.",
    category: "TRIALS",
    inApp: {
      subject:
        "{% if payload.continueWith %}Continue with {{payload.continueWith}}{% else %}Trial complete{% endif %}",
      body: "The trial session for {{payload.planTitle}} with {% if payload.continueWith %}{{payload.continueWith}} has ended. Pick a plan to keep working together.{% else %}{{payload.learnerName}} has ended.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.TRIAL_SESSION_CANCELLED,
    name: "Trial cancelled",
    description: "Both parties.",
    category: "TRIALS",
    inApp: {
      subject: "Trial cancelled",
      body: "The trial session for {{payload.planTitle}}{% if payload.dateTime %} on {{payload.dateTime}}{% endif %} was cancelled.",
      redirect: "dashboardUrl",
    },
  },
  {
    // Staged when the expert cancels a paid trial and it is refunded in full.
    workflowId: W.TRIAL_REFUNDED,
    name: "Trial refunded",
    description:
      "The learner, when the expert or staff cancel a paid trial and the refund is still with the gateway.",
    category: "TRIALS",
    inApp: {
      subject:
        "{% if payload.refundStarted %}Trial refund started{% else %}Trial refunded in full{% endif %}",
      body: "{% if payload.refundStarted %}{{payload.expertName}} couldn't take your {{payload.planTitle}} trial. Your {{payload.amount}} refund has started and usually reaches you in 5–7 working days.{% else %}{{payload.expertName}} couldn't take your {{payload.planTitle}} trial, so it is refunded in full.{% endif %}",
      redirect: "dashboardUrl",
    },
  },

  // ── Support ─────────────────────────────────────────────────────────────
  {
    workflowId: W.SUPPORT_TICKET_CREATED,
    name: "Support ticket opened",
    description: "Ops, when a support case lands in the queue.",
    category: "SUPPORT",
    inApp: {
      subject: "New support case",
      body: `{{payload.userName | default: 'A customer'}} opened ${TICKET}.`,
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.SUPPORT_TICKET_RECEIVED,
    name: "Support ticket received",
    description:
      "The requester, confirming support case intake and expected response window.",
    category: "SUPPORT",
    inApp: {
      subject: "Support case received",
      body: `We received ${TICKET}. Expected response within {{payload.slaWindow | default: '24 hours'}}.`,
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.SUPPORT_TICKET_ACTIVITY,
    name: "Support ticket activity",
    description:
      "Ops (the assignee, else everyone), when the customer replies or reopens.",
    category: "SUPPORT",
    inApp: {
      subject: "Support case activity",
      body: `{{payload.userName | default: 'The customer'}} {{payload.activity | default: 'replied'}} on ${TICKET}.`,
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.SUPPORT_TICKET_UPDATE,
    name: "Support ticket status",
    description: "The support case's owner, when ops changes its status.",
    category: "SUPPORT",
    inApp: {
      subject: "Support case updated",
      body: `Your support case ${TICKET} is now {{payload.status}}.`,
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.SUPPORT_TICKET_RESPONSE,
    name: "Support ticket reply",
    description: "The support case's owner, when ops replies.",
    category: "SUPPORT",
    inApp: {
      subject: "Reply from support",
      body: `{{payload.respondedBy | default: 'Support'}} replied on ${TICKET}{% if payload.message %}: "{{payload.message | truncate: 140}}"{% endif %}`,
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.FEEDBACK_RECEIVED,
    name: "Feedback received",
    description: "Admins, when a user sends product feedback.",
    category: "FEEDBACK",
    inApp: {
      subject: "New feedback",
      body: '{{payload.userName}} sent feedback{% if payload.category %} ({{payload.category}}){% endif %}: "{{payload.message | truncate: 140}}"',
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.MODERATION_REPORT_OUTCOME,
    name: "Moderation report outcome",
    description: "The reporter, when moderation concludes a review.",
    category: "FEEDBACK",
    inApp: {
      subject: "Report update",
      body: "Your report {{payload.reference}} is now {{payload.outcome}}{% if payload.reason %}: {{payload.reason}}{% endif %}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.REVIEW_EXCLUDED_FROM_RATING,
    name: "Review not counted",
    description:
      "The expert, when moderation excludes a client review from their rating.",
    category: "FEEDBACK",
    inApp: {
      subject: "A review no longer counts toward your rating",
      body: "A client review on your profile is now marked 'Not counted in rating'. It stays visible but no longer affects your score.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.PLATFORM_FEEDBACK_UPDATE,
    name: "Feedback status updated",
    description: "The submitter, when product feedback changes status.",
    category: "FEEDBACK",
    inApp: {
      subject: "Feedback update",
      body: "Your feedback is now {{payload.status}}{% if payload.message %}: {{payload.message}}{% endif %}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.NEW_REVIEW_RECEIVED,
    name: "New review",
    description: "The expert, when a review is published.",
    category: "FEEDBACK",
    inApp: {
      subject: "New review",
      body: '{{payload.reviewerName}} left a {{payload.rating}}-star review{% if payload.planTitle %} on {{payload.planTitle}}{% endif %}{% if payload.comment %}: "{{payload.comment | truncate: 140}}"{% endif %}',
      redirect: "dashboardUrl",
    },
  },

  {
    workflowId: W.PRODUCT_REVIEW_RECEIVED,
    name: "New product review",
    description:
      "A digital product's seller: its expert, or its organisation's active catalogue managers, when a buyer first reviews it.",
    category: "FEEDBACK",
    inApp: {
      subject: "New review",
      body: "Your product {{payload.productTitle}} has a new review.",
      redirect: "productUrl",
    },
  },
  {
    workflowId: W.PRODUCT_REVIEW_REPLIED,
    name: "Reply to your review",
    description:
      "A product review's author, when the seller first replies to it.",
    category: "FEEDBACK",
    inApp: {
      subject: "Reply to your review",
      body: "The seller replied to your review of {{payload.productTitle}}.",
      redirect: "productUrl",
    },
  },
  {
    workflowId: W.PRODUCT_REVIEW_REMINDER,
    name: "Rate a product",
    description:
      "A buyer, once, some days after first opening a product they have not reviewed.",
    category: "FEEDBACK",
    inApp: {
      subject: "Rate a product",
      body: "You can rate {{payload.productTitle}} from your library.",
      redirect: "libraryUrl",
    },
  },

  // ── Account & moderation (no opt-out) ───────────────────────────────────
  {
    workflowId: W.VERIFICATION_STATUS_CHANGED,
    name: "Verification status",
    description:
      "The expert. `status` is VERIFIED, REJECTED or NEEDS_INFO (a request for more information).",
    category: null,
    required: true,
    inApp: {
      subject: "Verification update",
      body: "{% case payload.status %}{% when 'VERIFIED' %}Your profile is verified and now visible to clients.{% when 'REJECTED' %}Your profile verification was not approved.{% when 'NEEDS_INFO' %}The reviewer needs more information before your profile can be verified.{% else %}Your profile verification is pending review.{% endcase %}{% if payload.reason %} {{payload.reason}}{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.BLOG_SUBMISSION_STATUS,
    name: "Blog article status",
    description:
      "The expert who submitted an article. `status` is CHANGES_REQUESTED, APPROVED, DECLINED or PUBLISHED.",
    category: null,
    required: true,
    inApp: {
      subject: "Blog article update",
      body: "{% case payload.status %}{% when 'CHANGES_REQUESTED' %}Changes were requested on your article {{payload.title}}.{% when 'APPROVED' %}Your article {{payload.title}} was approved.{% when 'DECLINED' %}Your article {{payload.title}} was declined.{% else %}Your article {{payload.title}} is live on the blog.{% endcase %}{% if payload.message %} {{payload.message}}{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.NEW_EXPERT_APPLICATION,
    name: "Expert application",
    description: "Admins, when someone applies to become an expert.",
    category: null,
    required: true,
    inApp: {
      subject: "New expert application",
      body: "{{payload.applicantName | default: 'An applicant'}}{% if payload.applicantEmail %} ({{payload.applicantEmail}}){% endif %} applied to become an expert.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.MODERATION_WARNING,
    name: "Moderation warning",
    description: "The reported user, after a staff warning (#693).",
    category: null,
    required: true,
    inApp: {
      subject: "Warning",
      body: "You have received a warning from our moderation team{% if payload.reason %}: {{payload.reason}}{% endif %}. Further reports may lead to suspension.",
      redirect: "supportUrl",
    },
  },
  {
    workflowId: W.ACCOUNT_SECURITY_NOTICE,
    name: "Account security notice",
    description:
      "Mandatory account security notices for signup welcome, password changes, linked accounts, two-factor updates and account reinstatement.",
    category: null,
    required: true,
    inApp: {
      subject:
        "{% case payload.kind %}{% when 'WELCOME' %}Welcome to Familiarise{% when 'ORGANIZATION_JOINED' %}You joined an organisation{% when 'PASSWORD_CHANGED' %}Password changed{% when 'ACCOUNT_LINKED' %}Account linked{% when 'TWO_FACTOR_ENABLED' %}Two-factor authentication enabled{% when 'TWO_FACTOR_DISABLED' %}Two-factor authentication turned off{% when 'PASSKEY_ADDED' %}Passkey added{% when 'PASSKEY_REMOVED' %}Passkey removed{% when 'SECURITY_UPDATE' %}Account security update{% when 'ACCOUNT_REINSTATED' %}Account reinstated{% else %}Account security update{% endcase %}",
      body: "{% case payload.kind %}{% when 'WELCOME' %}Welcome to Familiarise! Open your dashboard to explore experts and upcoming sessions.{% when 'ORGANIZATION_JOINED' %}{{payload.message}} You can leave at any time from its pages.{% when 'PASSWORD_CHANGED' %}Your account password was changed. If this was not you, reset your password right away.{% when 'ACCOUNT_LINKED' %}Your account is now linked with {{payload.provider | default: 'a sign-in provider'}}.{% when 'TWO_FACTOR_ENABLED' %}Two-factor authentication is now enabled on your account.{% when 'TWO_FACTOR_DISABLED' %}Two-factor authentication was turned off on your account.{% when 'PASSKEY_ADDED' %}A passkey was added to your account.{% when 'PASSKEY_REMOVED' %}A passkey was removed from your account.{% when 'SECURITY_UPDATE' %}{{payload.message | default: 'Your account security settings were updated.'}}{% when 'ACCOUNT_REINSTATED' %}Your account access has been restored{% if payload.reason %}: {{payload.reason}}{% endif %}.{% else %}Your account security settings were updated.{% endcase %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.CONTENT_REMOVED_NOTICE,
    name: "Content removed",
    description: "The author, when moderation removes their content.",
    category: null,
    required: true,
    inApp: {
      subject: "Your content was removed",
      body: "{{payload.what | default: 'Your content'}} was removed because it did not align with our community guidelines{% if payload.reason %}: {{payload.reason}}{% endif %}.",
      redirect: "supportUrl",
    },
  },
  {
    workflowId: W.ACCOUNT_SUSPENDED,
    name: "Account suspended",
    description: "The suspended user.",
    category: null,
    required: true,
    inApp: {
      subject: "Account suspended",
      body: `Your account is suspended until {{payload.suspendedUntil}}{% if payload.reason %}. Reason: {{payload.reason}}{% endif %}.${CANCELLED_COUNT}`,
      redirect: "supportUrl",
    },
  },
  {
    workflowId: W.ACCOUNT_BANNED,
    name: "Account closed",
    description: "The banned user.",
    category: null,
    required: true,
    inApp: {
      subject: "Account closed",
      body: `Your account has been permanently closed{% if payload.reason %}. Reason: {{payload.reason}}{% endif %}.${CANCELLED_COUNT}`,
      redirect: "supportUrl",
    },
  },
  {
    workflowId: W.GENERAL_ANNOUNCEMENT,
    name: "Announcement",
    description: "Everyone. Admin-authored title and body.",
    category: null,
    inApp: {
      subject: "{{payload.title}}",
      body: "{{payload.content}}",
      redirect: "linkUrl",
    },
  },
  {
    workflowId: W.COMPLIANCE_DEADLINE_ALERT,
    name: "Compliance deadline alert",
    description:
      "Platform admins and operators ahead of a statutory compliance filing or action.",
    category: null,
    required: true,
    inApp: {
      subject: "Compliance deadline approaching",
      body: "{{payload.title | default: 'A statutory compliance obligation'}} is due{% if payload.dueDate %} on {{payload.dueDate}}{% endif %}{% if payload.orgName %} for {{payload.orgName}}{% endif %}.",
      redirect: "dashboardUrl",
    },
  },

  // ── Session recordings & documents ──────────────────────────────────────────────
  {
    workflowId: W.RECORDING_AVAILABLE,
    name: "Recording ready",
    description: "Both parties, once a recording is published.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Recording ready",
      body: "A recording from your {{payload.appointmentType}} is ready to watch.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.RECORDING_FAILED,
    name: "Recording failed",
    description: "The host, when Stream could not save a recording.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Recording failed",
      body: "A recording could not be saved. The call itself was not affected.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.RECORDING_REMOVED,
    name: "Recording removed",
    description: "Attendees, when the expert deletes a session recording.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Recording removed",
      body: '{{payload.expertName}} removed the recording "{{payload.recordingTitle}}" from your session.',
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.RECORDING_EXPIRING,
    name: "Recording expiring",
    description:
      "The host and the learners who can watch it, some days before a recording's retention ends.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Recording expiring soon",
      body: 'The recording "{{payload.recordingTitle}}" can be watched until {{payload.expiresOn}}. After that it is deleted.',
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.UPLOAD_CLOSED,
    name: "Upload not finished",
    description:
      "The uploader, when a recording or product file upload expired or was rejected while they were away.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Upload not finished",
      body: "{% if payload.outcome == 'rejected' %}{{payload.fileName}} for {{payload.target}} could not be used{% if payload.reason %}: {{payload.reason}}{% else %}.{% endif %}{% else %}The upload of {{payload.fileName}} for {{payload.target}} stopped before it finished, so it was cancelled. Upload the file again to add it.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.DOCUMENT_UPLOADED,
    name: "Document shared",
    description: "The other party, when a document is uploaded to a booking.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Document shared",
      body: "{% if payload.uploadedByRole == 'LEARNER' %}{{payload.learnerName}}{% else %}{{payload.expertName}}{% endif %} shared {{payload.fileName}}{% if payload.versionNo > 1 %} (version {{payload.versionNo}}){% endif %}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.DOCUMENT_REVIEWED,
    name: "Document reviewed",
    description: "The uploader, when the expert records a decision.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Document reviewed",
      body: `{{payload.expertName}} {% case payload.reviewStatus %}{% when 'APPROVED' %}approved{% when 'REJECTED' %}declined{% when 'NEEDS_REVISION' %}requested revisions on{% when 'IN_REVIEW' %}is reviewing{% else %}updated{% endcase %} {{payload.originalName}}.{% if payload.reviewNotes %} "{{payload.reviewNotes | truncate: 140}}"{% endif %}`,
      redirect: "dashboardUrl",
    },
  },

  // ── Collaborators ───────────────────────────────────────────────────────
  {
    workflowId: W.COLLABORATOR_INVITED,
    name: "Collaborator invited",
    description: "The invited expert.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Collaboration invite",
      body: "{% if payload.ownerName %}{{payload.ownerName}} invited you{% else %}You are invited{% endif %} to join {{payload.planTitle}} ({{payload.planType | downcase}}) as {{payload.role | downcase | replace: '_', ' '}} with a {{payload.revenueSharePercentage}}% revenue share.{% if payload.expiresOn %} Respond by {{payload.expiresOn}}.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.COLLABORATOR_TERMS_CHANGED,
    name: "Collaborator invitation terms changed",
    description: "The invited expert, when a pending invitation is edited.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Invitation terms changed",
      body: "Your invitation to {{payload.planTitle}} now reads {{payload.role | downcase | replace: '_', ' '}} with a {{payload.revenueSharePercentage}}% revenue share.{% if payload.expiresOn %} Respond by {{payload.expiresOn}}.{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.COLLABORATOR_INVITE_EXPIRING,
    name: "Collaborator invite expiring",
    description: "The invited expert, once, before the invitation lapses.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Invitation lapses soon",
      body: "Your invitation to {{payload.planTitle}} as {{payload.role | downcase | replace: '_', ' '}} lapses{% if payload.expiresOn %} on {{payload.expiresOn}}{% else %} soon{% endif %}. Accept or decline before then.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.COLLABORATOR_ACCEPTED,
    name: "Collaborator accepted",
    description: "The plan's host side.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Invite accepted",
      body: "{{payload.collaboratorName}} accepted your invitation to {{payload.planTitle}} as {{payload.role | downcase | replace: '_', ' '}}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.COLLABORATOR_REMOVED,
    name: "Collaborator removed",
    description:
      "The expert whose invitation was withdrawn or whose place on the team was ended.",
    category: "APPOINTMENTS",
    inApp: {
      subject:
        "{% if payload.pendingInvite %}Invitation withdrawn{% else %}Removed from a plan{% endif %}",
      body: "{% if payload.pendingInvite %}Your invitation to {{payload.planTitle}} ({{payload.planType | downcase}}) was withdrawn{% if payload.ownerName %} by {{payload.ownerName}}{% endif %}.{% else %}You are no longer a collaborator on {{payload.planTitle}} ({{payload.planType | downcase}}).{% endif %}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.COLLABORATOR_DECLINED,
    name: "Collaborator declined",
    description: "The plan's host side, when an invitee declines.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Invite declined",
      body: "{{payload.collaboratorName}} declined your invitation to {{payload.planTitle}} as {{payload.role | downcase | replace: '_', ' '}}.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.COLLABORATOR_WITHDRAWN,
    name: "Collaborator left",
    description: "The plan's host side, when a collaborator leaves the team.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Collaborator left",
      body: "{{payload.collaboratorName}} is no longer on the team of {{payload.planTitle}} ({{payload.planType | downcase}}).",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.COLLABORATOR_INVITE_EXPIRED,
    name: "Collaborator invite expired",
    description:
      "Both the plan's host side and the invitee, when an invitation lapses.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "Collaboration invite expired",
      body: "The collaboration invitation for {{payload.planTitle}}{% if payload.collaboratorName %} ({{payload.collaboratorName}}){% endif %} expired without a response.",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.PLAN_COHOST_JOINED,
    name: "Plan co-host joined",
    description: "Seat holders, when a named co-presenter joins their plan.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "A new co-host",
      body: "{{payload.sentence}}",
      redirect: "dashboardUrl",
    },
  },
  {
    workflowId: W.PLAN_COHOST_LEFT,
    name: "Plan co-host left",
    description: "Seat holders, when a named co-presenter leaves their plan.",
    category: "APPOINTMENTS",
    inApp: {
      subject: "A co-host change",
      body: "{{payload.sentence}}",
      redirect: "dashboardUrl",
    },
  },
];
