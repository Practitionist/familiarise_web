/**
 * @vitest-environment node
 */

// Invariant: a plan id that is not a UUID resolves to "not found"
// without a database query, so scanner probes of plan pages stay cheap.

import { beforeEach, expect, it, vi } from "vitest";
const findUnique = vi.hoisted(() => vi.fn().mockResolvedValue(null));

vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));

vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    webinarPlan: { findUnique: (...a: unknown[]) => findUnique(...a) },
    classPlan: { findUnique: (...a: unknown[]) => findUnique(...a) },
    mentorshipPlan: { findUnique: (...a: unknown[]) => findUnique(...a) },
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
    for (const id of [
      "fill",
      "1",
      "../etc",
      "plan_w",
      "",
      "cmabcdefghijklmnopqrstuvw",
    ]) {
      await expect(read(id)).resolves.toBeNull();
    }
    expect(findUnique).not.toHaveBeenCalled();
  },
);

it.each(readers)(
  "the %s reader still queries a UUID id",
  async (_name, read) => {
    await read("14751fda-399d-443b-b711-2db4db6e2cd5");
    expect(findUnique).toHaveBeenCalledTimes(1);
  },
);
