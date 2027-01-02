/**
 * @vitest-environment node
 */

/**
 * #support-hub — the ONE appointment authz gate (lib/api/appointment-access).
 *
 * Pinned behaviors:
 * - coded failures (UNAUTHORIZED / NOT_FOUND / FORBIDDEN) before any grant;
 * - the org-party grant is OPT-IN: with `orgParty` unset, an org operator who
 *   is neither participant nor staff gets FORBIDDEN — the grant must never
 *   silently widen read access (ADR 20);
 * - with `orgParty: true`, only an ACTIVE membership holding `operations.read`
 *   earns the operator their own conversation, and success carries the org id
 *   + the already-loaded detail.
 */

import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
// Who is tied to the booking is proven on Postgres (`stranger-answers.db.test.ts`); here everyone is but the stranger.
vi.mock("../../lib/booking/knows-booking", () => ({
  knowsBooking: vi.fn(
    async (_db: unknown, userId: string) => userId !== "u-stranger",
  ),
}));
vi.mock("@sentry/nextjs", () => ({
  __esModule: true,
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));

vi.mock("../../lib/auth-server", () => ({
  __esModule: true,
  getSession: vi.fn(),
}));

vi.mock("../../lib/auth-helpers", () => ({
  __esModule: true,
  isPrivileged: vi.fn(),
}));

vi.mock("../../lib/auth/org-permissions", () => ({
  __esModule: true,
  hasOrgPermission: vi.fn(),
}));

vi.mock("../../lib/prisma", () => ({
  __esModule: true,
  default: {
    orgMembership: { findFirst: vi.fn() },
    appointment: { count: vi.fn() },
    appointmentParticipant: { findUnique: vi.fn() },
  },
}));

vi.mock("../../lib/data/appointment-detail", () => ({
  __esModule: true,
  readAppointmentDetail: vi.fn(),
  canAccessAppointment: vi.fn(),
  // The participant branch scopes the payment rows; identity here, since
  // this suite is about who gets in, not what they see of the money.
  scopeAppointmentDetail: vi.fn((detail: unknown) => detail),
  // No open reschedule in this suite, so nobody has one to withdraw.
  viewerMayWithdrawReschedule: vi.fn(async () => false),
}));

import { scopeAppointmentDetail as mockedScopeFn } from "../../lib/data/appointment-detail";
const mockedScope = mockedScopeFn as Mock;

import { getSession } from "../../lib/auth-server";
import { isPrivileged } from "../../lib/auth-helpers";
import { hasOrgPermission } from "../../lib/auth/org-permissions";
import prisma from "../../lib/prisma";
import {
  readAppointmentDetail,
  canAccessAppointment,
} from "../../lib/data/appointment-detail";
import { authorizeAppointment } from "../../lib/api/appointment-access";
import { orgOwnedAppointmentWhere } from "../../lib/api/scope/list-appointments";
import type { TAppointmentDetail } from "../../lib/data/appointment-detail";

const mockedGetSession = getSession as Mock;
const mockedIsPrivileged = isPrivileged as Mock;
const mockedHasOrgPermission = hasOrgPermission as Mock;
const mockedMembershipFind = prisma.orgMembership.findFirst as Mock;
const mockedOwnedCount = prisma.appointment.count as Mock;
const mockedReadDetail = readAppointmentDetail as Mock;
const mockedCanAccess = canAccessAppointment as Mock;

const DETAIL = {
  appointment: {
    id: "demo0813-appt-ba",
    organizationId: "org-1",
    payments: [{ userId: "payer-1" }],
  },
} as unknown as TAppointmentDetail;

beforeEach(() => {
  mockedReadDetail.mockResolvedValue(DETAIL);
  mockedCanAccess.mockReturnValue(false);
  mockedIsPrivileged.mockReturnValue(false);
  mockedHasOrgPermission.mockReturnValue(false);
  mockedMembershipFind.mockResolvedValue(null);
  mockedOwnedCount.mockResolvedValue(1);
});

describe("authorizeAppointment — coded failures", () => {
  it("401 without a session", async () => {
    mockedGetSession.mockResolvedValue(null);
    expect(await authorizeAppointment("a1")).toEqual({
      code: "UNAUTHORIZED",
      status: 401,
    });
  });

  it("404 when the appointment does not exist", async () => {
    mockedGetSession.mockResolvedValue({ user: { id: "u1" } });
    mockedReadDetail.mockResolvedValue(null);
    expect(await authorizeAppointment("gone")).toEqual({
      code: "NOT_FOUND",
      status: 404,
    });
  });

  it("403 for someone tied to the booking with no privilege and no org grant, an unknown id's 404 for a stranger", async () => {
    mockedGetSession.mockResolvedValue({ user: { id: "u1" } });
    expect(await authorizeAppointment("a1")).toEqual({
      code: "FORBIDDEN",
      status: 403,
    });
    mockedGetSession.mockResolvedValue({ user: { id: "u-stranger" } });
    expect(await authorizeAppointment("a1")).toEqual({
      code: "NOT_FOUND",
      status: 404,
    });
  });
});

describe("authorizeAppointment — legitimate access", () => {
  it("a participant passes without consulting memberships", async () => {
    mockedGetSession.mockResolvedValue({ user: { id: "u1" } });
    mockedCanAccess.mockReturnValue(true);
    const auth = await authorizeAppointment("a1");
    expect(auth).toMatchObject({ userId: "u1", isOrgParty: false });
    expect(mockedMembershipFind).not.toHaveBeenCalled();
  });

  it("staff who are also on the roster keep the unscoped detail", async () => {
    mockedGetSession.mockResolvedValue({
      user: { id: "staff-attendee", role: "STAFF" },
    });
    mockedCanAccess.mockReturnValue(true);
    mockedIsPrivileged.mockReturnValue(true);
    await authorizeAppointment("a1");
    expect(mockedScope).toHaveBeenCalledWith(expect.anything(), {
      userId: "staff-attendee",
      privileged: true,
      managesGroupPlan: false,
      mayWithdrawReschedule: false,
    });
  });

  it("platform staff passes without consulting memberships", async () => {
    mockedGetSession.mockResolvedValue({
      user: { id: "staff1", role: "ADMIN" },
    });
    mockedIsPrivileged.mockReturnValue(true);
    const auth = await authorizeAppointment("a1");
    expect(auth).toMatchObject({ userId: "staff1", isOrgParty: false });
    expect(mockedMembershipFind).not.toHaveBeenCalled();
  });
});

describe("authorizeAppointment — the payer's own support thread (#1527 QA)", () => {
  it("support routes admit the payer off the roster; detail/feedback do not", async () => {
    mockedGetSession.mockResolvedValue({ user: { id: "payer-1" } });
    expect(await authorizeAppointment("a1", true)).toMatchObject({
      userId: "payer-1",
      isOrgParty: false,
    });
    expect(await authorizeAppointment("a1")).toEqual({
      code: "FORBIDDEN",
      status: 403,
    });
  });
});

describe("authorizeAppointment — the org-party grant is opt-in", () => {
  const operatorSession = { user: { id: "op1" } };
  const activeMembership = { role: "MANAGER" };

  it("without the flag, an org operator is still FORBIDDEN (detail/feedback surfaces)", async () => {
    mockedGetSession.mockResolvedValue(operatorSession);
    mockedMembershipFind.mockResolvedValue(activeMembership);
    mockedHasOrgPermission.mockReturnValue(true);
    const auth = await authorizeAppointment("a1");
    expect(auth).toEqual({ code: "FORBIDDEN", status: 403 });
    // The membership was never even consulted.
    expect(mockedMembershipFind).not.toHaveBeenCalled();
  });

  it("with orgParty, an ACTIVE member holding operations.read earns their own thread — metadata only, NO detail", async () => {
    mockedGetSession.mockResolvedValue(operatorSession);
    mockedMembershipFind.mockResolvedValue(activeMembership);
    mockedHasOrgPermission.mockReturnValue(true);
    const auth = await authorizeAppointment("a1", true);
    expect(auth).toMatchObject({
      userId: "op1",
      isOrgParty: true,
      organizationId: "org-1",
    });
    // ADR 20 hardening: the org operator's grant must not carry the session
    // content graph (recordings, payment, participants).
    expect(auth as { detail?: unknown }).not.toHaveProperty("detail");
    expect(mockedMembershipFind).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: "op1",
          organizationId: "org-1",
          status: "ACTIVE",
        }),
      }),
    );
  });

  it("with orgParty, an operator of an org that does not own the booking stays FORBIDDEN", async () => {
    // The tag alone (a card-paid booking on another org's plan, or a
    // DEACTIVATED org) earns nothing: the owned-booking count is the gate.
    mockedGetSession.mockResolvedValue(operatorSession);
    mockedMembershipFind.mockResolvedValue(activeMembership);
    mockedHasOrgPermission.mockReturnValue(true);
    mockedOwnedCount.mockResolvedValue(0);
    expect(await authorizeAppointment("a1", true)).toEqual({
      code: "FORBIDDEN",
      status: 403,
    });
    expect(mockedOwnedCount).toHaveBeenCalledWith({
      where: { id: "a1", ...orgOwnedAppointmentWhere("org-1") },
    });
  });

  it("with orgParty, a member WITHOUT operations.read stays FORBIDDEN", async () => {
    mockedGetSession.mockResolvedValue(operatorSession);
    mockedMembershipFind.mockResolvedValue({ role: "LEARNER" });
    mockedHasOrgPermission.mockReturnValue(false);
    expect(await authorizeAppointment("a1", true)).toEqual({
      code: "FORBIDDEN",
      status: 403,
    });
  });

  it("with orgParty, no ACTIVE membership stays FORBIDDEN", async () => {
    mockedGetSession.mockResolvedValue(operatorSession);
    mockedMembershipFind.mockResolvedValue(null);
    expect(await authorizeAppointment("a1", true)).toEqual({
      code: "FORBIDDEN",
      status: 403,
    });
  });
});

// #1852 — feedback and support take the SEAT's org on a group session. The
// feedback POST stamps `auth.organizationId` on the rating, and the org
// quality aggregate keys on that column, so a null here is what keeps a
// public attendee's rating out of the host org's score.
describe("authorizeAppointment — seat-org attribution (#1852)", () => {
  const webinar = {
    appointment: {
      ...DETAIL.appointment,
      appointmentType: "WEBINAR",
      organizationId: "host-org",
    },
  } as unknown as TAppointmentDetail;
  const seatFind = prisma.appointmentParticipant.findUnique as Mock;

  it("a B2C rating of an org-hosted public webinar leaves the host org's aggregate unchanged", async () => {
    mockedGetSession.mockResolvedValue({ user: { id: "b2c-1" } });
    mockedReadDetail.mockResolvedValue(webinar);
    mockedCanAccess.mockReturnValue(true);
    seatFind.mockResolvedValue({ role: "LEARNER", organizationId: null });
    expect(await authorizeAppointment("a1")).toMatchObject({
      organizationId: null,
    });

    // A sponsor's seat on the same session is attributed to the sponsor.
    seatFind.mockResolvedValue({
      role: "LEARNER",
      organizationId: "sponsor-org",
    });
    expect(await authorizeAppointment("a1")).toMatchObject({
      organizationId: "sponsor-org",
    });
  });
});
