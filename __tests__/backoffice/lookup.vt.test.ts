/**
 * @vitest-environment node
 */

/**
 * The console's record lookup: a pasted id, email, phone or case reference is
 * read one way, matched exactly, and only on kinds the viewer may open.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
const mockDb = vi.hoisted(() => ({
  user: { findMany: vi.fn() },
  payment: { findUnique: vi.fn() },
  refund: { findUnique: vi.fn() },
  dispute: { findUnique: vi.fn() },
  supportCase: { findUnique: vi.fn() },
  appointment: { findUnique: vi.fn() },
  organization: { findUnique: vi.fn(), findMany: vi.fn() },
}));
// Getters, so each model is read when a query runs, after `mockDb` exists.
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    get user() {
      return mockDb.user;
    },
    get payment() {
      return mockDb.payment;
    },
    get refund() {
      return mockDb.refund;
    },
    get dispute() {
      return mockDb.dispute;
    },
    get supportCase() {
      return mockDb.supportCase;
    },
    get appointment() {
      return mockDb.appointment;
    },
    get organization() {
      return mockDb.organization;
    },
  },
}));

import { resolveBackofficeCapability } from "@/lib/backoffice/capability";
import { lookupRecords } from "@/lib/backoffice/lookup";
import {
  detectLookupKind,
  normaliseLookupQuery,
} from "@/lib/backoffice/lookup-query";

const admin = resolveBackofficeCapability("ADMIN", "admin");
const staff = resolveBackofficeCapability("STAFF", "staff");
if (!admin || !staff) throw new Error("capabilities must resolve");

const UUID = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const paymentRow = {
  id: "p-1",
  amountPaise: 120_000,
  paymentStatus: "SUCCEEDED",
  user: { name: "Asha K", email: "asha@example.test" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.user.findMany.mockResolvedValue([]);
  mockDb.organization.findMany.mockResolvedValue([]);
  for (const model of [
    mockDb.payment,
    mockDb.refund,
    mockDb.dispute,
    mockDb.supportCase,
    mockDb.appointment,
    mockDb.organization,
  ]) {
    model.findUnique.mockResolvedValue(null);
  }
});

describe("detectLookupKind", () => {
  it.each([
    ["pay_Abc123", "payment"],
    ["order_Xyz", "order"],
    ["rfnd_1", "refund"],
    ["disp_9", "dispute"],
    ["FAM-2026-000412", "case"],
    ["fam-2026-000412", "case"],
    ["asha@example.test", "email"],
    ["pay_asha@example.test", "email"],
    [UUID, "id"],
    [UUID.toUpperCase(), "id"],
    // A cuid names no row now: it is read as text, never as an id.
    ["cm3k2j1x80000abcd1234efgh", "text"],
    ["98765 43210", "phone"],
    ["09876543210", "phone"],
    ["+919876543210", "phone"],
    ["asha", "text"],
  ])("reads %s as %s", (text, kind) => {
    expect(detectLookupKind(text)).toBe(kind);
  });

  it.each(["", "  ", "as"])("does not look up %j", (text) => {
    expect(detectLookupKind(text)).toBeNull();
  });
});

describe("lookupRecords", () => {
  it.each([
    ["PAY_Abc123", "payment", { gatewayPaymentId: "pay_Abc123" }],
    ["Order_Xyz9", "payment", { paymentIntent: "order_Xyz9" }],
    ["RFND_Qw12", "refund", { refundId: "rfnd_Qw12" }],
    ["DISP_Zx34", "dispute", { disputeId: "disp_Zx34" }],
  ] as const)(
    "looks up %s by the stored lower-case prefix and keeps the rest of the id as typed",
    async (typed, model, where) => {
      await lookupRecords(admin, typed);
      expect(mockDb[model].findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where }),
      );
    },
  );

  it("still reads an upper-case prefix before an @ as an email", () => {
    expect(detectLookupKind("PAY_asha@example.test")).toBe("email");
    expect(normaliseLookupQuery(" PAY_asha@example.test ")).toBe(
      "PAY_asha@example.test",
    );
  });

  it("opens the payment a pasted pay_ id names, by exact match", async () => {
    mockDb.payment.findUnique.mockResolvedValue(paymentRow);
    const results = await lookupRecords(admin, " pay_Abc123 ");
    expect(mockDb.payment.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { gatewayPaymentId: "pay_Abc123" } }),
    );
    expect(results).toEqual([
      expect.objectContaining({
        kind: "payment",
        id: "p-1",
        href: "/dashboard/admin/payments/p-1",
      }),
    ]);
    expect(mockDb.user.findMany).not.toHaveBeenCalled();
  });

  it("opens a refund on the payment it came from", async () => {
    mockDb.refund.findUnique.mockResolvedValue({
      id: "r-1",
      refundId: "rfnd_1",
      amountPaise: 50_000,
      status: "FAILED",
      paymentId: "p-1",
    });
    const [result] = await lookupRecords(staff, "rfnd_1");
    expect(result).toMatchObject({
      kind: "refund",
      href: "/dashboard/staff/payments/p-1",
      // Its trace is its payment's.
      trace: { kind: "payment", id: "p-1" },
    });
  });

  it("names the trace each record opens: a payment its own, a case its booking's, a person their own", async () => {
    mockDb.payment.findUnique.mockResolvedValue(paymentRow);
    const [payment] = await lookupRecords(admin, "pay_Abc123");
    expect(payment.trace).toEqual({ kind: "payment", id: "p-1" });

    mockDb.supportCase.findUnique.mockResolvedValue({
      id: "c-1",
      appointmentId: "appt-7",
      referenceNumber: "FAM-2026-000412",
      title: "Refund request",
      status: "OPEN",
    });
    const [linked] = await lookupRecords(staff, "FAM-2026-000412");
    expect(linked.trace).toEqual({ kind: "appointment", id: "appt-7" });

    // A case about no booking has nothing to trace.
    mockDb.supportCase.findUnique.mockResolvedValue({
      id: "c-2",
      appointmentId: null,
      referenceNumber: "FAM-2026-000413",
      title: "Login trouble",
      status: "OPEN",
    });
    const [unlinked] = await lookupRecords(staff, "FAM-2026-000413");
    expect(unlinked).not.toHaveProperty("trace");

    mockDb.user.findMany.mockResolvedValue([
      { id: "u-1", name: "Asha K", email: "asha@example.test", role: "USER" },
    ]);
    const [person] = await lookupRecords(admin, "asha@example.test");
    expect(person.trace).toEqual({ kind: "user", id: "u-1" });
  });

  it("finds a case by its reference, whatever the case typed", async () => {
    mockDb.supportCase.findUnique.mockResolvedValue({
      id: UUID,
      referenceNumber: "FAM-2026-000412",
      title: "Refund request",
      status: "OPEN",
    });
    const [result] = await lookupRecords(staff, "fam-2026-000412");
    expect(mockDb.supportCase.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { referenceNumber: "FAM-2026-000412" },
      }),
    );
    expect(result.href).toBe(`/dashboard/staff/support/c_${UUID}`);
  });

  it("finds a person by a phone number typed with spaces", async () => {
    await lookupRecords(staff, "98765 43210");
    expect(mockDb.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { phone: "+919876543210" } }),
    );
  });

  it("tries an id against every kind the viewer may open, and no other", async () => {
    await lookupRecords(staff, UUID);
    expect(mockDb.payment.findUnique).toHaveBeenCalled();
    expect(mockDb.supportCase.findUnique).toHaveBeenCalled();
    expect(mockDb.appointment.findUnique).toHaveBeenCalled();
    // Organizations are an admin surface: staff never read them.
    expect(mockDb.organization.findUnique).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockDb.user.findMany.mockResolvedValue([]);
    await lookupRecords(admin, UUID);
    expect(mockDb.organization.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: UUID } }),
    );
  });

  it("matches names by prefix and caps what it returns", async () => {
    mockDb.user.findMany.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({
        id: `u-${i}`,
        name: `Asha ${i}`,
        email: `asha${i}@example.test`,
        role: "USER",
      })),
    );
    mockDb.organization.findMany.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({
        id: `o-${i}`,
        name: `Asha Org ${i}`,
        slug: `asha-${i}`,
        status: "ACTIVE",
      })),
    );
    const results = await lookupRecords(admin, "asha");
    expect(results).toHaveLength(8);
    expect(mockDb.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            { name: { startsWith: "asha", mode: "insensitive" } },
            { email: { startsWith: "asha", mode: "insensitive" } },
          ],
        },
        take: 5,
      }),
    );
  });

  it("reads nothing for text too short to look up", async () => {
    expect(await lookupRecords(admin, "as")).toEqual([]);
    expect(mockDb.user.findMany).not.toHaveBeenCalled();
  });
});
