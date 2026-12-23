/** @vitest-environment node */

/**
 * Inbox search by phone and by payment id: the phone is matched in its stored
 * form, and a `pay_` or `order_` id is resolved to the payment row and matched
 * through the case's payment subject.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  requireBackofficeSurface: vi.fn(async function () {
    return {
      session: { user: { id: "op-1", role: "STAFF" } },
    };
  }),
}));
vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    supportCase: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
      fields: { statutoryDueAt: "statutoryDueAt" },
    },
    payment: { findUnique: vi.fn() },
  },
}));

import { NextRequest } from "next/server";

import prisma from "../../lib/prisma";
import { GET } from "../../app/api/staff/support-inbox/route";
import {
  inboxCaseWhere,
  inboxPaymentKey,
  parseInboxFilters,
} from "../../lib/support/inbox-query";

const db = vi.mocked(prisma, { deep: true });

const search = (q: string) =>
  GET(
    new NextRequest(
      `https://test/api/staff/support-inbox?view=all&q=${encodeURIComponent(q)}`,
    ),
  );

/** The search arms of the where the list counted with. */
function searchArms(): Record<string, unknown>[] {
  const where = db.supportCase.count.mock.calls[0][0]?.where as {
    AND: Record<string, unknown>[];
  };
  const clause = where.AND.find(
    (part) =>
      Array.isArray(part.OR) && JSON.stringify(part.OR).includes('"title"'),
  );
  return clause?.OR as Record<string, unknown>[];
}

beforeEach(() => vi.clearAllMocks());

describe("search by phone", () => {
  it("matches the requester's phone and the callback phone in stored form", async () => {
    const response = await search("98765 43210");
    expect(response.status).toBe(200);
    const arms = searchArms();
    expect(arms).toContainEqual({ requester: { phone: "+919876543210" } });
    expect(arms).toContainEqual({ callbackPhone: "+919876543210" });
    expect(db.payment.findUnique).not.toHaveBeenCalled();
  });

  it("adds no phone arm for text that is not a phone number", () => {
    const where = inboxCaseWhere(
      parseInboxFilters((key) => (key === "q" ? "invoice" : null), "op-1"),
    );
    expect(JSON.stringify(where)).not.toContain("callbackPhone");
  });
});

describe("search by payment id", () => {
  it("resolves a pay_ id on its unique column and matches the case's payment", async () => {
    db.payment.findUnique.mockResolvedValue({ id: "payment-row-1" } as never);
    await search("pay_Abc123");
    expect(db.payment.findUnique).toHaveBeenCalledWith({
      where: { gatewayPaymentId: "pay_Abc123" },
      select: { id: true },
    });
    expect(searchArms()).toContainEqual({
      subjects: {
        some: { subjectType: "PAYMENT", subjectId: "payment-row-1" },
      },
    });
  });

  it("resolves an order_ id on the order column", async () => {
    db.payment.findUnique.mockResolvedValue({ id: "payment-row-2" } as never);
    await search("order_Xyz789");
    expect(db.payment.findUnique).toHaveBeenCalledWith({
      where: { paymentIntent: "order_Xyz789" },
      select: { id: true },
    });
    expect(searchArms()).toContainEqual({
      subjects: {
        some: { subjectType: "PAYMENT", subjectId: "payment-row-2" },
      },
    });
  });

  it("adds no payment arm when no payment has that id", async () => {
    db.payment.findUnique.mockResolvedValue(null);
    await search("pay_Missing");
    expect(JSON.stringify(searchArms())).not.toContain("subjects");
  });

  it("takes a row id as typed and never looks up free text", async () => {
    const id = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    expect(inboxPaymentKey(id.toUpperCase())).toEqual({ id });
    expect(inboxPaymentKey("refund please")).toBeNull();
    await search("refund please");
    expect(db.payment.findUnique).not.toHaveBeenCalled();
  });
});
