/**
 * @jest-environment node
 */

// Invariant: a plan id that is neither a cuid nor a UUID resolves to "not found"
// without a database query, so scanner probes of plan pages stay cheap.

const findUnique = jest.fn().mockResolvedValue(null);

jest.mock("react", () => ({
  ...jest.requireActual("react"),
  cache: <T>(fn: T) => fn,
}));

jest.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    webinarPlan: { findUnique: (...a: unknown[]) => findUnique(...a) },
    classPlan: { findUnique: (...a: unknown[]) => findUnique(...a) },
    subscriptionPlan: { findUnique: (...a: unknown[]) => findUnique(...a) },
    consultationPlan: { findUnique: (...a: unknown[]) => findUnique(...a) },
  },
}));

import {
  fetchClassPlanDetail,
  fetchConsultationPlanDetail,
  fetchSubscriptionPlanDetail,
  fetchWebinarPlanDetail,
} from "@/lib/data/plan-details";

const readers = [
  ["webinar", fetchWebinarPlanDetail],
  ["class", fetchClassPlanDetail],
  ["subscription", fetchSubscriptionPlanDetail],
  ["consultation", fetchConsultationPlanDetail],
] as const;

beforeEach(() => findUnique.mockClear());

it.each(readers)(
  "the %s reader answers null for a malformed id without querying",
  async (_name, read) => {
    for (const id of ["fill", "1", "../etc", "plan_w", ""]) {
      await expect(read(id)).resolves.toBeNull();
    }
    expect(findUnique).not.toHaveBeenCalled();
  },
);

it.each(readers)(
  "the %s reader still queries cuid and UUID ids",
  async (_name, read) => {
    await read("cmabcdefghijklmnopqrstuvw");
    await read("14751fda-399d-443b-b711-2db4db6e2cd5");
    expect(findUnique).toHaveBeenCalledTimes(2);
  },
);
