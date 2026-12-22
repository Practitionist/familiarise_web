/**
 * @jest-environment node
 */

/**
 * Authorization & Access Control Tests
 *
 * Covers:
 * - authorizeEventAccess: consultant, consultee, stranger, admin for all 4 event types
 * - Reschedule route: participant check via if-else chain, ADMIN/STAFF only
 *   through the platform door's grant
 * - Cancel route: participant check, ADMIN/STAFF bypass, stranger gets 403
 *
 * Verifies Part 1 Bug 02 (allocate/validate auth), Part 1 Bug 03 (reschedule auth),
 * Part 2 Bug 01 (if-else if chain for mutually exclusive event types),
 * Part 2 Bug 02 (reschedule auth returns proper 403),
 * Part 2 Bug 04 (cancel auth)
 */

jest.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    consultation: { findUnique: jest.fn() },
    mentorship: { findUnique: jest.fn() },
    webinar: { findUnique: jest.fn() },
    class: { findUnique: jest.fn() },
    $transaction: jest.fn(),
    // #1006 — cancel resolves the refund facts across the WHOLE booking, so it
    // reads every appointment of the parent request, not just the one it was
    // handed. #1003 — group-event cancel reads the attendee roster off the
    // payments to notify them. Both default to empty here; the refund paths
    // have their own suites.
    appointment: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      // #1554 — the refund context reads the one wrapper; none here.
      findFirst: jest.fn().mockResolvedValue(null),
    },
    payment: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    // #1780 R-3 — free seats are read off the participant rows as well.
    appointmentParticipant: { findMany: jest.fn().mockResolvedValue([]) },
    // #1580 C-P1-5 — group-event cancel and reschedule read the ACCEPTED
    // collaborators for the recipient list. Default to none.
    collaborator: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    orgMembership: { count: jest.fn(), findUnique: jest.fn() },
    appointmentOccurrence: { findMany: jest.fn(), deleteMany: jest.fn() },
    // #1008 — reschedule/cancel routes read prisma.dispute.findFirst.
    dispute: { findFirst: jest.fn().mockResolvedValue(null) },
    $disconnect: jest.fn(),
  },
}));

jest.mock("../../lib/payments/operations/event-refunds", () => ({
  classSeriesLedgers: jest.fn().mockResolvedValue(new Map()),
  stampWholeEventRefundsOwed: jest.fn().mockResolvedValue(new Map()),
  refundWholeEventPayments: jest.fn().mockResolvedValue({
    refundsIssued: 0,
    refundedPaise: 0,
    childRefundIds: [],
    failures: [],
  }),
}));
// ─── Imports ────────────────────────────────────────────────────────────────

import "../fixtures/appointment-route-edges";
import { cancelRescheduleTx } from "../fixtures/cancel-reschedule-tx";

jest.mock("../../lib/novu", () => ({
  notifyAppointmentCancelled: jest.fn().mockResolvedValue(undefined),
}));
import type { NextRequest } from "next/server";
import type { Session } from "@/lib/auth";
import prisma from "@/lib/prisma";
import { getSession } from "@/lib/auth-server";
import {
  authorizeEventAccess,
  isPrivileged,
  resolveEventHostActor,
} from "@/lib/auth-helpers";
import { POST as rescheduleHandler } from "@/app/api/appointments/[appointmentId]/reschedule/route";
import { POST as cancelHandler } from "@/app/api/appointments/[appointmentId]/cancel/route";
import { grantPlatformCancel } from "@/lib/booking/platform-cancel";
import { grantPlatformReschedule } from "@/lib/booking/platform-reschedule";
import { createMockRevocationRetryTable } from "../fixtures/stream-mocks";

// ─── Session Factories ──────────────────────────────────────────────────────

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    user: {
      id: "user-1",
      name: "Test User",
      role: "USER",
      expertProfileId: null,
      learnerProfileId: null,
      expertProfile: null,
      learnerProfile: null,
      staffProfileId: null,
      adminProfileId: null,
      ...overrides,
    },
  } as unknown as Session;
}

function consultantSession() {
  return makeSession({
    id: "consultant-user",
    role: "USER",
    expertProfileId: "cp-001",
    learnerProfileId: null,
    expertProfile: { id: "cp-001" },
    learnerProfile: null,
  });
}

function consulteeSession() {
  return makeSession({
    id: "consultee-user",
    role: "USER",
    expertProfileId: null,
    learnerProfileId: "ce-001",
    expertProfile: null,
    learnerProfile: { id: "ce-001" },
  });
}

function strangerSession() {
  return makeSession({
    id: "stranger-user",
    role: "USER",
    expertProfileId: null,
    learnerProfileId: "ce-stranger",
    expertProfile: null,
    learnerProfile: { id: "ce-stranger" },
  });
}

function adminSession() {
  return makeSession({
    id: "admin-user",
    role: "ADMIN",
    twoFactorEnabled: true,
    expertProfileId: null,
    learnerProfileId: null,
    expertProfile: null,
    learnerProfile: null,
    adminProfileId: "admin-001",
  });
}

function staffSession() {
  return makeSession({
    id: "staff-user",
    role: "STAFF",
    twoFactorEnabled: true,
    expertProfileId: null,
    learnerProfileId: null,
    expertProfile: null,
    learnerProfile: null,
    staffProfileId: "staff-001",
  });
}

// ─── Request Helpers ────────────────────────────────────────────────────────

function makeRescheduleRequest(appointmentId: string, type: string) {
  return new Request(
    `http://localhost/api/appointments/${appointmentId}/reschedule?type=${type}`,
    { method: "POST" },
  ) as unknown as NextRequest;
}

function makeCancelRequest(
  appointmentId: string,
  body?: Record<string, unknown>,
) {
  const url = `http://localhost/api/appointments/${appointmentId}/cancel`;
  return new Request(url, {
    method: "POST",
    ...(body
      ? {
          body: JSON.stringify(body),
          headers: { "Content-Type": "application/json" },
        }
      : {}),
  }) as unknown as NextRequest;
}

function makeParams(appointmentId: string) {
  return { params: Promise.resolve({ appointmentId }) };
}

// ─── Appointment Factories ──────────────────────────────────────────────────

const FUTURE_DATE = new Date(Date.now() + 48 * 60 * 60 * 1000);

function makeSlot(id: string, startsAt: Date) {
  return {
    completionStatus: "SCHEDULED",
    ordinal: 1,
    id,
    startsAt,
    endsAt: new Date(startsAt.getTime() + 30 * 60 * 1000),
    isTentative: false,
    appointmentId: "apt-1",
    createdAt: new Date(),
  };
}

function makeConsultationAppointment() {
  return {
    id: "apt-1",
    appointmentType: "CONSULTATION",
    occurrences: [makeSlot("slot-1", FUTURE_DATE)],
    consultation: {
      id: "cons-1",
      status: "APPROVED",
      consultationPlan: {
        title: "Test Plan",
        expertProfileId: "cp-001",
        expertProfile: {
          id: "cp-001",
          user: { id: "consultant-user", name: "Dr. Smith" },
        },
      },
      requestedById: "ce-001",
      requestedBy: {
        id: "ce-001",
        user: { id: "consultee-user", name: "John Doe" },
      },
    },
    mentorship: null,
    webinar: null,
    class: null,
  };
}

function makeSubscriptionAppointment() {
  return {
    id: "apt-1",
    appointmentType: "MENTORSHIP",
    occurrences: [makeSlot("slot-1", FUTURE_DATE)],
    consultation: null,
    mentorship: {
      id: "sub-1",
      status: "APPROVED",
      mentorshipPlan: {
        title: "Monthly Plan",
        expertProfileId: "cp-001",
        expertProfile: {
          id: "cp-001",
          user: { id: "consultant-user", name: "Dr. Smith" },
        },
      },
      requestedById: "ce-001",
      requestedBy: {
        id: "ce-001",
        user: { id: "consultee-user", name: "John Doe" },
      },
    },
    webinar: null,
    class: null,
  };
}

function makeWebinarAppointment() {
  return {
    id: "apt-1",
    appointmentType: "WEBINAR",
    occurrences: [makeSlot("slot-1", FUTURE_DATE)],
    consultation: null,
    mentorship: null,
    webinar: {
      id: "web-1",
      status: "SCHEDULED",
      webinarPlan: {
        expertProfileId: "cp-001",
      },
    },
    class: null,
  };
}

function makeClassAppointment() {
  return {
    id: "apt-1",
    appointmentType: "CLASS",
    occurrences: [makeSlot("slot-1", FUTURE_DATE)],
    consultation: null,
    mentorship: null,
    webinar: null,
    class: {
      id: "cls-1",
      status: "SCHEDULED",
      classPlan: {
        expertProfileId: "cp-001",
      },
    },
  };
}

const ONE_TO_ONE_KINDS = ["consultation", "mentorship"] as const;

const ACTIVE_EXPERT_OF_ORG = {
  organizationId: "org-1",
  expertProfileId: "cp-001",
  status: "ACTIVE",
  persona: "EXPERT",
};

/** The same booking with its plan owned by organisation `org-1`. */
function organisationBooking(
  kind: (typeof ONE_TO_ONE_KINDS)[number] | "webinar" | "class",
) {
  const owned = <P extends object>(plan: P) => ({
    ...plan,
    organizationId: "org-1",
  });
  switch (kind) {
    case "consultation": {
      const booking = makeConsultationAppointment();
      return {
        ...booking,
        consultation: {
          ...booking.consultation,
          consultationPlan: owned(booking.consultation.consultationPlan),
        },
      };
    }
    case "mentorship": {
      const booking = makeSubscriptionAppointment();
      return {
        ...booking,
        mentorship: {
          ...booking.mentorship,
          mentorshipPlan: owned(booking.mentorship.mentorshipPlan),
        },
      };
    }
    case "webinar": {
      const booking = makeWebinarAppointment();
      return {
        ...booking,
        webinar: {
          ...booking.webinar,
          webinarPlan: owned(booking.webinar.webinarPlan),
        },
      };
    }
    case "class": {
      const booking = makeClassAppointment();
      return {
        ...booking,
        class: { ...booking.class, classPlan: owned(booking.class.classPlan) },
      };
    }
  }
}

// ─── Mock Transaction ───────────────────────────────────────────────────────

function makeMockTx(appointmentData: unknown = null) {
  return {
    ...cancelRescheduleTx(appointmentData, "SCHEDULED"),
    streamRevocationOutbox: createMockRevocationRetryTable(),
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// Unit Tests: authorizeEventAccess
// ═══════════════════════════════════════════════════════════════════════════════

describe("authorizeEventAccess", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // ─── ADMIN/STAFF bypass ─────────────────────────────────────────────────

  describe("privileged bypass", () => {
    it("should allow ADMIN without any DB lookup", async () => {
      const result = await authorizeEventAccess(
        adminSession(),
        "consultation",
        "any-id",
        "GET",
      );
      expect(result).toBeNull();
      expect(prisma.consultation.findUnique).not.toHaveBeenCalled();
    });

    it("should allow STAFF without any DB lookup", async () => {
      const result = await authorizeEventAccess(
        staffSession(),
        "webinar",
        "any-id",
        "GET",
      );
      expect(result).toBeNull();
      expect(prisma.webinar.findUnique).not.toHaveBeenCalled();
    });
  });

  // ─── CONSULTATION ─────────────────────────────────────────────────────

  describe("consultation", () => {
    it("should allow consultant who owns the plan", async () => {
      (prisma.consultation.findUnique as jest.Mock).mockResolvedValue({
        requestedById: "ce-001",
        consultationPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        consultantSession(),
        "consultation",
        "cons-1",
        "GET",
      );
      expect(result).toBeNull();
    });

    it("should allow consultee who requested the consultation", async () => {
      (prisma.consultation.findUnique as jest.Mock).mockResolvedValue({
        requestedById: "ce-001",
        consultationPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        consulteeSession(),
        "consultation",
        "cons-1",
        "GET",
      );
      expect(result).toBeNull();
    });

    it("should reject stranger with 403", async () => {
      (prisma.consultation.findUnique as jest.Mock).mockResolvedValue({
        requestedById: "ce-001",
        consultationPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        strangerSession(),
        "consultation",
        "cons-1",
        "GET",
      );
      expect(result).not.toBeNull();
      const body = await result!.json();
      expect(result!.status).toBe(403);
      expect(body.error).toContain("not authorized");
    });

    it("should reject when consultation not found", async () => {
      (prisma.consultation.findUnique as jest.Mock).mockResolvedValue(null);

      const result = await authorizeEventAccess(
        consulteeSession(),
        "consultation",
        "nonexistent",
        "GET",
      );
      expect(result).not.toBeNull();
      expect(result!.status).toBe(403);
    });
  });

  // ─── MENTORSHIP ─────────────────────────────────────────────────────

  describe("subscription", () => {
    it("should allow consultant who owns the plan", async () => {
      (prisma.mentorship.findUnique as jest.Mock).mockResolvedValue({
        requestedById: "ce-001",
        mentorshipPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        consultantSession(),
        "subscription",
        "sub-1",
        "GET",
      );
      expect(result).toBeNull();
    });

    it("should allow consultee who requested the subscription", async () => {
      (prisma.mentorship.findUnique as jest.Mock).mockResolvedValue({
        requestedById: "ce-001",
        mentorshipPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        consulteeSession(),
        "subscription",
        "sub-1",
        "GET",
      );
      expect(result).toBeNull();
    });

    it("should reject stranger with 403", async () => {
      (prisma.mentorship.findUnique as jest.Mock).mockResolvedValue({
        requestedById: "ce-001",
        mentorshipPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        strangerSession(),
        "subscription",
        "sub-1",
        "GET",
      );
      expect(result).not.toBeNull();
      expect(result!.status).toBe(403);
    });
  });

  // ─── WEBINAR ──────────────────────────────────────────────────────────

  describe("webinar", () => {
    it("should allow consultant who owns the webinar plan", async () => {
      (prisma.webinar.findUnique as jest.Mock).mockResolvedValue({
        webinarPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        consultantSession(),
        "webinar",
        "web-1",
        "GET",
      );
      expect(result).toBeNull();
    });

    it("takes an organisation plan's named expert only while an active expert of that organisation", async () => {
      (prisma.webinar.findUnique as jest.Mock).mockResolvedValue({
        webinarPlan: {
          id: "wp-1",
          expertProfileId: "cp-001",
          organizationId: "org-1",
        },
      });
      const membershipCount = prisma.orgMembership.count as jest.Mock;
      // Suspended in the organisation: no operator rights either.
      (prisma.orgMembership.findUnique as jest.Mock).mockResolvedValue({
        status: "SUSPENDED",
        persona: "EXPERT",
        organization: { status: "ACTIVE" },
      });

      membershipCount.mockResolvedValue(1);
      for (const method of ["GET", "PUT"]) {
        expect(
          await authorizeEventAccess(
            consultantSession(),
            "webinar",
            "web-1",
            method,
          ),
        ).toBeNull();
      }
      expect(membershipCount).toHaveBeenCalledWith({
        where: {
          organizationId: "org-1",
          expertProfileId: "cp-001",
          status: "ACTIVE",
          persona: "EXPERT",
        },
      });

      membershipCount.mockResolvedValue(0);
      for (const method of ["GET", "PUT"]) {
        const refused = await authorizeEventAccess(
          consultantSession(),
          "webinar",
          "web-1",
          method,
        );
        expect(refused?.status).toBe(403);
      }
    });

    it("should reject consultee (webinar has no requestedById)", async () => {
      (prisma.webinar.findUnique as jest.Mock).mockResolvedValue({
        webinarPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        consulteeSession(),
        "webinar",
        "web-1",
        "GET",
      );
      // Consultee can't access webinar since it only checks consultantProfileId
      expect(result).not.toBeNull();
      expect(result!.status).toBe(403);
    });

    it("should reject stranger with 403", async () => {
      (prisma.webinar.findUnique as jest.Mock).mockResolvedValue({
        webinarPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        strangerSession(),
        "webinar",
        "web-1",
        "GET",
      );
      expect(result!.status).toBe(403);
    });
  });

  // ─── CLASS ────────────────────────────────────────────────────────────

  describe("class", () => {
    it("should allow consultant who owns the class plan", async () => {
      (prisma.class.findUnique as jest.Mock).mockResolvedValue({
        classPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        consultantSession(),
        "class",
        "cls-1",
        "GET",
      );
      expect(result).toBeNull();
    });

    it("should reject consultee (class has no requestedById)", async () => {
      (prisma.class.findUnique as jest.Mock).mockResolvedValue({
        classPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        consulteeSession(),
        "class",
        "cls-1",
        "GET",
      );
      expect(result).not.toBeNull();
      expect(result!.status).toBe(403);
    });

    it("should reject stranger with 403", async () => {
      (prisma.class.findUnique as jest.Mock).mockResolvedValue({
        classPlan: { expertProfileId: "cp-001" },
      });

      const result = await authorizeEventAccess(
        strangerSession(),
        "class",
        "cls-1",
        "GET",
      );
      expect(result!.status).toBe(403);
    });
  });

  // ─── Mutually exclusive if-else if chain (Part 2 Bug 01) ──────────────

  describe("if-else if chain prevents cross-type lookup", () => {
    it("should only query consultation table for consultation type", async () => {
      (prisma.consultation.findUnique as jest.Mock).mockResolvedValue({
        requestedById: "ce-001",
        consultationPlan: { expertProfileId: "cp-001" },
      });

      await authorizeEventAccess(
        consultantSession(),
        "consultation",
        "cons-1",
        "GET",
      );

      expect(prisma.consultation.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.mentorship.findUnique).not.toHaveBeenCalled();
      expect(prisma.webinar.findUnique).not.toHaveBeenCalled();
      expect(prisma.class.findUnique).not.toHaveBeenCalled();
    });

    it("should only query webinar table for webinar type", async () => {
      (prisma.webinar.findUnique as jest.Mock).mockResolvedValue({
        webinarPlan: { expertProfileId: "cp-001" },
      });

      await authorizeEventAccess(
        consultantSession(),
        "webinar",
        "web-1",
        "GET",
      );

      expect(prisma.webinar.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.consultation.findUnique).not.toHaveBeenCalled();
      expect(prisma.mentorship.findUnique).not.toHaveBeenCalled();
      expect(prisma.class.findUnique).not.toHaveBeenCalled();
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Unit Tests: resolveEventHostActor shares the named-expert rule
// ═══════════════════════════════════════════════════════════════════════════════

describe("resolveEventHostActor on a plan's named expert", () => {
  const activeExpertCount = prisma.orgMembership.count as jest.Mock;
  const membership = prisma.orgMembership.findUnique as jest.Mock;
  const ORG_PLAN = {
    id: "plan-1",
    expertProfileId: "cp-001",
    organizationId: "org-1",
  };
  // Each event type's read, and the relation its plan hangs off.
  const PLAN_READS = {
    consultation: [prisma.consultation.findUnique, "consultationPlan"],
    subscription: [prisma.mentorship.findUnique, "mentorshipPlan"],
    webinar: [prisma.webinar.findUnique, "webinarPlan"],
    class: [prisma.class.findUnique, "classPlan"],
  } as const;

  beforeEach(() => {
    jest.clearAllMocks();
    activeExpertCount.mockResolvedValue(0);
    membership.mockResolvedValue(null);
  });

  describe.each(["consultation", "subscription", "webinar", "class"] as const)(
    "%s",
    (eventType) => {
      const planIs = (plan: typeof ORG_PLAN | { expertProfileId: string }) => {
        const [read, relation] = PLAN_READS[eventType];
        (read as jest.Mock).mockResolvedValue({
          requestedById: "ce-001",
          [relation]: { organizationId: null, ...plan },
        });
      };
      const hostActor = (session = consultantSession()) =>
        resolveEventHostActor(session, eventType, "event-1");
      const editGate = () =>
        authorizeEventAccess(
          consultantSession(),
          eventType,
          "event-1",
          "PATCH",
        );

      it("answers the named expert of an organisation's plan as the event edit gate does", async () => {
        planIs(ORG_PLAN);

        activeExpertCount.mockResolvedValue(1);
        expect(await hostActor()).toBe("consultant");
        expect(await editGate()).toBeNull();
        expect(activeExpertCount).toHaveBeenLastCalledWith({
          where: {
            organizationId: "org-1",
            expertProfileId: "cp-001",
            status: "ACTIVE",
            persona: "EXPERT",
          },
        });

        activeExpertCount.mockResolvedValue(0);
        expect(await hostActor()).toBeNull();
        expect((await editGate())?.status).toBe(403);
      });

      it("keeps the host-org answer for a named expert who is separately an operator", async () => {
        planIs(ORG_PLAN);
        membership.mockResolvedValue({
          status: "ACTIVE",
          role: "MANAGER",
          persona: null,
          organization: { status: "ACTIVE" },
        });

        expect(await hostActor()).toBe("host-org");
      });

      it("reads no membership for an independent expert's own plan", async () => {
        planIs({ expertProfileId: "cp-001" });

        expect(await hostActor()).toBe("consultant");
        expect(activeExpertCount).not.toHaveBeenCalled();
        expect(membership).not.toHaveBeenCalled();
      });

      it("answers staff before any read", async () => {
        expect(await hostActor(staffSession())).toBe("staff");
        expect(PLAN_READS[eventType][0]).not.toHaveBeenCalled();
        expect(activeExpertCount).not.toHaveBeenCalled();
      });

      it("judges a former expert as a party no differently", async () => {
        planIs(ORG_PLAN);

        expect(
          await resolveEventHostActor(
            consultantSession(),
            eventType,
            "event-1",
            {
              asParty: true,
            },
          ),
        ).toBeNull();
      });
    },
  );

  describe.each(["consultation", "subscription"] as const)(
    "the learner of an organisation's %s",
    (eventType) => {
      it("reads the booking with no membership read, and never hosts it", async () => {
        const [read, relation] = PLAN_READS[eventType];
        (read as jest.Mock).mockResolvedValue({
          requestedById: "ce-001",
          [relation]: ORG_PLAN,
        });

        expect(
          await authorizeEventAccess(
            consulteeSession(),
            eventType,
            "event-1",
            "GET",
          ),
        ).toBeNull();
        expect(activeExpertCount).not.toHaveBeenCalled();
        expect(membership).not.toHaveBeenCalled();
        expect(
          await resolveEventHostActor(consulteeSession(), eventType, "event-1"),
        ).toBeNull();
      });
    },
  );
});

// ═══════════════════════════════════════════════════════════════════════════════
// Unit Tests: isPrivileged helper
// ═══════════════════════════════════════════════════════════════════════════════

describe("isPrivileged", () => {
  it("should return true for ADMIN", () => {
    expect(isPrivileged("ADMIN")).toBe(true);
  });

  it("should return true for STAFF", () => {
    expect(isPrivileged("STAFF")).toBe(true);
  });

  it("should return false for CONSULTANT", () => {
    expect(isPrivileged("CONSULTANT")).toBe(false);
  });

  it("should return false for LEARNER", () => {
    expect(isPrivileged("LEARNER")).toBe(false);
  });

  it("should return false for null/undefined", () => {
    expect(isPrivileged(null)).toBe(false);
    expect(isPrivileged(undefined)).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Reschedule Route — Authorization
// ═══════════════════════════════════════════════════════════════════════════════

describe("Reschedule Route — Authorization", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("should return 401 when not authenticated", async () => {
    (getSession as jest.Mock).mockResolvedValue(null);

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(401);
  });

  it("should return 403 when stranger reschedules consultation", async () => {
    (getSession as jest.Mock).mockResolvedValue(strangerSession());
    const mockTx = makeMockTx(makeConsultationAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain("not authorized");
  });

  it("should return 403 when stranger reschedules subscription", async () => {
    (getSession as jest.Mock).mockResolvedValue(strangerSession());
    const mockTx = makeMockTx(makeSubscriptionAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "MENTORSHIP");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });

  it("should return 403 when stranger reschedules webinar", async () => {
    (getSession as jest.Mock).mockResolvedValue(strangerSession());
    const mockTx = makeMockTx(makeWebinarAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "WEBINAR");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });

  it("should return 403 when stranger reschedules class", async () => {
    (getSession as jest.Mock).mockResolvedValue(strangerSession());
    const mockTx = makeMockTx(makeClassAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "CLASS");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });

  it("should allow consultant to reschedule own consultation", async () => {
    (getSession as jest.Mock).mockResolvedValue(consultantSession());
    const mockTx = makeMockTx(makeConsultationAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  it("should allow consultee to reschedule own consultation", async () => {
    (getSession as jest.Mock).mockResolvedValue(consulteeSession());
    const mockTx = makeMockTx(makeConsultationAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  describe.each(ONE_TO_ONE_KINDS)(
    "the named expert of an organisation's %s",
    (kind) => {
      const rescheduleAs = async (activeExpertMemberships: number) => {
        (getSession as jest.Mock).mockResolvedValue(consultantSession());
        const activeExpertCount = jest
          .fn()
          .mockResolvedValue(activeExpertMemberships);
        const mockTx = {
          ...makeMockTx(organisationBooking(kind)),
          orgMembership: { count: activeExpertCount },
        };
        (prisma.$transaction as jest.Mock).mockImplementation(
          async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
        );
        const res = await rescheduleHandler(
          makeRescheduleRequest("apt-1", kind.toUpperCase()),
          makeParams("apt-1"),
        );
        return { res, activeExpertCount, mockTx };
      };

      it("should return 403 once they are no longer its active expert", async () => {
        const { res, activeExpertCount, mockTx } = await rescheduleAs(0);

        expect(res.status).toBe(403);
        expect((await res.json()).error).toContain("not authorized");
        expect(activeExpertCount).toHaveBeenCalledWith({
          where: ACTIVE_EXPERT_OF_ORG,
        });
        expect(mockTx.rescheduleRequest.create).not.toHaveBeenCalled();
      });

      it("should allow the move while they are its active expert", async () => {
        const { res, activeExpertCount } = await rescheduleAs(1);

        expect(res.status).toBe(200);
        expect(activeExpertCount).toHaveBeenCalledTimes(1);
      });
    },
  );

  it("should allow ADMIN to reschedule any appointment through the platform door's grant", async () => {
    (getSession as jest.Mock).mockResolvedValue(adminSession());
    const mockTx = makeMockTx(makeConsultationAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    grantPlatformReschedule(req, "ops-1");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  it("should allow STAFF to reschedule any appointment through the platform door's grant", async () => {
    (getSession as jest.Mock).mockResolvedValue(staffSession());
    const mockTx = makeMockTx(makeSubscriptionAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "MENTORSHIP");
    grantPlatformReschedule(req, "ops-1");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  it.each([
    ["ADMIN", adminSession, makeWebinarAppointment],
    ["STAFF", staffSession, makeConsultationAppointment],
  ])(
    "should refuse a %s non-party reschedule that skipped the audited platform door",
    async (_role, session, appointment) => {
      (getSession as jest.Mock).mockResolvedValue(session());
      const mockTx = makeMockTx(appointment());
      (prisma.$transaction as jest.Mock).mockImplementation(
        async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
      );

      const res = await rescheduleHandler(
        makeRescheduleRequest("apt-1", appointment().appointmentType),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("PLATFORM_RESCHEDULE_DOOR_REQUIRED");
      expect(
        mockTx.appointmentOccurrence.updateManyAndReturn,
      ).not.toHaveBeenCalled();
      expect(mockTx.bookingStatusHistory.create).not.toHaveBeenCalled();
    },
  );

  it("should not let a platform cancel grant stand in for a reschedule grant", async () => {
    (getSession as jest.Mock).mockResolvedValue(staffSession());
    const mockTx = makeMockTx(makeConsultationAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "CONSULTATION");
    grantPlatformCancel(req, "ops-1");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("PLATFORM_RESCHEDULE_DOOR_REQUIRED");
  });

  it("should let an ADMIN who is the booking's consultant reschedule without a grant", async () => {
    (getSession as jest.Mock).mockResolvedValue(
      makeSession({
        id: "consultant-user",
        role: "ADMIN",
        twoFactorEnabled: true,
        expertProfileId: "cp-001",
      }),
    );
    const mockTx = makeMockTx(makeConsultationAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const res = await rescheduleHandler(
      makeRescheduleRequest("apt-1", "CONSULTATION"),
      makeParams("apt-1"),
    );

    expect(res.status).toBe(200);
  });

  it("should reject consultee from rescheduling webinar (consultant-only)", async () => {
    (getSession as jest.Mock).mockResolvedValue(consulteeSession());
    const mockTx = makeMockTx(makeWebinarAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "WEBINAR");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });

  it("should reject consultee from rescheduling class (consultant-only)", async () => {
    (getSession as jest.Mock).mockResolvedValue(consulteeSession());
    const mockTx = makeMockTx(makeClassAppointment());
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeRescheduleRequest("apt-1", "CLASS");
    const res = await rescheduleHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Cancel Route — Authorization
// ═══════════════════════════════════════════════════════════════════════════════

describe("Cancel Route — Authorization", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("should return 401 when not authenticated", async () => {
    (getSession as jest.Mock).mockResolvedValue(null);

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(401);
  });

  it("should return 403 when stranger cancels consultation", async () => {
    (getSession as jest.Mock).mockResolvedValue(strangerSession());
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toContain("not authorized");
  });

  it("should return 403 when stranger cancels subscription", async () => {
    (getSession as jest.Mock).mockResolvedValue(strangerSession());
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
      makeSubscriptionAppointment(),
    );

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });

  it("should return 403 when stranger cancels webinar", async () => {
    (getSession as jest.Mock).mockResolvedValue(strangerSession());
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
      makeWebinarAppointment(),
    );

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });

  it("should return 403 when stranger cancels class", async () => {
    (getSession as jest.Mock).mockResolvedValue(strangerSession());
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
      makeClassAppointment(),
    );

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });

  it("should allow consultant to cancel own consultation", async () => {
    (getSession as jest.Mock).mockResolvedValue(consultantSession());
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );
    const mockTx = makeMockTx();
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  describe.each([...ONE_TO_ONE_KINDS, "webinar", "class"] as const)(
    "the named expert of an organisation's %s",
    (kind) => {
      const cancelAs = async (activeExpertMemberships: number) => {
        (getSession as jest.Mock).mockResolvedValue(consultantSession());
        (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
          organisationBooking(kind),
        );
        (prisma.orgMembership.findUnique as jest.Mock).mockResolvedValue(null);
        (prisma.orgMembership.count as jest.Mock).mockResolvedValue(
          activeExpertMemberships,
        );
        return cancelHandler(makeCancelRequest("apt-1"), makeParams("apt-1"));
      };

      it("should return 403 once they are no longer its active expert", async () => {
        const res = await cancelAs(0);

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.code).toBe("FORBIDDEN");
        expect(body.error).toContain("not authorized");
        expect(prisma.orgMembership.count).toHaveBeenCalledWith({
          where: ACTIVE_EXPERT_OF_ORG,
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it("should allow the cancel while they are its active expert", async () => {
        const mockTx = makeMockTx();
        (prisma.$transaction as jest.Mock).mockImplementation(
          async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
        );

        expect((await cancelAs(1)).status).toBe(200);
      });
    },
  );

  it("should allow consultee to cancel own consultation", async () => {
    (getSession as jest.Mock).mockResolvedValue(consulteeSession());
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
      makeConsultationAppointment(),
    );
    const mockTx = makeMockTx();
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  it("should allow ADMIN to cancel any appointment through the platform door's grant", async () => {
    (getSession as jest.Mock).mockResolvedValue(adminSession());
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
      makeWebinarAppointment(),
    );
    const mockTx = makeMockTx();
    (prisma.$transaction as jest.Mock).mockImplementation(
      async (callback: (tx: typeof mockTx) => unknown) => callback(mockTx),
    );

    const req = makeCancelRequest("apt-1");
    grantPlatformCancel(req, "ops-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(200);
  });

  it.each([
    ["ADMIN", adminSession],
    ["STAFF", staffSession],
  ])(
    "should refuse a %s non-party cancel that skipped the audited platform door",
    async (_role, session) => {
      (getSession as jest.Mock).mockResolvedValue(session());
      (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
        makeWebinarAppointment(),
      );

      const res = await cancelHandler(
        makeCancelRequest("apt-1"),
        makeParams("apt-1"),
      );

      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe("PLATFORM_CANCEL_DOOR_REQUIRED");
      expect(prisma.$transaction).not.toHaveBeenCalled();
    },
  );

  it("should reject consultee from cancelling webinar (consultant-only)", async () => {
    (getSession as jest.Mock).mockResolvedValue(consulteeSession());
    (prisma.appointment.findUnique as jest.Mock).mockResolvedValue(
      makeWebinarAppointment(),
    );

    const req = makeCancelRequest("apt-1");
    const res = await cancelHandler(req, makeParams("apt-1"));

    expect(res.status).toBe(403);
  });
});
