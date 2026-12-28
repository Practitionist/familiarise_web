/**
 * @vitest-environment node
 */

/**
 * A 4xx from an offering save reaches the editor as an ApiResponseError, so the
 * editor's Sentry gate (`isExpectedRefusal`) skips it and a 422 PLAN_NOT_FEASIBLE
 * shows its reasons; a 5xx still reads as a fault.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../utils/contentValidation", () => ({
  __esModule: true,
  validateTitle: () => true,
  validateDescription: () => true,
  containsProfanity: () => false,
  containsGibberish: () => false,
}));

import { ConsultationService } from "@/components/planner/services/plans/consultation-service";
import { WebinarService } from "@/components/planner/services/events/webinar-service";
import { ClassService } from "@/components/planner/services/events/class-service";
import {
  DIGITAL_PRODUCT_DEFAULTS,
  saveDigitalProduct,
} from "@/components/offerings/editor/adapters";
import { feasibilityRefusalOf } from "@/components/offerings/editor/feasibility-feedback";
import { isExpectedRefusal } from "@/lib/errors/client-refusal";
import { ApiResponseError } from "@/lib/fetch-helpers";

const answer = (status: number, body: unknown) =>
  vi.spyOn(global, "fetch").mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );

const saves = {
  consultation: () =>
    ConsultationService.saveConsultationPlan(
      { consultationPlan: {} } as Parameters<
        typeof ConsultationService.saveConsultationPlan
      >[0],
      "cp-1",
    ),
  webinar: () => WebinarService.saveWebinar({}, null, "cp-1"),
  class: () => ClassService.saveClass({}, "cp-1"),
  "digital product": () =>
    saveDigitalProduct({ ...DIGITAL_PRODUCT_DEFAULTS, title: "Guide" }),
};

beforeEach(() => vi.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe.each(Object.entries(saves))("saving a %s", (_kind, save) => {
  it.each([403, 422])("treats a %i as the server's answer", async (status) => {
    answer(status, { error: "Not allowed", code: "FORBIDDEN" });
    const error = await save().catch((e: unknown) => e);
    expect(isExpectedRefusal(error)).toBe(true);
    expect(error).toMatchObject({ status, message: "Not allowed" });
  });

  it("still treats a 500 as a fault", async () => {
    answer(500, { error: "boom" });
    const error = await save().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiResponseError);
    expect(error).toMatchObject({ status: 500 });
    expect(isExpectedRefusal(error)).toBe(false);
  });
});

it("hands a webinar's PLAN_NOT_FEASIBLE reasons to the editor", async () => {
  answer(422, {
    error: "Not feasible",
    code: "PLAN_NOT_FEASIBLE",
    reasons: [{ message: "No open hours that week" }],
  });
  const error = await WebinarService.saveWebinar({}, null, "cp-1").catch(
    (e: unknown) => e,
  );
  expect(feasibilityRefusalOf(error)).toEqual(["No open hours that week"]);
});
