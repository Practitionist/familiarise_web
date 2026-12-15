/**
 * @jest-environment node
 */

/**
 * No certificate is ever issued, so a webinar or class neither offers the
 * toggle, nor promises one at checkout or on a card, nor lets a client switch
 * the stored flag on.
 */

const mockTx = {
  webinarPlan: { update: jest.fn() },
  webinar: {
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    findUniqueOrThrow: jest.fn(),
  },
  bookingStatusHistory: { create: jest.fn() },
};
const transaction = jest.fn();

jest.mock("next/cache", () => ({
  revalidateTag: jest.fn(),
  revalidatePath: jest.fn(),
}));

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (...args: unknown[]) => transaction(...args),
    webinarPlan: { findUnique: jest.fn() },
    expertProfile: { findUnique: jest.fn() },
    webinar: { findFirst: jest.fn() },
    orgMembership: { count: jest.fn() },
  },
}));

jest.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: jest.fn().mockResolvedValue({ user: { id: "user-1" } }),
}));

jest.mock("../../utils/contentValidation", () =>
  jest.requireActual("../fixtures/content-validation-stub"),
);

jest.mock("../../lib/topics", () => ({
  __esModule: true,
  findOrCreateTopics: jest.fn().mockResolvedValue(["topic-1"]),
  transformNestedPlanTopics: jest.fn((row: unknown) => row),
}));

jest.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));

import "../fixtures/host-slots-free";
import prisma from "@/lib/prisma";
import { PATCH as webinarPatch } from "@/app/api/bookings/webinars/crud-with-plan/route";
import { webinarIncludes } from "@/app/checkout/plans/adapters/use-webinar-checkout";
import { classIncludes } from "@/app/checkout/plans/adapters/use-class-checkout";
import {
  CLASS_MANIFEST,
  WEBINAR_MANIFEST,
} from "@/components/offerings/editor/manifests";
import { ClassPlanBodySchema, WebinarPlanBodySchema } from "@/schemas/plans";
import { programFacts } from "@/lib/explore/program-facts";
import type { Program } from "@/lib/explore/programs";

const base = prisma as unknown as Record<string, Record<string, jest.Mock>>;

const PLAN = {
  id: "plan-1",
  expertProfileId: "cp-1",
  expertProfile: { id: "cp-1", userId: "user-1" },
  durationInHours: 1,
  topics: [],
  webinars: [],
};

function request(body: unknown) {
  return { json: async () => body } as unknown as Parameters<
    typeof webinarPatch
  >[0];
}

const stored = (kind: "webinar" | "class") =>
  ({
    whatsIncluded: ["Slides"],
    recordingEnabled: true,
    materialProvided: "Workbook",
    sessionDurationInHours: 1,
    certificateProvided: true,
    kind,
  }) as never;

describe("checkout summary for a plan stored with certificateProvided true", () => {
  it("lists no certificate line on a webinar", () => {
    const lines = webinarIncludes(stored("webinar"));
    expect(lines).toEqual(["Slides", "Recording access"]);
  });

  it("lists no certificate line on a class", () => {
    const lines = classIncludes(stored("class"), 8, 2);
    expect(lines.join("|")).not.toMatch(/certificate/i);
    expect(lines).toContain("Course materials");
  });
});

describe("explore card for a plan stored with certificateProvided true", () => {
  it("lists no certificate among the includes", () => {
    const klass = {
      type: "class",
      totalSessions: 12,
      durationInMonths: 3,
      level: "BEGINNER",
      language: "Hindi",
      recordingEnabled: true,
      certificateProvided: true,
      classes: [],
    } as unknown as Program;
    expect(
      programFacts(klass, new Date("2026-11-09T06:00:00Z")).includes,
    ).toEqual(["Recording included"]);
  });
});

describe("plan forms", () => {
  it.each([
    ["webinar", WEBINAR_MANIFEST],
    ["class", CLASS_MANIFEST],
  ])("the %s form has no certificate control", (_name, manifest) => {
    const fields = manifest.sections.flatMap((s) => s.fields);
    expect(fields.map((f) => f.name)).not.toContain("certificateProvided");
    const copy = JSON.stringify(
      manifest.sections.map((s) => [
        s.title,
        s.description,
        s.fields.map((f) => [f.label, f.description]),
      ]),
    );
    expect(copy).not.toMatch(/certificate/i);
  });
});

describe("plan request bodies", () => {
  const webinarBody = {
    title: "A valid webinar title",
    description: "A description long enough to pass the checks here.",
    pricePaise: 0,
    durationInHours: 1,
    maxParticipants: 10,
    topics: ["t"],
    certificateProvided: true,
  };

  it("parse a sent true to false for a webinar", () => {
    const parsed = WebinarPlanBodySchema.partial().safeParse(webinarBody);
    expect(parsed.success && parsed.data.certificateProvided).toBe(false);
  });

  it("parse a sent true to false for a class", () => {
    const parsed = ClassPlanBodySchema.partial().safeParse({
      certificateProvided: true,
    });
    expect(parsed.success && parsed.data.certificateProvided).toBe(false);
  });

  it("leave an omitted flag omitted so an edit does not touch the stored value", () => {
    const parsed = WebinarPlanBodySchema.partial().safeParse({ title: "x" });
    expect(parsed.success && "certificateProvided" in parsed.data).toBe(false);
  });
});

describe("webinar plan route", () => {
  beforeEach(() => {
    mockTx.webinarPlan.update.mockReset();
    transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      callback(mockTx),
    );
    base.webinarPlan.findUnique.mockResolvedValue(PLAN);
    base.webinar.findFirst.mockResolvedValue({
      id: "web-1",
      status: "SCHEDULED",
      appointment: null,
    });
    mockTx.webinarPlan.update.mockResolvedValue(PLAN);
    mockTx.webinar.findUnique.mockResolvedValue({
      id: "web-1",
      status: "SCHEDULED",
      appointment: null,
    });
  });

  it("stores false when PATCH is sent true", async () => {
    const response = await webinarPatch(
      request({ id: "plan-1", webinarId: "web-1", certificateProvided: true }),
    );
    expect(response.status).toBe(200);
    const data = mockTx.webinarPlan.update.mock.calls[0][0].data;
    expect(data.certificateProvided).toBe(false);
  });

  it("does not write the flag when PATCH omits it", async () => {
    const response = await webinarPatch(
      request({ id: "plan-1", webinarId: "web-1", title: "Renamed" }),
    );
    expect(response.status).toBe(200);
    const data = mockTx.webinarPlan.update.mock.calls[0][0].data;
    expect("certificateProvided" in data).toBe(false);
  });

  it("stores false on an organisation-hosted plan edited by an active expert member", async () => {
    base.webinarPlan.findUnique.mockResolvedValue({
      ...PLAN,
      organizationId: "org-1",
    });
    base.orgMembership.count.mockResolvedValue(1);
    const response = await webinarPatch(
      request({ id: "plan-1", webinarId: "web-1", certificateProvided: true }),
    );
    expect(response.status).toBe(200);
    const data = mockTx.webinarPlan.update.mock.calls[0][0].data;
    expect(data.certificateProvided).toBe(false);
  });
});
