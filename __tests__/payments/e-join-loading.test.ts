/**
 * @vitest-environment node
 */

/**
 * Payments and admin request-path reads load their
 * relation trees in one statement. Each case runs the real reader or route
 * against a recording Prisma stub; handlers that need richer rows than the
 * stub seeds may error after the target read, so only recorded calls assert.
 */

import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  callsTo,
  resetRecording,
  rows,
  settled,
} from "../fixtures/recording-prisma";
import { mockAuthState } from "../fixtures/auth-mocks";

vi.mock(
  "@/lib/prisma",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/recording-prisma")>(
        "../fixtures/recording-prisma",
      )
    ).recordingPrismaModule,
);
vi.mock(
  "@/lib/auth-helpers",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks")>(
        "../fixtures/auth-mocks",
      )
    ).routeAuthModule,
);
vi.mock(
  "@/lib/auth-server",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks")>(
        "../fixtures/auth-mocks",
      )
    ).authServerModule,
);
vi.mock("@/lib/feature-flags", async () => ({
  ...(await vi.importActual<typeof import("@/lib/feature-flags")>(
    "@/lib/feature-flags",
  )),
  ENABLE_TDS_ADMIN_VIEW: true,
}));
vi.mock("@/lib/pdf/supplier", () => ({
  getPlatformSupplier: () => ({ legalName: "Test Supplier" }),
}));
vi.mock("@/lib/pdf/invoice-renderer", () => ({
  renderConsumerInvoicePdf: vi.fn(async () => Buffer.from("pdf")),
}));
vi.mock("@/lib/pdf/credit-note-renderer", () => ({
  renderOrgCreditNotePdf: vi.fn(async () => Buffer.from("pdf")),
}));
vi.mock(
  "@/lib/rate-limit",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks")>(
        "../fixtures/auth-mocks",
      )
    ).rateLimitModule,
);
vi.mock(
  "@/lib/observability/report",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks")>(
        "../fixtures/auth-mocks",
      )
    ).reportModule,
);
vi.mock(
  "@sentry/nextjs",
  async () =>
    (
      await vi.importActual<typeof import("../fixtures/auth-mocks")>(
        "../fixtures/auth-mocks",
      )
    ).sentryModule,
);

import { GET as invoicePdf } from "@/app/api/payments/[paymentId]/invoice/pdf/route";
import { GET as tdsRecords } from "@/app/api/admin/tds/route";
import { GET as referralCredits } from "@/app/api/admin/referrals/credits/route";
import { GET as heldReferrals } from "@/app/api/admin/referrals/held/route";
import { GET as feeWaivers } from "@/app/api/admin/referrals/waivers/route";
import { GET as billingAccount } from "@/app/api/organizations/[orgId]/billing-account/route";
import { GET as creditNotePdf } from "@/app/api/organizations/[orgId]/billing-account/credit-notes/[creditNoteId]/pdf/route";
import { GET as purchaseOrders } from "@/app/api/organizations/[orgId]/billing-account/purchase-orders/route";
import { GET as contracts } from "@/app/api/organizations/[orgId]/contracts/route";
import { GET as contractDetail } from "@/app/api/organizations/[orgId]/contracts/[contractId]/route";
import { GET as programs } from "@/app/api/organizations/[orgId]/programs/route";
import { GET as programDetail } from "@/app/api/organizations/[orgId]/programs/[programId]/route";
import { GET as assignmentDetail } from "@/app/api/organizations/[orgId]/programs/[programId]/assignments/[assignmentId]/route";
import { getOrgEarnings } from "@/lib/payments/payouts/earnings-service";
import { previewOverageForBooking } from "@/lib/payments/billing/overage-preview";
import { handleGroupParticipantsGet } from "@/lib/api/participants/group-participants-route";

const ORG = "33333333-3333-4333-8333-333333333333";
const PROGRAM = "44444444-4444-4444-8444-444444444444";
const CONTRACT = "55555555-5555-4555-8555-555555555555";
const ASSIGNMENT = "66666666-6666-4666-8666-666666666666";
const CREDIT_NOTE = "77777777-7777-4777-8777-777777777777";
const ID = "11111111-1111-4111-8111-111111111111";
const req = (path: string) => new NextRequest(`http://localhost${path}`);
const orgParams = {
  params: Promise.resolve({ orgId: ORG }),
};
type Case = [string, string, string, () => Promise<unknown>];
const reads: Case[] = [
  [
    "invoice pdf",
    "consumerInvoice",
    "findUnique",
    () => invoicePdf(req("/x"), { params: Promise.resolve({ paymentId: ID }) }),
  ],
  [
    "tds records",
    "tDSRecord",
    "findMany",
    () => tdsRecords(req("/api/admin/tds?view=form26q&fy=2026-27")),
  ],
  [
    "referral credits",
    "referralCredit",
    "findMany",
    () => referralCredits(req("/api/admin/referrals/credits")),
  ],
  [
    "held referrals",
    "referral",
    "findMany",
    () => heldReferrals(req("/api/admin/referrals/held")),
  ],
  [
    "fee waivers",
    "expertFeeWaiver",
    "findMany",
    () => feeWaivers(req("/api/admin/referrals/waivers")),
  ],
  [
    "billing account",
    "organization",
    "findUnique",
    () => billingAccount(req("/x"), orgParams),
  ],
  [
    "credit note pdf",
    "creditNote",
    "findFirst",
    () =>
      creditNotePdf(req("/x"), {
        params: Promise.resolve({ orgId: ORG, creditNoteId: CREDIT_NOTE }),
      }),
  ],
  [
    "purchase orders",
    "purchaseOrder",
    "findMany",
    () => purchaseOrders(req("/x"), orgParams),
  ],
  ["contracts", "contract", "findMany", () => contracts(req("/x"), orgParams)],
  [
    "contract detail",
    "contract",
    "findFirst",
    () =>
      contractDetail(req("/x"), {
        params: Promise.resolve({ orgId: ORG, contractId: CONTRACT }),
      }),
  ],
  ["programs", "program", "findMany", () => programs(req("/x"), orgParams)],
  [
    "program detail",
    "program",
    "findFirst",
    () =>
      programDetail(req("/x"), {
        params: Promise.resolve({ orgId: ORG, programId: PROGRAM }),
      }),
  ],
  [
    "assignment detail",
    "programAssignment",
    "findFirst",
    () =>
      assignmentDetail(req("/x"), {
        params: Promise.resolve({
          orgId: ORG,
          programId: PROGRAM,
          assignmentId: ASSIGNMENT,
        }),
      }),
  ],
  [
    "org earnings",
    "organizationEarnings",
    "findMany",
    () => getOrgEarnings(ORG),
  ],
  [
    "overage preview",
    "programAssignment",
    "findFirst",
    () => {
      rows["billingAccount.findUnique"] = { fundingSource: "WALLET" };
      return previewOverageForBooking({
        organizationId: ORG,
        orgMembershipId: "m1",
        coveredPlanType: "CONSULTATION",
        bookingPricePaise: 100000,
        engagementsConsumed: 1,
      });
    },
  ],
  [
    "group participants (webinar)",
    "webinar",
    "findFirst",
    () => handleGroupParticipantsGet(req("/x"), "webinar", ID),
  ],
  [
    "group participants (class)",
    "class",
    "findFirst",
    () => handleGroupParticipantsGet(req("/x"), "class", ID),
  ],
];

beforeEach(() => {
  resetRecording();
  mockAuthState.caller = { id: "u3", role: "ADMIN" };
  mockAuthState.sessionUser = { id: "u3", role: "ADMIN" };
});

it.each(
  reads.map(
    ([name, model, method, run]) => [name, model, method, run] as const,
  ),
)("%s reads in one joined statement", async (_name, model, method, run) => {
  await settled(run());
  const matching = callsTo(model, method);
  expect(matching.length).toBeGreaterThan(0);
  for (const call of matching) {
    expect(call.args).toEqual(
      expect.objectContaining({ relationLoadStrategy: "join" }),
    );
  }
});

it("orders the invoice pdf participant read", async () => {
  await settled(
    invoicePdf(req("/x"), { params: Promise.resolve({ paymentId: ID }) }),
  );
  const [call] = callsTo("consumerInvoice", "findUnique");
  const payment = (call.args.select as Record<string, Record<string, unknown>>)
    ?.payment as Record<string, unknown> | undefined;
  const appointment = payment?.select as
    Record<string, Record<string, unknown>> | undefined;
  const participants = appointment?.appointmentParticipants as
    Record<string, unknown> | undefined;
  expect(participants?.orderBy).toEqual({ id: "asc" });
});
