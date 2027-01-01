/**
 * @vitest-environment node
 */

/** Junk JSON is the caller's mistake: a 400 MALFORMED_JSON, never a 500. */
import { expect, it, vi } from "vitest";
vi.mock("@/lib/auth-server", () => ({
  getSession: vi.fn(async function () {
    return { user: { id: "u-1" } };
  }),
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: {} }));
const reportSentryError = vi.hoisted(() => vi.fn());
vi.mock("@/lib/observability/report", () => ({
  reportSentryError: (...a: unknown[]) => reportSentryError(...a),
}));

import { NextRequest } from "next/server";
import { DELETE as deletePlanImage } from "@/app/api/plans/image/route";

it("DELETE /api/plans/image answers 400 MALFORMED_JSON", async () => {
  const res = await deletePlanImage(
    new NextRequest("http://x/api/plans/image", {
      method: "DELETE",
      body: "{not json",
    }),
  );
  expect(res.status).toBe(400);
  expect((await res.json()).code).toBe("MALFORMED_JSON");
  expect(reportSentryError).not.toHaveBeenCalled();
});
