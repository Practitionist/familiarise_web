/**
 * @vitest-environment node
 */

/**
 * Public routes answer 400 to an id that is not an id, before any read. A uuid column raises on a
 * malformed value instead of matching no row, so an unchecked id would surface as a 500.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const reads: string[] = vi.hoisted(() => []);

vi.mock("@/lib/prisma", () => {
  const client: Record<string, unknown> = new Proxy(
    {},
    {
      get: (_t, model: string) => {
        if (model === "__esModule") return false;
        if (model.startsWith("$"))
          return async () => {
            reads.push(model);
            return [];
          };
        return new Proxy(
          {},
          {
            get: (_m, method: string) => async () => {
              reads.push(`${model}.${method}`);
              return method === "count" ? 0 : null;
            },
          },
        );
      },
    },
  );
  return { __esModule: true, default: client };
});
vi.mock("@/lib/auth-server", () => ({
  getSession: async () => null,
  getOptionalSession: async () => null,
}));
vi.mock("@/lib/rate-limit", async () => ({
  ...(await vi.importActual<typeof import("@/lib/rate-limit")>(
    "@/lib/rate-limit",
  )),
  applyRateLimit: async () => null,
  getClientIp: () => "203.0.113.7",
}));
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

import { NextRequest } from "next/server";
import { GET as invitationPreview } from "@/app/api/invitations/preview/route";
import { GET as expertProfile } from "@/app/api/user/consultants/[id]/route";
import { GET as review } from "@/app/api/user/reviews/[id]/route";
import { GET as weeklyWindow } from "@/app/api/scheduling/availability/weekly/[id]/route";
import { GET as customWindow } from "@/app/api/scheduling/availability/custom/[id]/route";
import { GET as availabilityGrid } from "@/app/api/scheduling/availability-with-allocation/[consultantId]/route";
import { GET as productReviews } from "@/app/api/digital-products/[productId]/reviews/route";

const UUID = "0193a8b2-5c4e-7abc-8def-0123456789ab";
const URL_BASE = "http://localhost/api/x";

type Call = (id: string) => Promise<Response>;
const byPath =
  <K extends string>(
    handler: (
      req: NextRequest,
      ctx: { params: Promise<Record<K, string>> },
    ) => Promise<Response>,
    key: K,
    query = "",
  ): Call =>
  (id) =>
    handler(new NextRequest(`${URL_BASE}${query}`), {
      params: Promise.resolve({ [key]: id } as Record<K, string>),
    });

const routes: Array<[string, Call]> = [
  [
    "invitation preview",
    (id) =>
      invitationPreview(
        new NextRequest(
          `http://localhost/api/invitations/preview?token=${encodeURIComponent(id)}`,
        ),
      ),
  ],
  ["consultant profile", byPath(expertProfile, "id")],
  ["review", byPath(review, "id")],
  ["weekly window", byPath(weeklyWindow, "id")],
  ["custom window", byPath(customWindow, "id")],
  [
    "availability grid",
    byPath(
      availabilityGrid,
      "consultantId",
      "?startDate=2026-12-01T00:00:00.000Z&endDate=2026-12-02T00:00:00.000Z",
    ),
  ],
  [
    "product reviews",
    byPath(productReviews, "productId", `?cursor=1700000000000~${UUID}`),
  ],
];

beforeEach(() => {
  reads.length = 0;
});

describe.each(routes)("%s", (_label, call) => {
  it.each(["not-an-id", "' OR 1=1 --", "consultant-1"])(
    "answers 400 to %j without reading",
    async (junk) => {
      const res = await call(junk);
      expect(res.status).toBe(400);
      expect(reads).toEqual([]);
    },
  );

  it("reads a well-formed id", async () => {
    const res = await call(UUID);
    expect(res.status).not.toBe(400);
    expect(reads.length).toBeGreaterThan(0);
  });
});

it("answers 400 to a review cursor whose id is not an id", async () => {
  const res = await byPath(
    productReviews,
    "productId",
    "?cursor=1700000000000~not-an-id",
  )(UUID);
  expect(res.status).toBe(400);
  expect(reads).toEqual([]);
});
