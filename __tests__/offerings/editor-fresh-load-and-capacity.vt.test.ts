/**
 * @vitest-environment node
 */

/**
 * The offering editor reads the plan through the never-cached editor route,
 * and a save whose capacity the host did not touch sends no `maxParticipants`,
 * so a stale load can never move an event's capacity.
 */

import { describe, expect, it, vi } from "vitest";
vi.mock("../../utils/contentValidation", () => ({
  __esModule: true,
  validateTitle: () => true,
  validateDescription: () => true,
  containsProfanity: () => false,
  containsGibberish: () => false,
}));

import { WebinarService } from "@/components/planner/services/events/webinar-service";
import { ClassService } from "@/components/planner/services/events/class-service";
import {
  classStartEdited,
  classStartForSave,
  withoutUntouchedCapacity,
} from "@/components/offerings/editor/adapters";
import { loadOfferingEvent } from "@/components/offerings/editor/load-offering";
import type { ClassEvent, WebinarEvent } from "@/types/planner-events";

const loaded = { id: "plan-1", title: "Deep work", maxParticipants: 46 };

describe("a save with an untouched capacity", () => {
  it("strips the capacity and the update body carries none", () => {
    const values = withoutUntouchedCapacity(loaded, { capacityEdited: false });
    expect(values).not.toHaveProperty("maxParticipants");

    const webinar = WebinarService.buildRequestBody(
      { webinarPlan: values as unknown as WebinarEvent["webinarPlan"] },
      "cp-1",
      [],
      null,
      true,
      "plan-1",
      "web-1",
    );
    const cls = ClassService.buildRequestBody(
      { classPlan: values as unknown as ClassEvent["classPlan"] },
      "cp-1",
      [],
      true,
      "plan-1",
      "cls-1",
    );
    expect(webinar).not.toHaveProperty("maxParticipants");
    expect(cls).not.toHaveProperty("maxParticipants");
  });

  it("keeps an edited capacity, and a create always sends one", () => {
    expect(
      withoutUntouchedCapacity(loaded, { capacityEdited: true }),
    ).toHaveProperty("maxParticipants", 46);
    const created = WebinarService.buildRequestBody(
      {
        webinarPlan: { title: "New" } as unknown as WebinarEvent["webinarPlan"],
      },
      "cp-1",
      [],
      null,
      false,
      "",
      "",
    );
    expect(created).toHaveProperty("maxParticipants", 1);
  });
});

describe("the editor read", () => {
  it("fetches the editor route with no-store", async () => {
    const fetchMock = vi.fn(async function () {
      return {
        status: 200,
        ok: true,
        json: async () => ({ data: { ...loaded, webinars: [] } }),
      };
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    await loadOfferingEvent("webinar", "plan-1", null);
    await loadOfferingEvent("class", "plan-2", null);

    expect(fetchMock.mock.calls).toEqual([
      ["/api/plans/webinars/plan-1/editor", { cache: "no-store" }],
      ["/api/plans/classes/plan-2/editor", { cache: "no-store" }],
    ]);
  });
});

describe("a class start on save", () => {
  const stored = new Date("2026-12-01T18:15:00.000Z");

  it("keeps an untouched off-grid start as stored", () => {
    const values = { schedulingStartDate: new Date(stored) };
    const startEdited = classStartEdited(values, {
      schedulingStartDate: stored,
    });
    expect(startEdited).toBe(false);
    expect(classStartForSave(values.schedulingStartDate, { startEdited })).toBe(
      "2026-12-01T18:15:00.000Z",
    );
  });

  it("rounds an edited or new start up to the half-hour grid", () => {
    const picked = new Date("2026-12-02T18:15:00.000Z");
    const values = { schedulingStartDate: picked };
    const startEdited = classStartEdited(values, {
      schedulingStartDate: stored,
    });
    expect(startEdited).toBe(true);
    expect(classStartForSave(picked, { startEdited })).toBe(
      "2026-12-02T18:30:00.000Z",
    );
    expect(classStartEdited(values, undefined)).toBe(true);
  });
});
