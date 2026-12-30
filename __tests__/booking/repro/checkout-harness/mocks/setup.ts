// Module mocks and fixtures for driving handleCheckout end to end; import before the module under test.

import { vi } from "vitest";
import "../../../../fixtures/host-time-locks-free";
import type {
  CheckoutInput,
  CheckoutRequest,
} from "../../../../../schemas/checkout";

const mockCreatePaymentIntent = vi.hoisted(() => vi.fn());
export { mockCreatePaymentIntent };

vi.mock("../../../../../lib/prisma", async () => ({
  __esModule: true,
  default: (await vi.importActual<typeof import("../setup")>("../setup")).db,
}));
vi.mock("../../../../../lib/payments/payouts", () => ({
  __esModule: true,
  createEarningsFromPayment: vi.fn(),
}));
vi.mock("../../../../../lib/payments/index", () => ({
  __esModule: true,
  createPaymentIntent: (...a: unknown[]) => mockCreatePaymentIntent(...a),
  cancelPaymentIntent: vi.fn(),
}));
vi.mock("../../../../../utils/appointmentlock", () => ({
  __esModule: true,
  CHECKOUT_WAIT_RETRY_CONFIG: { retryCount: 5 },
  requestLockBudget: () => ({ retryCount: 5 }),
  CHECKOUT_LOCK_TTL_MS: {},
  EventFullError: class extends Error {},
  EventCheckoutBusyError: class extends Error {},
  LearnerBookingBusyError: class extends Error {},
  lockSlotBooking: vi.fn(async function () {
    return { key: "k" };
  }),
  unlockSlotBooking: vi.fn(),
  lockSlotBatch: vi.fn(async function () {
    return { keys: ["slot"], token: "t" };
  }),
  unlockSlotInterval: vi.fn(),
  lockEventCheckout: vi.fn(async function () {
    return { key: "k" };
  }),
  unlockEventCheckout: vi.fn(),
  lockLearnerBooking: vi.fn(async function () {
    return { key: "k" };
  }),
  unlockLearnerBooking: vi.fn(),
  RequestCapBusyError: class extends Error {},
  lockRequestCap: vi.fn(async function () {
    return { key: "cap" };
  }),
  unlockRequestCap: vi.fn(),
  extendLock: vi.fn(async () => true),
  extendSlotInterval: vi.fn(async () => true),
}));
vi.mock("../../../../../lib/compliance/dpdp", () => ({
  __esModule: true,
  checkConsent: vi.fn(async () => true),
}));

/** The buyer row checkout's pricing step reads. */
export function buyerRow(id = "buyer") {
  return { id, learnerProfile: { id: "cp-buyer", billingStateCode: null } };
}

/** A checkout body with the route's defaults; each test names only what it varies. */
export function buildCheckoutInput(
  overrides: Pick<CheckoutInput, "appointmentType"> & Partial<CheckoutInput>,
): CheckoutRequest {
  return {
    clientIdempotencyKey: "key-1",
    planId: "plan-1",
    paymentGateway: "RAZORPAY",
    consumerStateCode: "29",
    ...overrides,
  };
}

/** The gateway mints order `id` for the next checkout. */
export function mintOrder(id: string): void {
  mockCreatePaymentIntent.mockReset();
  mockCreatePaymentIntent.mockResolvedValue({ id, client_secret: "s" });
}

export function silenceConsole(): void {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
}

const WEBINAR_START = new Date(Date.now() + 72 * 3600_000);

/** A published, buyer-paid webinar plan owned by `cons-profile`. */
export const webinarPlan = {
  id: "wplan-1",
  pricePaise: 100_000,
  priceCurrency: "INR",
  maxParticipants: 50,
  refundWindowHours: 24,
  archivedAt: null,
  visibility: "PUBLIC",
  status: "PUBLISHED",
  organizationId: null,
  expertProfileId: "cons-profile",
  expertProfile: {
    id: "cons-profile",
    userId: "cons-user",
    deletedAt: null,
    verificationStatus: "VERIFIED",
  },
};

/** One scheduled `web-1` session three days out, on appointment `appt-webinar`. */
export const webinar = {
  id: "web-1",
  status: "SCHEDULED",
  webinarPlan,
  appointment: {
    id: "appt-webinar",
    occurrences: [
      {
        id: "occ-1",
        startsAt: WEBINAR_START,
        endsAt: new Date(WEBINAR_START.getTime() + 3600_000),
        deletedAt: null,
        completionStatus: "SCHEDULED",
      },
    ],
    participants: [],
  },
};

/** The in-lock event-plan lookup: owned by `cons-profile`, no collaborators. */
export function eventPlanLookup() {
  return {
    expertProfileId: "cons-profile",
    organizationId: null,
    collaborators: [],
  };
}

/** An active `org-1` member on the given rail with programme assignment `pa-1`. */
export function orgMember(
  fundingSource: "PERSONAL" | "WALLET" | "INVOICE" | "LICENSE" = "PERSONAL",
  membershipStatus = "ACTIVE",
) {
  return {
    "organization.findUnique": () => ({
      id: "org-1",
      status: "ACTIVE",
      canSponsor: true,
      billingAccount: {
        id: "ba-1",
        fundingSource,
        creditLimitPaise: null,
        walletBalancePaise: 0,
      },
      paymentDisputes: [],
      invoices: [],
    }),
    "billingAccount.findFirst": () => ({
      id: "ba-1",
      fundingSource,
      creditLimitPaise: null,
    }),
    "orgMembership.findUnique": () => ({
      id: "m-1",
      role: "MEMBER",
      persona: "LEARNER",
      status: membershipStatus,
    }),
    "programAssignment.findFirst": () => ({ id: "pa-1", programId: "prog-1" }),
  };
}
