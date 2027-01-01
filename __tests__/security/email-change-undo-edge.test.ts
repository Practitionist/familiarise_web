/**
 * @vitest-environment node
 */

/** The edge lets a signed-out browser reach the doors behind mailed links, and nothing beside them. */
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
    new NextRequest(`http://localhost/api/${path}`, {
      method: "POST",
    }),
  );
  return res.headers.get("x-middleware-next") === "1" ? "passes" : res.status;
};

it.each([
  ["user/email-change/undo", "passes"],
  ["user/email-change/undo/request", "passes"],
  ["user/email-change", 401],
  ["user/email-change/confirm", 401],
  ["privacy/keep-account", "passes"],
  ["privacy/keep-address", "passes"],
  ["privacy/export-link", "passes"],
  ["users/me/erasure-requests/withdraw", "passes"],
  ["user/privacy/export", 401],
])("%s: %s", async (path, outcome) => {
  expect(await signedOut(path)).toBe(outcome);
});
