/**
 * @vitest-environment node
 */

/**
 * No certificate is ever issued, so a webinar or class neither offers the
 * toggle, nor promises one at checkout or on a card, nor lets a client switch
 * the stored flag on.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/content-validation-stub.vt")
    >("../fixtures/content-validation-stub.vt"),
);

vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { webinarIncludes } from "@/app/checkout/plans/adapters/use-webinar-checkout";
import { classIncludes } from "@/app/checkout/plans/adapters/use-class-checkout";
import { PlanIncludes } from "@/app/checkout/plans/components/PlanIncludes";
import {
  CLASS_MANIFEST,
  WEBINAR_MANIFEST,
} from "@/components/offerings/editor/manifests";
import { ClassPlanBodySchema, WebinarPlanBodySchema } from "@/schemas/plans";
import { programFacts } from "@/lib/explore/program-facts";
import type { Program } from "@/lib/explore/programs";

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

  it("counts a late joiner's own sessions beside the class's total", () => {
    const plan = {
      whatsIncluded: [],
      sessionDurationInHours: 1.5,
      materialProvided: null,
      recordingEnabled: false,
    };
    expect(classIncludes(plan, 4, 2, 2)).toContain(
      "2 of the class's 4 sessions (3 hours)",
    );
    expect(classIncludes(plan, 4, 2, 4)).toContain(
      "4 total sessions (6 hours)",
    );
  });

  it("attributes the listed lines to the expert", () => {
    const html = renderToStaticMarkup(
      createElement(PlanIncludes, {
        lines: webinarIncludes(stored("webinar")),
      }),
    );
    expect(html).toContain("As stated by the expert");
    expect(html).toContain("<li>Slides</li>");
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
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.certificateProvided).toBe(false);
  });

  it("parse a sent true to false for a class", () => {
    const parsed = ClassPlanBodySchema.partial().safeParse({
      certificateProvided: true,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.certificateProvided).toBe(false);
  });

  it("leave an omitted flag omitted so an edit does not touch the stored value", () => {
    const parsed = WebinarPlanBodySchema.partial().safeParse({ title: "x" });
    expect(parsed.success).toBe(true);
    expect(parsed.success && "certificateProvided" in parsed.data).toBe(false);
  });
});
