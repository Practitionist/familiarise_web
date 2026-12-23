// @vitest-environment node

/** A person never reads "subscription" for a mentorship in a bell, an email or a setting. */

// The templates reach prisma for recipient timezones; nothing here does.
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));

import * as React from "react";
import { expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import AppointmentBookedEmail from "@/emails/booking/AppointmentBookedEmail";
import TrialAndSubscriptionEmail, {
  trialAndSubscriptionSubject,
} from "@/emails/booking/TrialAndSubscriptionEmail";
import TrialScheduledEmail from "@/emails/booking/TrialScheduledEmail";
import { planTypeWord } from "@/lib/labels/plan-labels";
import { SERVICE_EMAILS_PHRASE } from "@/lib/notifications/required-notices";
import { CATEGORY_SWITCH } from "@/lib/notifications/switch-labels";
import { appointmentTypeLabel } from "@/lib/novu/humanize";
import {
  NOVU_WORKFLOW_TEMPLATES,
  allWorkflowDtos,
} from "@/lib/novu/templates";

const RETIRED_WORD = /subscri/i;

/** Liquid and backticked field names are code; what is left is what a person reads. */
const read = (text: unknown) =>
  String(text ?? "").replace(/\{%.*?%\}|\{\{.*?\}\}|`[^`]*`/g, " ");

it("no Novu workflow or template says it", () => {
  // The workflow id is a wire name that no reader sees.
  const texts = allWorkflowDtos().flatMap((dto) => {
    const { subject, body } = dto.steps[0]?.controlValues as {
      subject?: string;
      body?: string;
    };
    return [dto.name, dto.description, subject, body];
  });
  for (const t of NOVU_WORKFLOW_TEMPLATES) {
    texts.push(t.name, t.description);
  }

  expect(texts.map(read).filter((t) => RETIRED_WORD.test(t))).toEqual([]);
});

it("no switch, service list or type label says it", () => {
  const texts = [
    ...Object.values(CATEGORY_SWITCH).flatMap((s) => [s.label, s.description]),
    SERVICE_EMAILS_PHRASE,
    appointmentTypeLabel("MENTORSHIP"),
    planTypeWord("MENTORSHIP"),
  ];

  expect(texts.filter((t) => RETIRED_WORD.test(t))).toEqual([]);
});

it("no mentorship or trial email says it", () => {
  const dashboardUrl = "https://app.test/dashboard";
  const planTitle = "Interview prep";
  const emails = [
    React.createElement(TrialAndSubscriptionEmail, {
      kind: "SUBSCRIPTION_STARTED",
      planTitle,
      consultantName: "Ravi",
      dashboardUrl,
    }),
    React.createElement(AppointmentBookedEmail, {
      role: "consultant",
      recipientName: "Ravi",
      otherPartyName: "Asha",
      planTitle,
      appointmentType: planTypeWord("MENTORSHIP"),
      startsAtText: null,
      subscribed: true,
      dashboardUrl,
    }),
    React.createElement(TrialScheduledEmail, {
      role: "consultee",
      recipientName: "Asha",
      otherPartyName: "Ravi",
      planTitle,
      startsAtText: "Tue, 15 Sep 2026 at 4:30 PM IST",
      awaitingPayment: false,
      dashboardUrl,
    }),
  ].map((e) => renderToStaticMarkup(e));
  emails.push(
    trialAndSubscriptionSubject({ kind: "SUBSCRIPTION_STARTED", planTitle }),
  );

  expect(emails.filter((t) => RETIRED_WORD.test(t))).toEqual([]);
});
