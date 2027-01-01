/**
 * Import first in a suite that asks the payer picker's preview as a member, an admin of the organisation or our staff:
 * it registers the mock for who is signed in before the route loads.
 */
import { NextRequest } from "next/server";
import { expect, vi } from "vitest";

import type { CheckoutBody } from "./harness-mentorship-limit";

const signedIn = vi.hoisted(() => ({ userId: "" }));
vi.mock("../../../lib/auth-helpers", async () => ({
  ...(await vi.importActual<typeof import("../../../lib/auth-helpers")>(
    "../../../lib/auth-helpers",
  )),
  requireOrgAccess: async (organizationId: string) => {
    const { default: db } = await import("../../../lib/prisma");
    const { userId } = signedIn;
    const member = await db.orgMembership.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
    });
    return {
      session: { user: { id: userId } },
      // Our staff read through a stub that names no row.
      member: member ?? { id: `__admin_stub_${userId}`, role: "OWNER" },
    };
  },
}));

import { GET } from "../../../app/api/organizations/[orgId]/checkout/overage-preview/route";
import { CheckoutPreviewResponseSchema } from "../../../schemas/organizations";

/** What the picker is told when `userId` looks at paying for `body` through the organisation. */
export async function lookAsPayer(
  { orgId, userId }: { orgId: string; userId: string },
  body: Pick<CheckoutBody, "appointmentType" | "planId">,
) {
  signedIn.userId = userId;
  const query = new URLSearchParams({
    planType: body.appointmentType,
    planId: body.planId,
  });
  const res = await GET(
    new NextRequest(`http://localhost/api/quote?${query}`),
    {
      params: Promise.resolve({ orgId }),
    },
  );
  expect(res.status).toBe(200);
  return CheckoutPreviewResponseSchema.parse(await res.json());
}
