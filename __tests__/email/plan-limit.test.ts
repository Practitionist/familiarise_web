/**
 * @vitest-environment node
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { planLimitShape } from "@/lib/email/plan-limit-shape";
import { planLimitRequest } from "@/components/dashboard/backoffice/system-health/EmailPlanLimitForm";

// The route's body schema, as `withOpsAction` builds it, strict.
const routeBody = z
  .object(planLimitShape)
  .extend({ reason: opsReasonSchema })
  .strict();

describe("the plan-limit door", () => {
  it("is ADMIN only, behind step-up, audited through the ops wrapper", () => {
    expect(hasBackofficePermission("ADMIN", "systemJobs.manage")).toBe(true);
    expect(hasBackofficePermission("STAFF", "systemJobs.manage")).toBe(false);
    const route = readFileSync(
      "app/api/admin/system-jobs/email-plan-limit/route.ts",
      "utf8",
    );
    expect(route).toMatch(/withOpsAction\(\s*"systemJobs\.manage"/);
    expect(route).toContain("stepUp: true");
  });

  // What goes over the wire, parsed by the route as it would be: through JSON.
  const sent = (draft: { monthly: string; daily: string; reason: string }) => {
    const request = planLimitRequest(draft);
    return "body" in request
      ? routeBody.safeParse(JSON.parse(request.body))
      : { success: false as const, formError: request.error };
  };

  it("sends what the route parses: numbers, an empty field left out as cleared, and the reason", () => {
    expect(
      sent({ monthly: "50,000", daily: "", reason: "Moved to Pro" }),
    ).toEqual({
      success: true,
      data: { monthlyLimit: 50_000, reason: "Moved to Pro" },
    });
    expect(
      sent({ monthly: "", daily: "", reason: "Plan unknown now" }),
    ).toEqual({
      success: true,
      data: { reason: "Plan unknown now" },
    });
  });

  it.each([
    ["text", { monthly: "lots", daily: "" }],
    ["digits with text", { monthly: "12abc", daily: "" }],
    ["a monthly limit below 100", { monthly: "99", daily: "" }],
    ["a monthly limit above 10,000,000", { monthly: "10000001", daily: "" }],
    ["a fraction", { monthly: "3000.5", daily: "" }],
    ["a daily limit below 10", { monthly: "3000", daily: "9" }],
  ])("refuses %s in the form, before anything is sent", (_, fields) => {
    expect(planLimitRequest({ ...fields, reason: "typing slip" })).toEqual({
      error: expect.stringMatching(/^Enter a whole number/),
    });
  });

  it("refuses at the route what JSON makes of text, so nothing is cleared by a slip", () => {
    // `Number("lots")` is NaN, and JSON sends NaN as null.
    const body = JSON.parse(
      JSON.stringify({
        monthlyLimit: Number("lots"),
        dailyLimit: 100,
        reason: "typing slip",
      }),
    );
    expect(body.monthlyLimit).toBeNull();
    expect(routeBody.safeParse(body).success).toBe(false);
  });

  it("refuses a missing reason", () => {
    expect(sent({ monthly: "3000", daily: "100", reason: "" }).success).toBe(
      false,
    );
  });
});
