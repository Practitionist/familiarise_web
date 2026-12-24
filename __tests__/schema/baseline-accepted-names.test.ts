/**
 * @vitest-environment node
 */

/**
 * The accepted names of the cutover baseline (AC-J2 to J6, J9, J11 to J14):
 * each new name is declared, each old one is gone, none carries a @map, and
 * every enum sits after the first model that uses it.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import * as client from "@prisma/client";

const SCHEMA = readFileSync(
  path.resolve(__dirname, "../../prisma/schema.prisma"),
  "utf8",
);

function block(kind: "model" | "enum", name: string): string | null {
  const match = new RegExp(
    `^${kind} ${name} \\{\\n([\\s\\S]*?)\\n\\}`,
    "m",
  ).exec(SCHEMA);
  return match ? match[1] : null;
}

function fields(model: string): string[] {
  const body = block("model", model);
  if (body === null) throw new Error(`model ${model} is not declared`);
  return body
    .split("\n")
    .map((line) => /^\s{2}([a-zA-Z]\w*)\s/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

describe("renamed fields", () => {
  it.each([
    ["Appointment", "payments", "payment"],
    ["Appointment", "waitlistEntries", "eventWaitlist"],
    ["Appointment", "feedbackEntries", "supportFeedback"],
    ["AppointmentOccurrence", "feedbackEntries", "feedback"],
    ["User", "educations", "education"],
    ["User", "platformFeedbackEntries", "platformFeedback"],
    ["User", "appointmentFeedbackEntries", "appointmentFeedback"],
    ["Organization", "appointmentFeedbackEntries", "appointmentFeedback"],
    ["Organization", "trials", "trialsByOrg"],
    ["Organization", "referrals", "referralsByOrg"],
    ["Organization", "appointments", "appointmentsByOrg"],
    ["Organization", "recordings", "recordingsByOrg"],
    ["Organization", "planMaterials", "planMaterialsByOrg"],
    ["Organization", "digitalProducts", "digitalProductsByOrg"],
    ["Consultation", "cancelledById", "cancelledBy"],
    ["Mentorship", "cancelledById", "cancelledBy"],
    ["ConsumerInvoice", "suppliedAt", "supplyDate"],
    ["OrganizationInvoice", "irpAcknowledgedAt", "ackDate"],
    ["CreditNote", "irpAcknowledgedAt", "ackDate"],
    ["BillingSubscription", "nextInvoiceAt", "nextInvoiceDate"],
    ["ExpertProfile", "learnersHelpedCount", "totalMenteesHelped"],
  ])("%s.%s replaces %s", (model, now, was) => {
    expect(fields(model)).toContain(now);
    expect(fields(model)).not.toContain(was);
  });
});

describe("renamed models and enums", () => {
  it.each(["ExpertiseDomain", "ExpertiseSubDomain", "ExpertiseTag"])(
    "model %s is declared",
    (name) => {
      expect(block("model", name)).not.toBeNull();
    },
  );

  it.each(["Domain", "SubDomain", "Tag"])("model %s is gone", (name) => {
    expect(block("model", name)).toBeNull();
  });

  it("names the meeting provider enum and drops Platform", () => {
    expect(Object.keys(client.MeetingProvider)).toEqual(["STREAM", "CUSTOM"]);
    expect(block("enum", "Platform")).toBeNull();
  });

  it("upper-cases the notification category", () => {
    expect(Object.keys(client.NotificationCategory)).toEqual([
      "APPOINTMENTS",
      "PAYMENTS",
      "MENTORSHIPS",
      "TRIALS",
      "SUPPORT",
      "FEEDBACK",
      "ORG_BILLING",
      "ORG_MEMBERSHIP",
      "ORG_PROGRAM",
    ]);
  });

  it("gives the renamed models and enums no @map", () => {
    for (const name of [
      "ExpertiseDomain",
      "ExpertiseSubDomain",
      "ExpertiseTag",
    ]) {
      expect(block("model", name)).not.toMatch(/@@map/);
    }
    for (const name of ["Consultation", "Mentorship"]) {
      expect(block("model", name)).not.toMatch(/cancelledById[^\n]*@map/);
    }
  });
});

describe("enum order", () => {
  it("declares every enum after the first model that uses it", () => {
    const blocks = [
      ...SCHEMA.matchAll(/^(model|enum|type|view)\s+(\w+)\s*\{/gm),
    ].map((m) => ({ kind: m[1], name: m[2], at: m.index ?? 0 }));
    const models = blocks.filter((b) => b.kind !== "enum");
    const offenders: string[] = [];
    for (const e of blocks.filter((b) => b.kind === "enum")) {
      const user = models.find((m) => {
        const end = SCHEMA.indexOf("\n}\n", m.at);
        return SCHEMA.slice(m.at, end)
          .split("\n")
          .slice(1)
          .some((line) => {
            const type = line.trim().split(/\s+/)[1];
            return type !== undefined && type.replace(/[?[\]]/g, "") === e.name;
          });
      });
      if (user && e.at < user.at) offenders.push(`${e.name} (${user.name})`);
    }
    expect(offenders).toEqual([]);
  });
});
