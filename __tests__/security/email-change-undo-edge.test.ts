/**
 * @vitest-environment node
 */

/** The edge lets a signed-out browser reach the undo of a change of email, and nothing else of it. */
import { expect, it, vi } from "vitest";

vi.mock("../../lib/maintenance-edge", async () => ({
  ...(await vi.importActual<typeof import("../../lib/maintenance-edge")>(
    "../../lib/maintenance-edge",
  )),
  getMaintenanceState: async () => ({
    phase: "OFF",
    reason: null,
    estimatedEnd: null,
    bypassSecret: null,
  }),
}));

import { NextRequest } from "next/server";
import { middleware } from "../../middleware";

const signedOut = async (path: string) => {
  const res = await middleware(
    new NextRequest(`http://localhost/api/user/email-change${path}`, {
      method: "POST",
    }),
  );
  return res.headers.get("x-middleware-next") === "1" ? "passes" : res.status;
};

it.each([
  ["/undo", "passes"],
  ["/undo/request", "passes"],
  ["", 401],
  ["/confirm", 401],
])("%s: %s", async (path, outcome) => {
  expect(await signedOut(path)).toBe(outcome);
});
