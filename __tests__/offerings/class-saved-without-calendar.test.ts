/**
 * The class editor asks for no date. A save sends none, so it never touches the
 * sessions a class has, and a class with none goes on to Manage timings.
 */
import { describe, expect, it, vi } from "vitest";

const saveClass = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("../../components/planner/services/events/class-service", () => ({
  ClassService: { saveClass },
}));

import { OFFERING_ADAPTERS } from "../../components/offerings/editor/adapters";
import { OFFERING_MANIFESTS } from "../../components/offerings/editor/manifests";
import { nextStepAfterSave } from "../../components/offerings/editor/next-step";

const fieldsOf = (type: "class" | "webinar") =>
  OFFERING_MANIFESTS[type].sections.flatMap((s) => s.fields.map((f) => f.name));

describe("the class editor", () => {
  it("has no session time to pick, and keeps the late-join settings", () => {
    expect(fieldsOf("class")).not.toContain("schedulingStartDate");
    expect(fieldsOf("class")).toContain("lateJoinUntilSession");
    expect(fieldsOf("webinar")).toContain("scheduledAt");
  });

  it("saves without naming a date", async () => {
    await OFFERING_ADAPTERS.class.save(
      { title: "Spanish B1", status: "SCHEDULED" },
      "ep-1",
      { instanceId: "cls-1" },
    );
    expect(saveClass).toHaveBeenCalledWith(
      expect.objectContaining({ id: "cls-1" }),
      "ep-1",
      undefined,
      undefined,
    );
  });
});

describe("an organisation's class", () => {
  it("is saved without a date too, for the organisation", async () => {
    await OFFERING_ADAPTERS.class.save(
      { title: "Spanish B1", status: "SCHEDULED" },
      "ep-1",
      { organizationId: "org-1" },
    );
    expect(saveClass).toHaveBeenCalledWith(
      expect.objectContaining({ status: "SCHEDULED" }),
      "ep-1",
      undefined,
      "org-1",
    );
  });

  it("goes on to the organisation's own page, never the expert's", () => {
    expect(
      nextStepAfterSave({
        type: "class",
        expertId: "ep-1",
        saved: { id: "cls-1", appointment: null },
        organizationId: "org-1",
      }),
    ).toBe(
      "/dashboard/organization/org-1/catalog/class/cls-1/timings?from=editor",
    );
  });
});

describe("where a save leads", () => {
  const saved = (occurrences: object[]) => ({
    id: "cls-1",
    appointment: { occurrences },
  });
  const next = (type: "class" | "webinar", event: unknown) =>
    nextStepAfterSave({ type, expertId: "ep-1", saved: event });

  it.each([
    ["no booking yet", { id: "cls-1", appointment: null }],
    ["a booking with no sessions", saved([])],
    ["only a removed session", saved([{ deletedAt: "2026-01-01" }])],
  ])("sends a class with %s to Manage timings", (_label, event) => {
    expect(next("class", event)).toBe(
      "/dashboard/expert/ep-1/appointments/unscheduled-class-cls-1/timings?from=editor",
    );
  });

  it("returns a class that has sessions, and any other kind, to its list", () => {
    expect(next("class", saved([{ deletedAt: null }]))).toBeNull();
    expect(next("webinar", { id: "w-1", appointment: null })).toBeNull();
    expect(next("class", undefined)).toBeNull();
  });
});
