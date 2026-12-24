/**
 * @vitest-environment node
 */

/**
 * A first-time ORG_OPERATOR owner is onboarded inside the org-create
 * transaction: the CAS claim (role, DOB, consent, onboardingCompleted) runs
 * first, and a lost claim creates no organization.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
const mockRequireApiAuth = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-helpers", () => ({
  requireApiAuth: () => mockRequireApiAuth(),
}));
vi.mock("../../lib/data/org-workspace", () => ({
  getOperatorOrganizations: vi.fn(),
}));
vi.mock("../../lib/email", () => ({
  attemptOnboardingEmail: vi.fn(),
  stageOrgCreatedEmail: vi.fn(async () => null),
}));
vi.mock("../../lib/api/after-safe", () => ({ scheduleAfter: vi.fn() }));
vi.mock("../../lib/enterprise/feature-flag", () => ({
  isHostOrgsEnabled: () => false,
}));
vi.mock("../../lib/compliance/dpdp", () => ({
  ensureConsentPurposes: vi.fn(),
}));

const calls: string[] = [];
const tx = {
  // The account lock at the top of the transaction: one row while the account is live.
  $queryRaw: vi.fn(async () => [{ id: "user-1" }]),
  user: {
    updateMany: vi.fn(async (args: { data: Record<string, unknown> }) => {
      calls.push("orgWorkspaceProfileId" in args.data ? "link" : "claim");
      return { count: 1 };
    }),
    findUnique: vi.fn(async function () {
      return { erasedAt: null };
    }),
    findUniqueOrThrow: vi.fn(async function () {
      return { email: "owner@example.com" };
    }),
  },
  newsletterMailingListMember: { upsert: vi.fn() },
  organization: {
    findUnique: vi.fn(async () => null),
    create: vi.fn(async (args: { data: { id: string; name: string } }) => {
      calls.push("org");
      return { ...args.data, slug: "acme", canSponsor: false, canHost: false };
    }),
    update: vi.fn(),
  },
  billingAccount: {
    create: vi.fn(async function () {
      return { id: "ba_1" };
    }),
  },
  orgMembership: {
    create: vi.fn(async () => {
      calls.push("membership");
      return { id: "m_1" };
    }),
  },
  orgWorkspaceProfile: {
    upsert: vi.fn(async function () {
      return { id: "owp_1" };
    }),
  },
  orgAuditLog: { create: vi.fn() },
};
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: { $transaction: vi.fn() },
}));

import { NextRequest } from "next/server";
import prisma from "../../lib/prisma";
import { ensureConsentPurposes } from "../../lib/compliance/dpdp";
import { POST } from "../../app/api/organizations/route";

const mockTransaction = prisma.$transaction as unknown as Mock;
const mockEnsureConsent = ensureConsentPurposes as unknown as Mock;

const newUser = {
  id: "user-1",
  role: "USER",
  onboardingCompleted: false,
};

const onboarding = {
  name: "Ada Owner",
  dateOfBirth: "1990-06-15",
  termsAccepted: true,
  privacyAccepted: true,
};

function createRequest(body: Record<string, unknown>) {
  return new NextRequest("https://x.test/api/organizations", {
    method: "POST",
    body: JSON.stringify({
      name: "Acme Learning",
      billingEmail: "billing@acme.test",
      ...body,
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  mockRequireApiAuth.mockResolvedValue({ session: { user: newUser } });
  mockTransaction.mockImplementation(async (fn: (t: typeof tx) => unknown) =>
    fn(tx),
  );
});

describe("POST /api/organizations onboarding a first-time owner", () => {
  it("claims onboarding first, then creates org and membership in the same tx", async () => {
    const res = await POST(
      createRequest({
        canSponsor: true,
        canHost: false,
        gstStateCode: "29",
        onboarding: { ...onboarding, marketingConsent: true },
      }),
    );
    expect(res.status).toBe(201);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["claim", "org", "membership"]);

    const claim = tx.user.updateMany.mock.calls[0][0] as unknown as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(claim.where).toEqual({
      id: "user-1",
      onboardingCompleted: { not: true },
      erasedAt: null,
    });
    expect(claim.data).toMatchObject({
      role: "ORG_OPERATOR",
      onboardingCompleted: true,
      name: "Ada Owner",
    });
    expect(claim.data.dateOfBirth).toBeInstanceOf(Date);
    expect(claim.data.termsAcceptedAt).toBeInstanceOf(Date);
    expect(claim.data.adultConfirmedAt).toBeInstanceOf(Date);
    expect(mockEnsureConsent).toHaveBeenCalledWith(
      tx,
      "user-1",
      expect.arrayContaining(["PRIMARY_PROCESSING", "MARKETING_COMMS"]),
    );
  });

  it("a lost claim (second tab, already onboarded) is 409 and creates no org", async () => {
    tx.user.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await POST(
      createRequest({
        canSponsor: true,
        canHost: false,
        gstStateCode: "29",
        onboarding,
      }),
    );
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("ALREADY_ONBOARDED");
    expect(tx.organization.create).not.toHaveBeenCalled();
  });

  it("takes a website only as an http or https link", async () => {
    const res = await POST(
      createRequest({
        canSponsor: true,
        canHost: false,
        gstStateCode: "29",
        website: "ftp://acme.test",
      }),
    );
    expect(res.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("refuses the onboarding block without consent", async () => {
    const res = await POST(
      createRequest({
        canSponsor: true,
        canHost: false,
        gstStateCode: "29",
        onboarding: { ...onboarding, termsAccepted: false },
      }),
    );
    expect(res.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("refuses an under-18 owner", async () => {
    const minor = new Date();
    minor.setUTCFullYear(minor.getUTCFullYear() - 15);
    const res = await POST(
      createRequest({
        canSponsor: true,
        canHost: false,
        gstStateCode: "29",
        onboarding: {
          ...onboarding,
          dateOfBirth: minor.toISOString().slice(0, 10),
        },
      }),
    );
    expect(res.status).toBe(400);
  });

  it("a not-yet-onboarded LEARNER without the onboarding block cannot create an org", async () => {
    const res = await POST(
      createRequest({ canSponsor: true, canHost: false, gstStateCode: "29" }),
    );
    expect(res.status).toBe(403);
  });

  it("an onboarded EXPERT cannot turn into an org owner", async () => {
    mockRequireApiAuth.mockResolvedValue({
      session: {
        user: { id: "user-2", role: "USER", onboardingCompleted: true },
      },
    });
    const res = await POST(
      createRequest({
        canSponsor: true,
        canHost: false,
        gstStateCode: "29",
        onboarding,
      }),
    );
    expect(res.status).toBe(403);
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});

it("refuses a tenant creating an INVOICE-funded org and creates nothing", async () => {
  const res = await POST(
    createRequest({
      canSponsor: true,
      fundingSource: "INVOICE",
      gstStateCode: "29",
      onboarding,
    }),
  );
  expect(res.status).toBe(400);
  expect(mockTransaction).not.toHaveBeenCalled();
});

describe("the registered address sent at creation", () => {
  const address = {
    registeredAddressLine1: "Plot 4, Sarjapur Road",
    registeredCity: "Bengaluru",
    registeredPostalCode: "560035",
    registeredCountryCode: "IN",
  };
  const base = { canSponsor: true, gstStateCode: "29", onboarding };

  it("is saved with the organisation", async () => {
    const res = await POST(createRequest({ ...base, ...address }));
    expect(res.status).toBe(201);
    expect(tx.organization.create.mock.calls[0][0].data).toMatchObject({
      taxInfo: { create: { ...address, registeredAddressLine2: null } },
    });
  });

  it.each([
    ["without a city", { registeredCity: undefined }],
    ["with a five-digit PIN", { registeredPostalCode: "56003" }],
  ])("is refused %s, and nothing is created", async (_name, change) => {
    const res = await POST(createRequest({ ...base, ...address, ...change }));
    expect(res.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
  });
});
