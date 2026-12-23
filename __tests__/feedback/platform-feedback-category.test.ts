/**
 * @jest-environment node
 */

/**
 * Platform feedback carries one of the six categories: the five the product
 * page offers and SUPPORT_FLOW from the support sheet. Anything else is a 400.
 */

jest.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: jest.fn(),
  captureMessage: jest.fn(),
  flush: jest.fn(async () => true),
}));
jest.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: jest.fn(async () => ({ user: { id: "u1", name: "U" } })),
}));
jest.mock("../../lib/rate-limit", () => ({
  __esModule: true,
  spamLimiter: {},
  applyRateLimit: jest.fn(async () => null),
}));
jest.mock("../../lib/auth-client", () => ({
  __esModule: true,
  useSession: jest.fn(),
}));
jest.mock("../../lib/novu", () => ({
  __esModule: true,
  notifyFeedbackReceived: jest.fn(async () => []),
}));

const create = jest.fn();
const mockTx = {
  platformFeedback: { create: (...a: unknown[]) => create(...a) },
};
jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: (run: (tx: unknown) => unknown) => run(mockTx),
    user: { findMany: jest.fn(async () => []) },
  },
}));

import { PlatformFeedbackCategory } from "@prisma/client";
import { NextRequest } from "next/server";
import { POST } from "../../app/api/user/feedbacks/route";
import { PlatformFeedbackCategorySchema } from "../../schemas/enums";
import { CreateFeedbackSchema } from "../../schemas/feedbacks";
import {
  PRODUCT_FEEDBACK_CATEGORIES,
  productFeedbackBody,
} from "../../components/dashboard/shared/feedback/ProductFeedbackPage";

const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost/api/user/feedbacks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const base = { title: "Calendar", description: "Sync is slow" };

beforeEach(() => {
  create.mockReset();
  create.mockImplementation(async ({ data }: { data: object }) => ({
    id: "fb-1",
    ...data,
  }));
});

it("the Zod list is exactly the database enum", () => {
  expect([...PlatformFeedbackCategorySchema.options].sort()).toEqual(
    Object.values(PlatformFeedbackCategory).sort(),
  );
});

it.each(Object.values(PlatformFeedbackCategory))(
  "stores the category %s",
  async (category) => {
    const res = await post({ ...base, category });
    expect(res.status).toBe(201);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ category }) }),
    );
  },
);

it.each([["Other"], ["Bug Report"], [undefined]])(
  "refuses the category %p",
  async (category) => {
    const res = await post({ ...base, category });
    expect(res.status).toBe(400);
    expect(create).not.toHaveBeenCalled();
  },
);

describe("the product feedback page's category control", () => {
  it.each(PRODUCT_FEEDBACK_CATEGORIES)(
    "sends %s in a body the route accepts",
    (category) => {
      const body = productFeedbackBody({
        title: " Faster calendar ",
        description: " Sync takes a minute ",
        category,
      });
      expect(CreateFeedbackSchema.parse(body)).toEqual({
        title: "Faster calendar",
        description: "Sync takes a minute",
        category,
      });
    },
  );

  it("offers every category but the support sheet's", () => {
    expect([...PRODUCT_FEEDBACK_CATEGORIES, "SUPPORT_FLOW"].sort()).toEqual(
      Object.values(PlatformFeedbackCategory).sort(),
    );
  });
});
