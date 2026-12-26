// @vitest-environment node
/**
 * Each refusal of an accept carries its own code, and the organisation is named
 * only to the verified invitee.
 */
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  invitation: { findUnique: vi.fn() },
  orgMembership: { findUnique: vi.fn() },
  organization: { findUnique: vi.fn() },
}));
const session = vi.hoisted(() => ({
  user: { id: "u-1", email: "asha@example.com", emailVerified: true },
}));
vi.mock("@/lib/prisma", () => ({ __esModule: true, default: db }));
vi.mock("@/lib/auth-helpers", () => ({
  requireApiAuth: async () => ({ session: { user: session.user } }),
}));

import { POST } from "@/app/api/organizations/invitations/accept/route";

const ORGANISATION = { id: "o-1", name: "Nilgiri Academy" };
const DAY = 86_400_000;
const invitation = (over: Record<string, unknown> = {}) => ({
  id: "i-1",
  organizationId: ORGANISATION.id,
  email: "asha@example.com",
  status: "PENDING",
  expiresAt: new Date(Date.now() + DAY),
  ...over,
});

async function accept() {
  const res = await POST(
    new NextRequest("https://app.test/api/organizations/invitations/accept", {
      method: "POST",
      body: JSON.stringify({ token: "3f2b8c1a-9d4e-4a6b-8c2f-1e5d7a9b0c3d" }),
    }),
  );
  return { status: res.status, ...(await res.json()) };
}

beforeEach(() => {
  session.user.emailVerified = true;
  db.invitation.findUnique.mockResolvedValue(invitation());
  db.orgMembership.findUnique.mockResolvedValue(null);
  db.organization.findUnique.mockResolvedValue(ORGANISATION);
});

describe("an accept refusal", () => {
  it.each([
    ["CANCELED", 409, "INVITATION_CANCELLED"],
    ["ACCEPTED", 409, "INVITATION_ALREADY_ACCEPTED"],
    ["EXPIRED", 410, "INVITATION_EXPIRED"],
  ])("names a %s invitation", async (status, http, code) => {
    db.invitation.findUnique.mockResolvedValue(invitation({ status }));
    expect(await accept()).toMatchObject({ status: http, code });
  });

  it("says an active member is already in", async () => {
    db.invitation.findUnique.mockResolvedValue(
      invitation({ status: "ACCEPTED" }),
    );
    db.orgMembership.findUnique.mockResolvedValue({ status: "ACTIVE" });
    expect(await accept()).toMatchObject({
      code: "ALREADY_MEMBER",
      organization: ORGANISATION,
    });
  });

  it("tells an unchecked address apart from another address", async () => {
    session.user.emailVerified = false;
    expect(await accept()).toMatchObject({
      status: 403,
      code: "INVITATION_EMAIL_UNVERIFIED",
    });

    db.invitation.findUnique.mockResolvedValue(
      invitation({ email: "someone@example.com", status: "CANCELED" }),
    );
    const other = await accept();
    expect(other).toMatchObject({ code: "INVITATION_NOT_FOR_YOU" });
    expect(JSON.stringify(other)).not.toMatch(/Nilgiri|someone@/);
  });
});
