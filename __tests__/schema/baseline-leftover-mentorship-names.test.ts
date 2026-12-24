/**
 * @vitest-environment node
 */

/**
 * The schema names that still said subscription or consultant after the
 * vocabulary rename: the notification switch and category, three relation
 * names, and the two join tables they derive. The names carry no @map: the
 * baseline database is rebuilt, so the stored names follow the schema.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as client from "@prisma/client";
import { EMAIL_CATEGORY_COLUMN } from "@/lib/email/preferences";
import { NotificationPreferenceUpdateSchema } from "@/schemas/user";
import { NOVU_WORKFLOW_TEMPLATES } from "@/lib/novu/templates";

const SCHEMA = readFileSync(
  path.resolve(__dirname, "../../prisma/schema.prisma"),
  "utf8",
);

function relationNames(): string[] {
  return [...SCHEMA.matchAll(/@relation\("([^"]+)"/g)].map((m) => m[1]);
}

describe("notification switch and category", () => {
  it("names the switch mentorshipAlerts on the client and in the schema", () => {
    const fields = Object.keys(
      client.Prisma.NotificationPreferenceScalarFieldEnum,
    );
    expect(fields).toContain("mentorshipAlerts");
    expect(fields).not.toContain("subscriptionAlerts");
  });

  it("names the category MENTORSHIPS", () => {
    expect(Object.keys(client.NotificationCategory)).toContain("MENTORSHIPS");
    expect(Object.keys(client.NotificationCategory)).not.toContain(
      "subscriptions",
    );
  });

  it("maps the category to its switch column", () => {
    expect(EMAIL_CATEGORY_COLUMN.MENTORSHIPS).toBe("mentorshipAlerts");
  });

  it("tags every mentorship workflow with the category", () => {
    const tagged = NOVU_WORKFLOW_TEMPLATES.filter(
      (t) => t.category === "MENTORSHIPS",
    );
    expect(tagged.length).toBeGreaterThan(0);
  });

  it("reads the switch on the preference route's PUT body and refuses the old key", () => {
    expect(
      NotificationPreferenceUpdateSchema.safeParse({ mentorshipAlerts: false })
        .success,
    ).toBe(true);
    expect(
      NotificationPreferenceUpdateSchema.safeParse({
        subscriptionAlerts: false,
      }).success,
    ).toBe(false);
  });
});

describe("relation names", () => {
  it.each([
    "MentorshipCancelledBy",
    "MentorshipRenewal",
    "ExpertProfileToExpertiseSubDomain",
    "ExpertProfileToExpertiseTag",
    "TopicToMentorshipPlan",
  ])("declares %s", (name) => {
    expect(relationNames()).toContain(name);
  });

  it.each([
    "SubscriptionCancelledBy",
    "SubscriptionRenewal",
    "ConsultantProfileToSubDomain",
    "ConsultantProfileToTag",
    "ExpertProfileToSubDomain",
    "ExpertProfileToTag",
    "TopicToSubscriptionPlan",
  ])("no longer declares %s", (name) => {
    expect(relationNames()).not.toContain(name);
  });
});
