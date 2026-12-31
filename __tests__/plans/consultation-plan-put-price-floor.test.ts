/**
 * @vitest-environment node
 */

/**
 * The consultation PUT holds only a real price or length change to the floor,
 * and saves only against the price and length it validated.
 */
import { beforeEach, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/prisma", () => {
  const consultationPlan = {
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  };
  // A price change first stamps the requests still reading the plan.
  const consultation = {
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
  };
  return {
    __esModule: true,
    default: {
      consultationPlan,
      $transaction: vi.fn((cb: (tx: unknown) => unknown) =>
        cb({ consultationPlan, consultation }),
      ),
    },
  };
});
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("next/cache", () => ({
  revalidateTag: vi.fn(),
  revalidatePath: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../../lib/topics", () => ({
  findOrCreateTopics: vi.fn(async () => []),
  transformTopicsToStrings: (plan: unknown) => plan,
}));
// Every text but a blank one passes.
vi.mock("../../utils/contentValidation", () => {
  const pass = () => true;
  const fail = () => false;
  return {
    __esModule: true,
    cleanProfanity: (text: string) => text,
    containsGibberish: fail,
    containsProfanity: fail,
    hasDuplicates: fail,
    isMeaningfulText: (text: string) => text.trim().length > 0,
    isProfanityFree: pass,
    validateSensibleContent: pass,
  };
});

import { NextRequest } from "next/server";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import { PUT } from "@/app/api/plans/consultations/[consultationPlanId]/route";

const plans = prisma.consultationPlan as unknown as {
  findUnique: Mock;
  update: Mock;
  updateMany: Mock;
};

const put = (body: unknown) =>
  PUT(
    new NextRequest("http://localhost/api/plans/consultations/plan-1", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ consultationPlanId: "plan-1" }) },
  );

beforeEach(() => {
  vi.clearAllMocks();
  (getSession as Mock).mockResolvedValue({ user: { id: "owner" } });
  // A plan saved before the floor: ₹200 for 60 minutes.
  plans.findUnique.mockResolvedValue({
    id: "plan-1",
    pricePaise: 20_000,
    durationInHours: 1,
    screenShare: "P720",
    expertProfile: { userId: "owner" },
  });
  plans.update.mockResolvedValue({ id: "plan-1", topics: [] });
  plans.updateMany.mockResolvedValue({ count: 1 });
});

it.each([
  ["re-sent unchanged", { pricePaise: 20_000, durationInHours: 1 }, 200],
  ["a new price", { pricePaise: 50_000, durationInHours: 1 }, 400],
  ["a new length", { pricePaise: 20_000, durationInHours: 2 }, 400],
  ["a sharper screen", { pricePaise: 20_000, screenShare: "P1080" }, 400],
])("an edit with %s answers %i", async (_label, terms, status) => {
  const res = await put({ title: "Renamed", ...terms });
  expect(res.status).toBe(status);
  expect(plans.update).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
});

it("answers 409 when the price or length changed after this edit read them", async () => {
  plans.updateMany.mockResolvedValue({ count: 0 });
  const res = await put({ title: "Renamed", pricePaise: 120_000 });
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "PLAN_CHANGED" });
  expect(plans.updateMany).toHaveBeenCalledWith({
    where: {
      id: "plan-1",
      pricePaise: 20_000,
      durationInHours: 1,
      screenShare: "P720",
    },
    data: { pricePaise: 120_000, durationInHours: 1, screenShare: "P720" },
  });
  expect(plans.update).not.toHaveBeenCalled();
});

it("clears prerequisites on blank text and leaves an omitted field alone", async () => {
  const res = await put({ prerequisites: "   " });
  expect(res.status).toBe(200);
  const { data } = plans.update.mock.calls[0][0];
  expect(data.prerequisites).toBeNull();
  expect(data.materialProvided).toBeUndefined();
});
