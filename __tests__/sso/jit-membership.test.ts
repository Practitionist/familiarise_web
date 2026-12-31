/**
 * @vitest-environment node
 */

/**
 * SSO JIT writes the typed OrgMembership straight from the sso() provisionUser
 * hook. Covers the gates (org lifecycle, unverified seat cap), a pending
 * invitation's role and persona, idempotent re-login, and a provider without
 * an org. A join without an invitation is role MEMBER with the org's persona.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

const tx = vi.hoisted(() => ({
  // The account lock at the top of the transaction: one row while the account is live.
  $queryRaw: vi.fn(async () => [{ id: "user_1" }]),
  orgMembership: { count: vi.fn(), create: vi.fn() },
  invitation: { findFirst: vi.fn(), updateMany: vi.fn() },
  orgAuditLog: { create: vi.fn() },
}));
const db = vi.hoisted(() => ({
  orgMembership: { findUnique: vi.fn() },
  organization: { findUnique: vi.fn() },
  $transaction: vi.fn(async (fn: (t: typeof tx) => unknown, _opts?: unknown) =>
    fn(tx),
  ),
}));
vi.mock("@/lib/enterprise/joined-notice", () => ({
  stageJoinedNoticesTx: vi.fn(async () => ({ bells: [], email: null })),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

const recordSystemEvent = vi.hoisted(() =>
  vi.fn(async (_params: unknown) => {}),
);
vi.mock("../../lib/enterprise/system-events", () => ({
  recordSystemEvent: (params: unknown) => recordSystemEvent(params),
}));

const dispatchWebhookEvent = vi.hoisted(() =>
  vi.fn(async (_a: unknown) => undefined),
);
vi.mock("../../lib/enterprise/outbound-webhooks/dispatch", () => ({
  dispatchWebhookEvent: (a: unknown) => dispatchWebhookEvent(a),
}));

const applyMembershipPersonaEffects = vi.hoisted(() =>
  vi.fn(async function (_tx: unknown, _input: unknown) {
    return {
      persona: "LEARNER" as const,
      learnerProfileId: "learner_1",
      expertProfileId: null,
      payoutRecipient: "SELF" as const,
    };
  }),
);
const recomputeExpertIsIndependent = vi.hoisted(() =>
  vi.fn(async (_tx: unknown, _id: string) => undefined),
);
vi.mock("../../lib/api/organizations/membership-transitions", () => ({
  applyMembershipPersonaEffects: (t: unknown, input: unknown) =>
    applyMembershipPersonaEffects(t, input),
  recomputeExpertIsIndependent: (t: unknown, id: string) =>
    recomputeExpertIsIndependent(t, id),
}));

import { provisionSsoMembership } from "@/lib/sso/jit-membership";
import { UNVERIFIED_ORG_SEAT_CAP } from "@/lib/enterprise/governance";

const input = vi.hoisted(() => ({
  userId: "user_1",
  email: "Asha@Acme.com",
  providerId: "oidc-abc",
  organizationId: "org_1",
}));

function org(
  status: string,
  defaultPersonaForAutoJoin?: string,
  capabilities = { canSponsor: true, canHost: true },
) {
  return {
    status,
    ...capabilities,
    ssoSettings: defaultPersonaForAutoJoin
      ? { defaultPersonaForAutoJoin }
      : null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.orgMembership.findUnique.mockResolvedValue(null);
  db.organization.findUnique.mockResolvedValue(org("ACTIVE"));
  tx.orgMembership.count.mockResolvedValue(0);
  tx.orgMembership.create.mockResolvedValue({ id: "m_1" });
  tx.invitation.findFirst.mockResolvedValue(null);
  tx.invitation.updateMany.mockResolvedValue({ count: 1 });
});

it("creates an ACTIVE MEMBER with the org's auto-join persona in a Serializable transaction", async () => {
  db.organization.findUnique.mockResolvedValue(org("ACTIVE", "EXPERT"));
  applyMembershipPersonaEffects.mockResolvedValueOnce({
    persona: "EXPERT",
    learnerProfileId: null,
    expertProfileId: "expert_1",
    payoutRecipient: "SELF",
  } as never);

  await expect(provisionSsoMembership(input)).resolves.toEqual({
    kind: "joined",
    organizationId: "org_1",
    role: "MEMBER",
  });

  expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  });
  expect(applyMembershipPersonaEffects).toHaveBeenCalledWith(tx, {
    userId: "user_1",
    persona: "EXPERT",
  });
  expect(tx.orgMembership.create).toHaveBeenCalledWith({
    data: {
      userId: "user_1",
      organizationId: "org_1",
      role: "MEMBER",
      status: "ACTIVE",
      persona: "EXPERT",
      learnerProfileId: null,
      expertProfileId: "expert_1",
      payoutRecipient: "SELF",
    },
  });
  // Seat cap only applies to unverified orgs.
  expect(tx.orgMembership.count).not.toHaveBeenCalled();
  expect(recordSystemEvent).not.toHaveBeenCalled();
  expect(recomputeExpertIsIndependent).toHaveBeenCalledWith(tx, "expert_1");
});

it.each(["REMOVED", "SUSPENDED", "PENDING"])(
  "never reactivates a %s membership; rejoining goes through the invitation flow",
  async (status) => {
    db.orgMembership.findUnique.mockResolvedValue({ id: "m_old", status });

    await expect(provisionSsoMembership(input)).resolves.toEqual({
      kind: "skipped",
      reason: "MEMBERSHIP_NOT_ACTIVE",
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  },
);

it("refuses a join role the organization's capabilities do not support", async () => {
  db.organization.findUnique.mockResolvedValue(
    org("ACTIVE", undefined, { canSponsor: false, canHost: true }),
  );

  await expect(provisionSsoMembership(input)).resolves.toEqual({
    kind: "skipped",
    reason: "ROLE_NOT_SUPPORTED",
  });
  expect(tx.orgMembership.create).not.toHaveBeenCalled();
});

it("applies a pending invitation's role and marks the invitation accepted", async () => {
  tx.invitation.findFirst.mockResolvedValue({
    id: "inv_1",
    role: "MAINTAINER",
    persona: null,
  });

  await expect(provisionSsoMembership(input)).resolves.toEqual({
    kind: "joined",
    organizationId: "org_1",
    role: "MAINTAINER",
  });

  expect(tx.invitation.findFirst).toHaveBeenCalledWith({
    where: {
      organizationId: "org_1",
      email: "asha@acme.com",
      status: "PENDING",
      expiresAt: { gt: expect.any(Date) },
    },
    orderBy: { createdAt: "desc" },
    select: { id: true, role: true, persona: true },
  });
  expect(tx.invitation.updateMany).toHaveBeenCalledWith({
    where: { id: "inv_1", status: "PENDING" },
    data: { status: "ACCEPTED", userId: "user_1" },
  });
  expect(applyMembershipPersonaEffects).toHaveBeenCalledWith(tx, {
    userId: "user_1",
    persona: null,
  });
  expect(tx.orgMembership.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ role: "MAINTAINER" }),
  });
  expect(tx.orgAuditLog.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      action: "INVITE_ACCEPTED",
      details: expect.objectContaining({ invitationId: "inv_1" }),
    }),
  });
});

it("falls back to the default role when the invitation was claimed concurrently", async () => {
  tx.invitation.findFirst.mockResolvedValue({
    id: "inv_1",
    role: "MAINTAINER",
  });
  tx.invitation.updateMany.mockResolvedValue({ count: 0 });

  await expect(provisionSsoMembership(input)).resolves.toMatchObject({
    role: "MEMBER",
  });
});

it("does not consume an invitation when the seat cap refuses the join", async () => {
  db.organization.findUnique.mockResolvedValue(org("PENDING_VERIFICATION"));
  tx.orgMembership.count.mockResolvedValue(UNVERIFIED_ORG_SEAT_CAP);
  tx.invitation.findFirst.mockResolvedValue({
    id: "inv_1",
    role: "MAINTAINER",
  });

  await provisionSsoMembership(input);
  expect(tx.invitation.updateMany).not.toHaveBeenCalled();
});

it("defaults to a MEMBER with persona LEARNER when the org has no SSO settings row", async () => {
  await provisionSsoMembership(input);
  expect(tx.orgMembership.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ role: "MEMBER", persona: "LEARNER" }),
  });
});

it("is a no-op on re-login for an ACTIVE member", async () => {
  db.orgMembership.findUnique.mockResolvedValue({
    id: "m_1",
    status: "ACTIVE",
  });

  await expect(provisionSsoMembership(input)).resolves.toEqual({
    kind: "already_member",
    organizationId: "org_1",
  });

  expect(db.orgMembership.findUnique).toHaveBeenCalledWith({
    where: {
      userId_organizationId: { userId: "user_1", organizationId: "org_1" },
    },
    select: { id: true, status: true },
  });
  expect(db.organization.findUnique).not.toHaveBeenCalled();
  expect(db.$transaction).not.toHaveBeenCalled();
});

it("treats a concurrent login winning the unique (P2002) as already joined", async () => {
  tx.orgMembership.create.mockRejectedValue(
    new Prisma.PrismaClientKnownRequestError("unique", {
      code: "P2002",
      clientVersion: "test",
    }),
  );

  await expect(provisionSsoMembership(input)).resolves.toEqual({
    kind: "already_member",
    organizationId: "org_1",
  });
});

it("propagates any other failure so the callback never signs the user in half-provisioned", async () => {
  tx.orgMembership.create.mockRejectedValue(new Error("connection reset"));

  await expect(provisionSsoMembership(input)).rejects.toThrow(
    "connection reset",
  );
});

it.each(["SUSPENDED", "DEACTIVATED"])(
  "refuses to join a %s organization and records why",
  async (status) => {
    db.organization.findUnique.mockResolvedValue(org(status));

    await expect(provisionSsoMembership(input)).resolves.toEqual({
      kind: "skipped",
      reason: "ORGANIZATION_INACTIVE",
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(recordSystemEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org_1",
        category: "SSO",
        severity: "WARN",
        context: expect.objectContaining({
          userId: "user_1",
          organizationStatus: status,
        }),
      }),
    );
  },
);

it("refuses a PENDING_VERIFICATION org at the seat cap, counting inside the transaction", async () => {
  db.organization.findUnique.mockResolvedValue(org("PENDING_VERIFICATION"));
  tx.orgMembership.count.mockResolvedValue(UNVERIFIED_ORG_SEAT_CAP);

  await expect(provisionSsoMembership(input)).resolves.toEqual({
    kind: "skipped",
    reason: "SEAT_CAP_REACHED",
  });

  expect(tx.orgMembership.count).toHaveBeenCalledWith({
    where: { organizationId: "org_1", status: "ACTIVE" },
  });
  expect(applyMembershipPersonaEffects).not.toHaveBeenCalled();
  expect(tx.orgMembership.create).not.toHaveBeenCalled();
  expect(recordSystemEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      organizationId: "org_1",
      category: "SSO",
      severity: "WARN",
    }),
  );
});

it("admits a PENDING_VERIFICATION org below the seat cap", async () => {
  db.organization.findUnique.mockResolvedValue(org("PENDING_VERIFICATION"));
  tx.orgMembership.count.mockResolvedValue(UNVERIFIED_ORG_SEAT_CAP - 1);

  await expect(provisionSsoMembership(input)).resolves.toMatchObject({
    kind: "joined",
  });
});

it("retries a serialization abort instead of skipping the join", async () => {
  tx.orgMembership.create
    .mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("serialization failure", {
        code: "P2034",
        clientVersion: "test",
      }),
    )
    .mockResolvedValueOnce({ id: "m_1" });

  await expect(provisionSsoMembership(input)).resolves.toMatchObject({
    kind: "joined",
  });
  expect(db.$transaction).toHaveBeenCalledTimes(2);
});

it("skips a provider that is not linked to an organization", async () => {
  await expect(
    provisionSsoMembership({ ...input, organizationId: null }),
  ).resolves.toEqual({
    kind: "skipped",
    reason: "PROVIDER_WITHOUT_ORGANIZATION",
  });

  expect(db.orgMembership.findUnique).not.toHaveBeenCalled();
  expect(recordSystemEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      category: "SSO",
      context: { userId: "user_1", providerId: "oidc-abc" },
    }),
  );
});

it("skips a provider whose organization no longer exists", async () => {
  db.organization.findUnique.mockResolvedValue(null);

  await expect(provisionSsoMembership(input)).resolves.toEqual({
    kind: "skipped",
    reason: "ORGANIZATION_NOT_FOUND",
  });
  expect(db.$transaction).not.toHaveBeenCalled();
});
