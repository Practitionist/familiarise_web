/**
 * @vitest-environment node
 */

/**
 * The onboarding gate (invitees, SSO JIT members): an 18+ date of birth and
 * consent are validated on the server, timestamps are stamped by the server,
 * and only an org member or invitee may complete onboarding this way.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
vi.mock("../../lib/rate-limit", () => ({
  applyRateLimit: vi.fn(async () => null),
  onboardingSubmitLimiter: {},
}));
vi.mock("../../lib/compliance/dpdp", () => ({
  ensureConsentPurposes: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: async () =>
    new Headers({
      "x-familiarise-client-ip": "203.0.113.9",
      "user-agent": "Test browser",
    }),
}));

const tx = {
  user: {
    updateMany: vi.fn(),
    findUnique: vi.fn(async function () {
      return { erasedAt: null };
    }),
    findUniqueOrThrow: vi.fn(async function () {
      return { email: "Invitee@Example.com" };
    }),
  },
  newsletterMailingListMember: { upsert: vi.fn() },
};
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    $transaction: vi.fn(),
    orgMembership: { findFirst: vi.fn() },
    invitation: { findFirst: vi.fn() },
  },
}));

import prisma from "../../lib/prisma";
import { getSession } from "../../lib/auth-server";
import { ensureConsentPurposes } from "../../lib/compliance/dpdp";
import { completeOnboardingGateAction } from "../../actions/onboarding-gate.action";

const mockGetSession = getSession as unknown as Mock;
const mockTransaction = prisma.$transaction as unknown as Mock;
const mockMembership = prisma.orgMembership.findFirst as unknown as Mock;
const mockInvitation = prisma.invitation.findFirst as unknown as Mock;
const mockEnsureConsent = ensureConsentPurposes as unknown as Mock;

const USER = {
  id: "user-1",
  email: "ada@example.com",
  emailVerified: true,
  role: "LEARNER",
  onboardingCompleted: false,
};

const validGate = (overrides: Record<string, unknown> = {}) => ({
  dateOfBirth: "1990-06-15",
  termsAccepted: true,
  privacyAccepted: true,
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGetSession.mockResolvedValue({ user: USER });
  mockTransaction.mockImplementation(async (fn: (t: typeof tx) => unknown) =>
    fn(tx),
  );
  tx.user.updateMany.mockResolvedValue({ count: 1 });
  mockMembership.mockResolvedValue(null);
  mockInvitation.mockResolvedValue({ id: "inv_1" });
});

describe("completeOnboardingGateAction", () => {
  it("refuses an under-18 date of birth on the server", async () => {
    const minor = new Date();
    minor.setUTCFullYear(minor.getUTCFullYear() - 16);
    const result = await completeOnboardingGateAction(
      validGate({ dateOfBirth: minor.toISOString().slice(0, 10) }),
    );
    expect(result).toMatchObject({ success: false, field: "dateOfBirth" });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("ignores a client-sent adultConfirmed: the date of birth is the only age ask", async () => {
    const result = await completeOnboardingGateAction(
      validGate({ adultConfirmed: false }),
    );
    expect(result).toEqual({ success: true });
    const claim = tx.user.updateMany.mock.calls[0][0];
    expect(claim.data.adultConfirmedAt).toBeInstanceOf(Date);
    expect(claim.data).not.toHaveProperty("adultConfirmed");
  });

  it("refuses missing consent", async () => {
    for (const missing of ["termsAccepted", "privacyAccepted"]) {
      const result = await completeOnboardingGateAction(
        validGate({ [missing]: false }),
      );
      expect(result).toMatchObject({ success: false, field: missing });
    }
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("refuses a user with neither a membership nor a pending invitation", async () => {
    mockInvitation.mockResolvedValue(null);
    const result = await completeOnboardingGateAction(validGate());
    expect(result).toMatchObject({ success: false, code: "GATE_NOT_ELIGIBLE" });
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("an unverified email cannot ride someone else's invitation", async () => {
    mockGetSession.mockResolvedValue({
      user: { ...USER, emailVerified: false },
    });
    const result = await completeOnboardingGateAction(validGate());
    expect(result).toMatchObject({ success: false, code: "GATE_NOT_ELIGIBLE" });
    expect(mockInvitation).not.toHaveBeenCalled();
  });

  it("an invitee completes onboarding with server-stamped consent in one tx", async () => {
    const before = Date.now();
    const result = await completeOnboardingGateAction(
      validGate({
        marketingConsent: true,
        // Client-forged timestamps are stripped by the schema.
        termsAcceptedAt: "2001-01-01T00:00:00.000Z",
      }),
    );
    expect(result).toEqual({ success: true });

    const claim = tx.user.updateMany.mock.calls[0][0];
    expect(claim.where).toEqual({
      id: USER.id,
      onboardingCompleted: { not: true },
      erasedAt: null,
    });
    expect(claim.data.onboardingCompleted).toBe(true);
    expect(claim.data.dateOfBirth).toBeInstanceOf(Date);
    expect(claim.data.termsAcceptedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(claim.data.privacyAcceptedAt.getTime()).toBeGreaterThanOrEqual(
      before,
    );
    expect(mockEnsureConsent).toHaveBeenCalledWith(
      tx,
      USER.id,
      expect.arrayContaining([
        "PRIMARY_PROCESSING",
        "STREAM_DATA_PROCESSING",
        "SESSION_BOOKING",
        "MARKETING_COMMS",
      ]),
    );
    expect(tx.newsletterMailingListMember.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { email: "invitee@example.com" },
        update: expect.objectContaining({
          userId: USER.id,
          status: "SUBSCRIBED",
          consentIpHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          consentUserAgent: "Test browser",
        }),
      }),
    );
  });

  it("an SSO JIT member (active membership) is eligible without an invitation", async () => {
    mockMembership.mockResolvedValue({ id: "m_1" });
    mockInvitation.mockResolvedValue(null);
    await expect(completeOnboardingGateAction(validGate())).resolves.toEqual({
      success: true,
    });
  });

  it("a lost claim records no consent", async () => {
    tx.user.updateMany.mockResolvedValue({ count: 0 });
    await expect(completeOnboardingGateAction(validGate())).resolves.toEqual({
      success: true,
    });
    expect(mockEnsureConsent).not.toHaveBeenCalled();
  });

  it("an already onboarded user is a no-op success", async () => {
    mockGetSession.mockResolvedValue({
      user: { ...USER, onboardingCompleted: true },
    });
    await expect(completeOnboardingGateAction(validGate())).resolves.toEqual({
      success: true,
    });
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});
