/**
 * @jest-environment node
 */

/**
 * The product drops of the cutover baseline: replay resale, the rating prompt,
 * the remedy-choice stamps, three newsletter sources, the dead organisation,
 * meeting, notification, overage, document and plan columns, three dead
 * models, and the enum values with no writer. Each is gone from the schema,
 * the sidecar and production source.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(__dirname, "../..");
const SCHEMA = readFileSync(path.join(ROOT, "prisma/schema.prisma"), "utf8");
const CHECKS = readFileSync(
  path.join(ROOT, "prisma/sql/check-constraints.sql"),
  "utf8",
);

function block(kind: "model" | "enum", name: string): string | null {
  const match = new RegExp(
    `^${kind} ${name} \\{\\n([\\s\\S]*?)\\n\\}`,
    "m",
  ).exec(SCHEMA);
  return match ? match[1] : null;
}

function fieldNames(body: string): string[] {
  return body
    .split("\n")
    .map((line) => /^\s{2}([a-zA-Z]\w*)\s/.exec(line)?.[1])
    .filter((name): name is string => name !== undefined);
}

function enumValues(name: string): string[] {
  const body = block("enum", name);
  if (body === null) throw new Error(`enum ${name} is not declared`);
  return body
    .split("\n")
    .map((line) => /^\s{2}([A-Z][A-Z0-9_]*)\b/.exec(line)?.[1])
    .filter((value): value is string => value !== undefined);
}

describe("dropped models and enum types", () => {
  it.each([
    "RecordingPurchase",
    "RegularTime",
    "PlanEndChoice",
    "MeetingAttendance",
  ])("model %s is gone", (name) => {
    expect(block("model", name)).toBeNull();
  });

  it.each([
    "RecordingListingStatus",
    "RecordingPurchaseStatus",
    "ParentEntityType",
    "NotificationRoutingMode",
    "PlanEndChoiceStatus",
    "SupportThreadCategory",
    "WalletReason",
    "WebinarStatus",
    "ClassStatus",
  ])("enum %s is gone", (name) => {
    expect(block("enum", name)).toBeNull();
  });

  it("the webinar and class lifecycles share one enum", () => {
    expect(enumValues("ScheduledEventStatus")).toEqual([
      "DRAFT",
      "SCHEDULED",
      "COMPLETED",
      "CANCELLED",
    ]);
    expect(block("model", "Webinar")).toMatch(/ScheduledEventStatus/);
    expect(block("model", "Class")).toMatch(/ScheduledEventStatus/);
  });
});

describe("dropped columns", () => {
  const DROPPED: Record<string, string[]> = {
    Recording: [
      "listingStatus",
      "listPricePaise",
      "listingTitle",
      "listingDescription",
      "tags",
      "slug",
      "publishedAt",
      "unpublishedAt",
      "previewClipUrl",
      "previewClipDuration",
      "previewTranscript",
      "previewClipStoragePath",
      "consentAttestedAt",
      "consentAttestedById",
      "consentAttestedBy",
      "purchases",
    ],
    User: ["recordingPurchases", "recordingsConsentAttested"],
    SupportFlowOutcome: ["helpfulRating"],
    AppointmentOccurrence: [
      "replacementRefundChosenAt",
      "replacementMovedAt",
      "attendances",
    ],
    Organization: [
      "isGCC",
      "parentCountry",
      "parentEntityType",
      "aatoAboveEinvoiceThreshold",
      "billingContactName",
      "billingContactEmail",
      "billingContactPhone",
      "supportContactName",
      "defaultRefundPolicy",
    ],
    BookingUtilization: [
      "platformBpsAtBooking",
      "orgBpsAtBooking",
      "consultantBpsAtBooking",
    ],
    UsageLedgerEntry: ["minutesConsumed"],
    DataBreach: ["principalNotificationChannel", "principalNotificationNote"],
    OrgWorkspaceProfile: ["notificationRoutingMode"],
    Mentorship: [
      "lastRolledAt",
      "rollPausedAt",
      "regularTimes",
      "planEndChoice",
    ],
    Meeting: ["passcode", "hostKeys", "attendances"],
    MeetingPresence: ["closedByEnd"],
    Referral: ["refereeRewardPaidAt", "referrerRewardPaidAt"],
    ReferralCode: ["referrerRewardPaise", "refereeRewardPaise"],
    OverageEvent: ["lastChargeAttemptAt", "chargeAttemptCount"],
    WebhookEndpoint: ["createdByMembershipId"],
    AppointmentDocument: ["missingDetectedAt", "fileUrl"],
    PlanMaterial: ["missingDetectedAt", "fileUrl"],
    ProfileVerificationDocument: ["fileUrl"],
    SsoProvider: ["samlConfig"],
    NotificationPreference: [
      "pushEnabled",
      "mentions",
      "directMessages",
      "updates",
      "marketingEmails",
    ],
    PlatformVideoConfig: ["updatedById"],
    MentorshipPlan: ["totalHours"],
    ClassPlan: ["totalHours"],
    MaintenanceRemediation: ["appointmentIds"],
    Program: ["allowedCategories"],
  };

  it.each(Object.entries(DROPPED))(
    "%s no longer declares its dropped fields",
    (model, fields) => {
      const body = block("model", model);
      expect(body).not.toBeNull();
      const declared = fieldNames(body as string);
      expect(fields.filter((field) => declared.includes(field))).toEqual([]);
    },
  );

  it("OverageEvent has no index on the dropped attempt stamp", () => {
    expect(block("model", "OverageEvent")).not.toMatch(/lastChargeAttemptAt/);
  });
});

describe("dropped enum values", () => {
  const REMOVED: Record<string, string[]> = {
    SupportCaseEventKind: ["DUPLICATE_CLOSED"],
    NotificationOutboxKind: ["BROADCAST"],
    LedgerTransactionKind: ["GRANT"],
    Platform: ["ZOOM", "GOOGLE_MEET", "MICROSOFT_TEAMS"],
    PaymentGateway: ["DODO_PAYMENTS", "CARD"],
    ReferralStatus: ["QUALIFIED", "REWARDED", "FRAUDULENT"],
    OverageChargeStatus: ["BLOCKED"],
    NewsletterMailingListMemberSource: ["LANDING_PAGE", "BLOG", "IMPORT"],
  };

  it.each(Object.entries(REMOVED))(
    "%s no longer has its removed values",
    (name, values) => {
      const present = enumValues(name);
      expect(values.filter((value) => present.includes(value))).toEqual([]);
    },
  );

  it("keeps the values the code still writes", () => {
    expect(enumValues("Platform")).toEqual(["STREAM", "CUSTOM"]);
    expect(enumValues("PaymentGateway")).toEqual(["STRIPE", "RAZORPAY"]);
    expect(enumValues("NewsletterMailingListMemberSource")).toEqual([
      "FOOTER",
      "USE_CASE_PAGE",
    ]);
  });
});

describe("the sidecar", () => {
  it("names no dropped constraint, table or column", () => {
    for (const gone of [
      "occurrence_replacement_stamps_on_miss",
      "Recording_storage_and_publish_check",
      "replacementRefundChosenAt",
      "replacementMovedAt",
      "listingStatus",
      "listPricePaise",
      "consentAttestedAt",
      "RegularTime",
      "regular_time_",
      "PlanEndChoice",
      "plan_end_choice_",
      "lastChargeAttemptAt",
    ]) {
      expect({ gone, named: CHECKS.includes(gone) }).toEqual({
        gone,
        named: false,
      });
    }
  });

  it("keeps the storage arm of the recording check under its new name", () => {
    expect(CHECKS).toContain('ADD CONSTRAINT "Recording_storage_check"');
  });
});

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "node_modules" ? [] : sourceFiles(full);
    }
    return /\.(ts|tsx|mts)$/.test(entry.name) ? [full] : [];
  });
}

describe("production source", () => {
  const NAMES = [
    "helpfulRating",
    "rateFlowOutcome",
    "replacementRefundChosenAt",
    "replacementMovedAt",
    "defaultRefundPolicy",
    "RecordingPurchase",
    "recordingPurchase",
    "recordings-previews",
    "RECORDING_PREVIEWS_BUCKET",
    "missingDetectedAt",
    "closedByEnd",
    "meetingAttendance",
    "regularTime",
    "planEndChoice",
    "CLASS_EVENT_ALLOWED_FROM",
  ];

  it("no longer names a dropped identifier", () => {
    const files = [
      "app",
      "lib",
      "actions",
      "components",
      "hooks",
      "jobs",
      "utils",
      "schemas",
      "types",
      "scripts",
      "prisma/seedFiles",
    ].flatMap((dir) => sourceFiles(path.join(ROOT, dir)));
    const hits = files.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return NAMES.filter((name) => text.includes(name)).map(
        (name) => `${path.relative(ROOT, file)}: ${name}`,
      );
    });
    expect(hits).toEqual([]);
  });

  it("serves no rating route", () => {
    expect(existsSync(path.join(ROOT, "app/api/support/flow-outcomes"))).toBe(
      false,
    );
  });
});
