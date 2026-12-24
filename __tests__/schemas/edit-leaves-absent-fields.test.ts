/** @vitest-environment node */

/** An edit body changes only the fields it carries: a create-time default never fills in an absent one. */
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { patchOf } from "../../schemas/common/patch";
import {
  ClassPlanBodySchema,
  ConsultationPlanBodySchema,
  SubscriptionPlanBodySchema,
  WebinarPlanBodySchema,
} from "../../schemas/plans";
import { NotificationPreferenceUpdateSchema } from "../../schemas/user";

vi.mock("../../utils/contentValidation", () => ({
  hasDuplicates: () => false,
  isMeaningfulText: () => true,
  isProfanityFree: () => true,
}));

const EDITS: [string, z.ZodTypeAny, Record<string, unknown>][] = [
  [
    "consultation plan",
    patchOf(ConsultationPlanBodySchema),
    { pricePaise: 5000 },
  ],
  [
    "subscription plan",
    patchOf(SubscriptionPlanBodySchema),
    { pricePaise: 5000 },
  ],
  ["webinar plan", patchOf(WebinarPlanBodySchema), { pricePaise: 5000 }],
  ["class plan", patchOf(ClassPlanBodySchema), { pricePaise: 5000 }],
  [
    "notification switches",
    NotificationPreferenceUpdateSchema,
    { emailEnabled: false },
  ],
];

it.each(EDITS)("%s", (_name, schema, body) => {
  expect(schema.parse(body)).toEqual(body);
});

it("still checks a field that was sent", () => {
  expect(
    patchOf(ClassPlanBodySchema).safeParse({ classContents: [] }).success,
  ).toBe(false);
  expect(
    patchOf(WebinarPlanBodySchema).safeParse({ language: "" }).success,
  ).toBe(false);
});

it("refuses a schema whose rule would be lost with its default", () => {
  const schema = z.object({
    tags: z
      .array(z.string())
      .default([])
      .refine(() => false),
  });
  expect(() => patchOf(schema)).toThrow("put .default() last");
});

it("a class sent with no content list is refused, like an empty one", () => {
  const issues = ClassPlanBodySchema.safeParse({}).error?.issues ?? [];
  expect(issues.filter((i) => i.path[0] === "classContents")).toMatchObject([
    { message: "At least one class content item is required" },
  ]);
});
