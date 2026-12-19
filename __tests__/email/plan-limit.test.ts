/**
 * @jest-environment node
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { hasBackofficePermission } from "@/lib/auth/backoffice-permissions";
import { opsReasonSchema } from "@/lib/backoffice/ops-reason";
import { planLimitShape } from "@/lib/email/plan-limit-shape";
import { planLimitBody } from "@/components/dashboard/backoffice/system-health/EmailPlanLimitForm";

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

  it("sends what the route parses: numbers, an empty field as a cleared limit, and the reason", () => {
    expect(
      routeBody.parse(
        planLimitBody({ monthly: "50,000", daily: "", reason: "Moved to Pro" }),
      ),
    ).toEqual({
      monthlyLimit: 50_000,
      dailyLimit: null,
      reason: "Moved to Pro",
    });
    expect(
      routeBody.parse(
        planLimitBody({ monthly: "", daily: "", reason: "Plan unknown now" }),
      ),
    ).toEqual({
      monthlyLimit: null,
      dailyLimit: null,
      reason: "Plan unknown now",
    });
  });

  it.each([
    ["a monthly limit below 100", { monthly: "99", daily: "" }],
    ["a monthly limit above 10,000,000", { monthly: "10000001", daily: "" }],
    ["a fraction", { monthly: "3000.5", daily: "" }],
    ["a daily limit below 10", { monthly: "3000", daily: "9" }],
    ["text", { monthly: "lots", daily: "" }],
  ])("refuses %s", (_, fields) => {
    expect(
      routeBody.safeParse(planLimitBody({ ...fields, reason: "typing slip" }))
        .success,
    ).toBe(false);
  });

  it("refuses a missing reason", () => {
    expect(
      routeBody.safeParse(
        planLimitBody({ monthly: "3000", daily: "100", reason: "" }),
      ).success,
    ).toBe(false);
  });
});
