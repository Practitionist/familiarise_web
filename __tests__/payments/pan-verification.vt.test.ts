/**
 * @vitest-environment node
 */

/**
 * The admin door verifies the PAN and the name stated on it together; a consultant
 * entering a PAN must state that name, and a new PAN or a different name resets the check.
 */

import type { BackofficeSurface } from "../../lib/auth/backoffice-permissions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlatformRole } from "@prisma/client";
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const role = vi.hoisted(() => ({ current: "ADMIN" as PlatformRole }));
vi.mock("../../lib/auth-helpers", async () => {
  const { hasBackofficePermission } = await vi.importActual<
    typeof import("../../lib/auth/backoffice-permissions")
  >("../../lib/auth/backoffice-permissions");
  const { NextResponse } =
    await vi.importActual<typeof import("next/server")>("next/server");
  return {
    requireBackofficeSurface: async (surface: BackofficeSurface) =>
      hasBackofficePermission(role.current, surface)
        ? {
            session: {
              user: { id: "u_admin", role: role.current },
              session: { createdAt: new Date() },
            },
          }
        : { error: NextResponse.json({}, { status: 403 }) },
  };
});
vi.mock("../../lib/auth-server", () => ({ getSession: vi.fn() }));
const signedInAt = vi.hoisted(() => ({ current: new Date() }));
vi.mock("../../lib/api/consultant-profile", () => ({
  requireOwnConsultantProfile: async () => ({
    profileId: "cp_1",
    session: { session: { createdAt: signedInAt.current } },
  }),
}));
vi.mock("../../lib/payments/tax/pan-crypto", () => ({
  encryptPAN: () => ({ encrypted: new Uint8Array([9]), last4: "234F" }),
}));

const PAN = new Uint8Array([1, 2, 3]);
const tx = vi.hoisted(() => ({
  $executeRaw: vi.fn(async () => 1),
  expertProfile: {
    findUnique: vi.fn(async function () {
      return { id: "cp_1" };
    }),
  },
  expertTaxInfo: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
    upsert: vi.fn(async function () {
      return { isPanVerified: false };
    }),
  },
  payoutAccount: {
    findMany: vi.fn(async () => []),
    updateMany: vi.fn(async function () {
      return { count: 0 };
    }),
  },
  opsActionLog: {
    create: vi.fn(async function (_args: unknown) {
      return { id: "log" };
    }),
  },
}));
const db = vi.hoisted(() => ({
  $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
  expertProfile: {
    update: vi.fn(),
    findUnique: vi.fn(async () => null),
  },
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  get default() {
    return db;
  },
}));

import { NextRequest } from "next/server";
import { POST } from "../../app/api/admin/users/[userId]/tax-info/verify-pan/route";
import { PUT } from "../../app/api/consultant/tax-info/route";
import { panReviewVersion } from "../../lib/payments/payouts/review-versions";

/** What the administrator's page showed: the PAN on file, the name stated on it and the record's stamp. */
const REVIEWED = {
  reviewedPanLast4: "234F",
  reviewedPanHolderName: "Asha Rao",
  reviewedPanVersion: panReviewVersion({
    panEncrypted: PAN,
    panHolderName: "Asha Rao",
  }),
};

const verifyPan = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("https://x.test/api", {
      method: "POST",
      body: JSON.stringify({
        reason: "checked on the IT portal",
        ...REVIEWED,
        ...body,
      }),
    }),
    { params: Promise.resolve({ userId: "u_1" }) },
  );

const putTaxInfo = (body: Record<string, unknown>) =>
  PUT(
    new NextRequest("https://x.test/api", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  role.current = "ADMIN";
  tx.expertTaxInfo.updateMany.mockResolvedValue({ count: 1 });
  tx.expertTaxInfo.findUnique.mockResolvedValue({
    id: "ti_1",
    panEncrypted: PAN,
    panLast4: "234F",
    panHolderName: "Asha Rao",
    isPanVerified: false,
  });
});

describe("POST /api/admin/users/[userId]/tax-info/verify-pan", () => {
  it("refuses STAFF before reading anything", async () => {
    role.current = "STAFF";
    expect((await verifyPan({ decision: "VERIFY" })).status).toBe(403);
    expect(tx.expertTaxInfo.updateMany).not.toHaveBeenCalled();
  });

  it("verifies only the PAN and the stated name it read, and answers with that name", async () => {
    const res = await verifyPan({ decision: "VERIFY" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ panHolderName: "Asha Rao" });
    expect(tx.expertTaxInfo.updateMany).toHaveBeenCalledWith({
      where: {
        id: "ti_1",
        panEncrypted: { equals: PAN },
        panLast4: "234F",
        panHolderName: "Asha Rao",
      },
      data: { isPanVerified: true },
    });
  });

  it("refuses a decision that does not name the PAN and the name it reviewed", async () => {
    const res = await verifyPan({
      reviewedPanLast4: undefined,
      reviewedPanHolderName: undefined,
      decision: "VERIFY",
    });
    expect(res.status).toBe(400);
    expect(tx.expertTaxInfo.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a decision that does not carry the stamp of the PAN record it reviewed", async () => {
    const res = await verifyPan({
      decision: "VERIFY",
      reviewedPanVersion: undefined,
    });
    expect(res.status).toBe(400);
    expect(tx.expertTaxInfo.updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ["the stated name", { reviewedPanHolderName: "Asha R Rao" }],
    ["the PAN", { reviewedPanLast4: "999Z" }],
  ])(
    "answers 409 PAN_CHANGED when %s changed after the page loaded, and verifies nothing",
    async (_what, reviewed) => {
      const res = await verifyPan({ decision: "VERIFY", ...reviewed });
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("PAN_CHANGED");
      expect(tx.expertTaxInfo.updateMany).not.toHaveBeenCalled();
    },
  );

  it("answers 409 PAN_CHANGED for a different PAN with the same last four and name, and verifies nothing", async () => {
    tx.expertTaxInfo.findUnique.mockResolvedValue({
      id: "ti_1",
      panEncrypted: new Uint8Array([7, 7, 7]),
      panLast4: "234F",
      panHolderName: "Asha Rao",
      isPanVerified: false,
    });
    const res = await verifyPan({ decision: "VERIFY" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PAN_CHANGED");
    expect(tx.expertTaxInfo.updateMany).not.toHaveBeenCalled();
  });

  it("reads the reviewed name through the same spacing as the stored one", async () => {
    const res = await verifyPan({
      decision: "VERIFY",
      reviewedPanHolderName: " Asha  Rao",
    });
    expect(res.status).toBe(200);
  });

  it("refuses to verify a PAN with no stated name", async () => {
    tx.expertTaxInfo.findUnique.mockResolvedValue({
      id: "ti_1",
      panEncrypted: PAN,
      panLast4: "234F",
      panHolderName: null,
      isPanVerified: false,
    });
    const res = await verifyPan({
      decision: "VERIFY",
      reviewedPanHolderName: null,
      reviewedPanVersion: panReviewVersion({
        panEncrypted: PAN,
        panHolderName: null,
      }),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PAN_NAME_MISSING");
    expect(tx.expertTaxInfo.updateMany).not.toHaveBeenCalled();
  });

  it("answers 409 PAN_CHANGED when the PAN or its name changed under the read", async () => {
    tx.expertTaxInfo.updateMany.mockResolvedValue({ count: 0 });
    const res = await verifyPan({ decision: "VERIFY" });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("PAN_CHANGED");
  });
});

describe("PUT /api/consultant/tax-info", () => {
  it("asks a session signed in over 15 minutes ago to sign in again, before any write", async () => {
    signedInAt.current = new Date(Date.now() - 16 * 60_000);
    const res = await putTaxInfo({
      panNumber: "ABCDE1234F",
      panHolderName: "Asha Rao",
    });
    signedInAt.current = new Date();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("REAUTH_REQUIRED");
    expect(tx.expertTaxInfo.upsert).not.toHaveBeenCalled();
  });

  it("refuses a PAN without the name on it", async () => {
    const res = await putTaxInfo({ panNumber: "ABCDE1234F" });
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("PAN_HOLDER_NAME_REQUIRED");
    expect(tx.expertTaxInfo.upsert).not.toHaveBeenCalled();
  });

  it.each([
    ["a new PAN", { panNumber: "ABCDE1234F", panHolderName: "Asha Rao" }, true],
    ["a different name", { panHolderName: "Asha R Rao" }, true],
    ["the same name", { panHolderName: "Asha Rao" }, false],
    [
      "the same name spaced differently",
      { panHolderName: " Asha \t Rao " },
      false,
    ],
  ])("%s resets the PAN check: %s", async (_label, body, resets) => {
    await putTaxInfo(body);
    const [{ update }] = tx.expertTaxInfo.upsert.mock.calls[0] as unknown as [
      { update: Record<string, unknown> },
    ];
    expect(update.isPanVerified === false).toBe(resets);
    expect(tx.payoutAccount.updateMany).toHaveBeenCalledTimes(resets ? 1 : 0);
  });

  it("reads a stored name through the same spacing, and stores a new one with single spaces", async () => {
    tx.expertTaxInfo.findUnique.mockResolvedValueOnce({
      panHolderName: "Asha  Rao",
    });
    await putTaxInfo({ panHolderName: "Asha Rao" });
    await putTaxInfo({ panHolderName: "Asha  R   Rao" });
    const [unchanged, changed] = tx.expertTaxInfo.upsert.mock.calls.map(
      (call) =>
        (call as unknown as [{ update: Record<string, unknown> }])[0].update,
    );
    expect(unchanged).not.toHaveProperty("isPanVerified");
    expect(changed).toMatchObject({
      panHolderName: "Asha R Rao",
      isPanVerified: false,
    });
  });
});
