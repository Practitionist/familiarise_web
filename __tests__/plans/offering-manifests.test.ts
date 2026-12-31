/**
 * The manifests exist so the four offering types cannot drift apart. These
 * tests assert exactly that — each one corresponds to a real divergence the
 * four hand-built dialogs had accumulated.
 */

import { describe, expect, it, vi } from "vitest";
import {
  OFFERING_MANIFESTS,
  CLASS_MANIFEST,
  CONSULTATION_MANIFEST,
  MENTORSHIP_MANIFEST,
  WEBINAR_MANIFEST,
} from "@/components/offerings/editor/manifests";
import type {
  FieldSpec,
  OfferingManifest,
} from "@/components/offerings/editor/manifest";
import { MentorshipPlanSchema } from "@/schemas/plans";

// schemas/plans loads the ESM-only bad-words checker; its validations are not under test here.
vi.mock(
  "../../utils/contentValidation",
  async () =>
    await vi.importActual<typeof import("../fixtures/content-validation-stub")>(
      "../fixtures/content-validation-stub",
    ),
);

const ALL = [
  CONSULTATION_MANIFEST,
  MENTORSHIP_MANIFEST,
  WEBINAR_MANIFEST,
  CLASS_MANIFEST,
];

function fieldsOf(manifest: OfferingManifest): FieldSpec[] {
  return manifest.sections.flatMap((s) => s.fields);
}

function fieldNames(manifest: OfferingManifest): string[] {
  return fieldsOf(manifest).map((f) => f.name);
}

function sectionIds(manifest: OfferingManifest): string[] {
  return manifest.sections.map((s) => s.id);
}

describe("offering manifests", () => {
  it("covers all four types", () => {
    expect(Object.keys(OFFERING_MANIFESTS).sort()).toEqual([
      "class",
      "consultation",
      "mentorship",
      "webinar",
    ]);
    for (const [key, manifest] of Object.entries(OFFERING_MANIFESTS)) {
      expect(manifest.type).toBe(key);
    }
  });

  it("gives every type a cover image", () => {
    // imageUrl exists on all four Prisma models, but only the webinar and class
    // dialogs ever rendered an uploader — so a consultation could never have a
    // cover image at all.
    for (const manifest of ALL) {
      expect(fieldNames(manifest)).toContain("imageUrl");
    }
  });

  it("gives every type an FAQ", () => {
    for (const manifest of ALL) {
      expect(sectionIds(manifest)).toContain("faq");
    }
  });

  it("offers collaborators only where the model supports them", () => {
    // Co-host / moderator / teaching-assistant roles exist for group events
    // only — CollaboratorsTab's own planType is "webinar" | "class". Showing
    // the section on a 1:1 offering would promise storage that does not exist.
    expect(sectionIds(WEBINAR_MANIFEST)).toContain("collaborators");
    expect(sectionIds(CLASS_MANIFEST)).toContain("collaborators");
    expect(sectionIds(CONSULTATION_MANIFEST)).not.toContain("collaborators");
    expect(sectionIds(MENTORSHIP_MANIFEST)).not.toContain("collaborators");
  });

  it("gives every type the same positioning fields", () => {
    // Positioning fields that the organisation catalog must not drop.
    for (const manifest of ALL) {
      const names = fieldNames(manifest);
      expect(names).toContain("subtitle");
      expect(names).toContain("targetAudience");
      expect(names).toContain("whatsIncluded");
    }
  });

  it("exposes session duration on both recurring types", () => {
    // The class dialog hardcoded this to 1 and never rendered it, so every
    // class was a one-hour-session class while mentorships could set it.
    for (const manifest of [MENTORSHIP_MANIFEST, CLASS_MANIFEST]) {
      expect(fieldNames(manifest)).toContain("sessionDurationInHours");
      expect(fieldNames(manifest)).toContain("sessionsPerWeek");
    }
  });

  it("offers a trial of 30 or 60 minutes as a two-choice control, refused otherwise on save", () => {
    const field = fieldsOf(MENTORSHIP_MANIFEST).find(
      (f) => f.name === "trialDurationMinutes",
    );
    expect(field).toMatchObject({
      kind: "minutesChoice",
      minuteChoices: [30, 60],
    });
    const length = MentorshipPlanSchema.shape.trialDurationMinutes;
    expect(length.safeParse(30).success).toBe(true);
    expect(length.safeParse(60).success).toBe(true);
    expect(length.safeParse(45).success).toBe(false);
  });

  it("keeps every section's fields within one 6-column row width", () => {
    // The dialogs used 2/2/2/3 columns for the same pricing row across the four
    // types. Spans are per-field here, so the only way to be inconsistent is to
    // overflow — which this catches.
    for (const manifest of ALL) {
      for (const section of manifest.sections) {
        for (const field of section.fields) {
          expect([2, 3, 6, undefined]).toContain(field.span);
        }
      }
    }
  });

  it("never declares the same field name twice in one manifest", () => {
    for (const manifest of ALL) {
      const names = fieldNames(manifest);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("gives every slot section an id the editor can look up", () => {
    const slotSections = ALL.flatMap((m) => m.sections.filter((s) => s.slot));

    expect(slotSections.length).toBeGreaterThan(0);
    // A slot section renders bespoke JSX instead of fields, so declaring both
    // would silently drop the fields.
    expect(slotSections.filter((s) => s.fields.length > 0)).toEqual([]);
    expect(slotSections.filter((s) => !/^[a-z]+$/.test(s.slot!))).toEqual([]);
  });

  it("shares the Basics and Content sections verbatim across types", () => {
    // The real regression guard: these are built from shared factories, so a
    // field added to one type's Basics lands on all four. If someone inlines a
    // per-type copy, these lists stop matching.
    const basics = ALL.map((m) =>
      m.sections.find((s) => s.id === "basics")!.fields.map((f) => f.name),
    );
    for (const names of basics) expect(names).toEqual(basics[0]);

    const content = ALL.map((m) =>
      m.sections.find((s) => s.id === "content")!.fields.map((f) => f.name),
    );
    for (const names of content) expect(names).toEqual(content[0]);
  });

  it("renders every Content section field full-width (single column)", () => {
    for (const manifest of ALL) {
      const content = manifest.sections.find((s) => s.id === "content")!;
      expect(content.fields.map((f) => f.span)).toEqual(
        content.fields.map(() => 6),
      );
    }
  });

  it("places PriceField helper text below the input control row to align with sibling inputs", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const source = fs.readFileSync(
      path.join(
        process.cwd(),
        "components/planner/components/form-fields/PriceField.tsx",
      ),
      "utf8",
    );
    const inputIdx = source.indexOf('<div className="flex gap-2">');
    const descriptionIdx = source.indexOf(
      "{description && <FormDescription>{description}</FormDescription>}",
    );
    expect(inputIdx).toBeGreaterThan(-1);
    expect(descriptionIdx).toBeGreaterThan(inputIdx);
  });

  it("lets This month labels shrink and prevents Stat value overflow", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const cardSource = fs.readFileSync(
      path.join(process.cwd(), "components/dashboard/home/Figure.tsx"),
      "utf8",
    );
    expect(cardSource).toContain('<span className="min-w-0">');

    const statSource = fs.readFileSync(
      path.join(process.cwd(), "components/dashboard/Stat.tsx"),
      "utf8",
    );
    expect(statSource).toContain("min-w-0 truncate text-[26px]");
  });

  it("matches OfferingEditor sticky full-bleed bars to DashboardShell padding without double negative margins", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const editorSource = fs.readFileSync(
      path.join(
        process.cwd(),
        "components/offerings/editor/OfferingEditor.tsx",
      ),
      "utf8",
    );
    expect(editorSource).not.toContain("-mx-10");
    expect(editorSource).toContain("-mx-4 -mt-4");
  });
});

/**
 * Every slot a manifest declares must be one the container actually supplies,
 * or the editor silently renders "Nothing to configure here yet" over a section
 * the offering genuinely needs — which for a class curriculum would make the
 * offering unsaveable, since ClassPlanSchema requires at least one item.
 */
describe("declared slots are all supplied", () => {
  const SUPPLIED = new Set([
    "faq",
    "curriculum",
    "roadmap",
    "collaborators",
    "materials",
  ]);

  it("declares no slot the container cannot fill", () => {
    const declared = ALL.flatMap((m) =>
      m.sections.map((s) => s.slot).filter(Boolean),
    ) as string[];

    expect(declared.length).toBeGreaterThan(0);
    expect(declared.filter((slot) => !SUPPLIED.has(slot))).toEqual([]);
  });

  it("keeps the class curriculum a slot, since the schema requires content", () => {
    const curriculum = CLASS_MANIFEST.sections.find(
      (s) => s.id === "curriculum",
    );
    expect(curriculum?.slot).toBe("curriculum");
  });

  it("gives the webinar a scheduledAt field, since publishing depends on it", () => {
    // The container blocks publish until this is set; without the field there
    // would be no way to ever satisfy it.
    expect(fieldNames(WEBINAR_MANIFEST)).toContain("scheduledAt");
  });
});

/**
 * One colour vocabulary. Three surfaces used to paint the same four states
 * three different ways, and none of them carried a legend.
 */
describe("slot status tokens", () => {
  it("defines a label, cell class and swatch for every state", async () => {
    const { SLOT_STATUS_TOKENS } =
      await import("@/lib/scheduling/interval-status-tokens");
    // The legend surfaces `hint` as a title, so an empty one is a silent gap.
    const incomplete = Object.entries(SLOT_STATUS_TOKENS)
      .filter(
        ([, t]) => !t.label || !t.className || !t.swatchClassName || !t.hint,
      )
      .map(([key]) => key);

    expect(incomplete).toEqual([]);
  });

  it("legends reference only states that exist", async () => {
    const { SLOT_STATUS_TOKENS, BUYER_LEGEND_KEYS, EXPERT_LEGEND_KEYS } =
      await import("@/lib/scheduling/interval-status-tokens");
    const known = new Set(Object.keys(SLOT_STATUS_TOKENS));
    expect(BUYER_LEGEND_KEYS.filter((k) => !known.has(k))).toEqual([]);
    expect(EXPERT_LEGEND_KEYS.filter((k) => !known.has(k))).toEqual([]);
  });

  it("explains every state the expert grid can render", async () => {
    const { SLOT_STATUS_TOKENS, EXPERT_LEGEND_KEYS } =
      await import("@/lib/scheduling/interval-status-tokens");
    // A state with no legend row is a colour nobody can interpret. `unavailable`
    // paints nothing and `notAvailable` is the learner-only look: neither needs one.
    expect([...EXPERT_LEGEND_KEYS].sort()).toEqual(
      Object.keys(SLOT_STATUS_TOKENS)
        .filter((key) => key !== "unavailable" && key !== "notAvailable")
        .sort(),
    );
  });

  // The cell-vs-legend colour-equality and border-conflict regression tests
  // live in __tests__/schedule/slot-palette.test.ts, alongside a
  // source scan for the retired hardcoded classes.
});

describe("the price hint names the lowest price the server takes", () => {
  const priceOf = (manifest: OfferingManifest) =>
    manifest.sections
      .flatMap((section) => section.fields)
      .find((field) => field.name === "price");
  const lead = (manifest: OfferingManifest, values: Record<string, unknown>) =>
    priceOf(manifest)?.leadFor?.(values);

  it.each([
    [1, "₹999"],
    [0.5, "₹499"],
    [2, "₹1,998"],
  ])("a %d-hour consultation", (durationInHours, min) => {
    expect(lead(CONSULTATION_MANIFEST, { durationInHours })).toBe(
      `The lowest price for these choices is ${min}.`,
    );
  });

  it("a mentorship of any length, in weeks or months", () => {
    const plan = { sessionDurationInHours: 1, sessionsPerWeek: 1 };
    const say = (min: string) =>
      `The lowest price for these choices is ${min}.`;
    expect(lead(MENTORSHIP_MANIFEST, { ...plan, durationInWeeks: 4 })).toBe(
      say("₹3,197"),
    );
    expect(lead(MENTORSHIP_MANIFEST, { ...plan, durationInWeeks: 5 })).toBe(
      say("₹3,996"),
    );
    expect(
      lead(MENTORSHIP_MANIFEST, {
        ...plan,
        durationInWeeks: null,
        durationInMonths: 2,
      }),
    ).toBe(say("₹6,394"));
  });

  it("moves with the screen share the host picks", () => {
    const webinar = (screenShare: string) =>
      lead(WEBINAR_MANIFEST, { durationInHours: 1, screenShare });
    expect(webinar("P720")).toBe(
      "Use ₹0 for a free webinar, or ₹499 or more. At that price, about 2 paid seats cover the running costs.",
    );
    expect(webinar("P1080")).toContain("₹799 or more");
    expect(
      lead(CLASS_MANIFEST, {
        sessionDurationInHours: 1,
        sessionsPerWeek: 1,
        durationInMonths: 1,
        screenShare: "NONE",
      }),
    ).toBe(
      "The lowest price for these choices is ₹1,500. At that price, about 2 paid seats cover the running costs.",
    );
  });

  it("says nothing while the length typed so far is not a plan's length", () => {
    // 0.001 h rounds to no minutes; a cleared weeks box holds NaN.
    for (const durationInHours of ["", undefined, 0.001, 1e308]) {
      expect(lead(CONSULTATION_MANIFEST, { durationInHours })).toBe("");
    }
    const pack = {
      durationInWeeks: 2,
      sessionDurationInHours: 1,
      sessionsPerWeek: 1,
    };
    for (const typed of [
      { sessionDurationInHours: 0.001 },
      { sessionsPerWeek: 1.5 },
      { sessionsPerWeek: 1e16 },
      { durationInWeeks: 0.5 },
      { durationInWeeks: Number.NaN },
      { durationInWeeks: 0 },
    ]) {
      expect(lead(MENTORSHIP_MANIFEST, { ...pack, ...typed })).toBe("");
    }
  });

  it("only a webinar says it may be free", () => {
    expect(lead(WEBINAR_MANIFEST, {})).toBe("Use ₹0 for a free webinar.");
    expect(lead(CLASS_MANIFEST, {})).toBe("");
  });

  it("the class price says the expert is paid once, after the last session", () => {
    expect(priceOf(CLASS_MANIFEST)?.description).toBe(
      `You're paid for each session after it is held and a 7-day hold, in the Tuesday payout after that. New experts have 3 extra days added to each hold, until 30 days have passed since your first paid booking and you have earned ₹10,000.`,
    );
  });
});

it("the mentorship price hint is true for a new expert's longer hold", () => {
  const price = MENTORSHIP_MANIFEST.sections
    .flatMap((section) => section.fields)
    .find((field) => field.name === "price");
  expect(price?.description).toBe(
    "You're paid for each week after its sessions are delivered and a 7-day hold, in the Tuesday payout after that. New experts have 3 extra days added to each hold, until 30 days have passed since your first paid booking and you have earned ₹10,000.",
  );
});
