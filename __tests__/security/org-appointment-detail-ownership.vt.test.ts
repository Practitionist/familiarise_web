/**
 * The org appointment detail page takes BOTH ids from the URL, and neither
 * constrains the other: `/dashboard/organization/<orgId>/appointments/<apptId>`
 * would happily pair a member's own org with somebody else's appointment.
 *
 * OrgMembership alone is not enough to close that. `requireOrgAccess` answers "is
 * the caller in this org", which says nothing about whether the appointment
 * belongs to the org or whether the caller is on it. Both have to be asked
 * separately, and this file pins that they are — it is the same shape as the
 * SSR ownership hole closed in #1029, where a server page trusted a route param
 * because a client layout appeared to have checked it.
 *
 * #1527 widened WHO gets a view, never what a non-participant sees: the
 * attendee gets the full detail, the delivering expert the consultant detail,
 * and operators only ADR 20 metadata. Payer admins may also cancel or ask to
 * reschedule a 1:1, and the plan's own organisation may cancel. Anyone else
 * still gets a 404.
 */

import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import type { OrgRole } from "@prisma/client";

vi.mock("../../lib/prisma", () => ({ __esModule: true, default: {} }));

import { mayCancelForOrg } from "../../lib/booking/org-actor";

const PAGE =
  "app/dashboard/organization/[orgId]/appointments/[appointmentId]/page.tsx";

const src = readFileSync(join(process.cwd(), PAGE), "utf8");

describe("org appointment detail binds both ids", () => {
  it("requires org membership first", () => {
    // #1527 decision 6 — SUSPENDED is admitted for the member's own session
    // only; the operator branch 404s it.
    expect(src).toMatch(
      /await requireOrgAccess\(orgId, \{[^}]*\ballowSuspended: true\b[^}]*\}\)/,
    );
  });

  it("checks the appointment belongs to THIS org, not merely to some org", () => {
    // Without this, any member of any org could read any org-funded
    // appointment by pairing their own orgId with a foreign appointmentId.
    expect(src).toContain("appointment.organizationId !== orgId");
  });

  it("checks the caller is a party to the appointment", () => {
    // Requester, trial consultee, or a live seat holder (#1554) — the same
    // test the consultee detail page applies.
    expect(src).toContain("requestedBy?.id === profile.id");
    expect(src).toContain("trial?.learnerProfile?.id === profile.id");
    expect(src).toContain("participants.some");
  });

  it("fails closed on every branch", () => {
    // notFound() rather than a redirect: a redirect would confirm the
    // appointment exists to someone who should not know that.
    const checks = [
      "if (access.error)",
      "if (!detail) notFound()",
      "if (appointment.organizationId !== orgId && !ownedByOrg && !onOrgTrial) {",
      "if (suspended || !(ownedByOrg || managesTrial)) notFound()",
    ];
    for (const c of checks) expect(src).toContain(c);
    // #1527 — no act-for-org grant and no operations.read → 404.
    expect(src).toMatch(
      /!mayCancel &&\s*!mayReschedule &&\s*!hasOrgPermission\(\{ role \}, "operations\.read"\)\s*\)\s*\{\s*notFound\(\);/,
    );
  });

  it("gives the delivering expert the consultant detail, not a 404", () => {
    expect(src).toContain(
      "appointmentViewerSides(userId, detail).asConsultant",
    );
    expect(src).toContain("<DelivererDetailClient");
  });

  describe("offers Cancel to the organisation that paid for a 1:1, or to the one that owns the plan, and to nobody else", () => {
    const oneToOne = {
      status: "APPROVED",
      eventStatus: null,
      trialStatus: null,
      fundedByOrg: false,
      onOrgPlan: false,
    } as const;
    const event = {
      ...oneToOne,
      status: null,
      eventStatus: "SCHEDULED",
    } as const;
    const trial = {
      ...oneToOne,
      status: null,
      trialStatus: "SCHEDULED",
    } as const;
    const ROLES: OrgRole[] = [
      "OWNER",
      "MAINTAINER",
      "MANAGER",
      "BILLING_ADMIN",
      "SUPPORT",
      "MEMBER",
    ];
    type Booking = Parameters<typeof mayCancelForOrg>[1];
    const rolesThatCancel = (booking: Booking) =>
      ROLES.filter((role) => mayCancelForOrg({ role, persona: null }, booking));
    const PAYER_SIDE = ["OWNER", "MAINTAINER"];
    const CATALOG_MANAGERS = ["OWNER", "MAINTAINER", "MANAGER"];

    it.each<[string, Booking, string[]]>([
      [
        "a 1:1 it paid for, on somebody else's plan",
        { ...oneToOne, fundedByOrg: true },
        PAYER_SIDE,
      ],
      [
        "a 1:1 on its plan, paid by the learner",
        { ...oneToOne, onOrgPlan: true },
        CATALOG_MANAGERS,
      ],
      [
        "a webinar or class on its plan",
        { ...event, onOrgPlan: true },
        CATALOG_MANAGERS,
      ],
      ["a trial on its plan", { ...trial, onOrgPlan: true }, CATALOG_MANAGERS],
      [
        "a trial on its plan awaiting payment",
        { ...trial, trialStatus: "AWAITING_PAYMENT", onOrgPlan: true },
        CATALOG_MANAGERS,
      ],
      [
        "a trial it only paid for",
        { ...trial, fundedByOrg: true, onOrgPlan: false },
        [],
      ],
      [
        "a finished trial",
        { ...trial, trialStatus: "COMPLETED", onOrgPlan: true },
        [],
      ],
      ["a 1:1 that is only tagged to it", oneToOne, []],
      [
        "a seat it paid for in somebody else's event",
        { ...event, fundedByOrg: true },
        [],
      ],
      [
        "a finished 1:1",
        {
          ...oneToOne,
          status: "COMPLETED",
          fundedByOrg: true,
          onOrgPlan: true,
        },
        [],
      ],
      [
        "a finished event",
        { ...event, eventStatus: "COMPLETED", onOrgPlan: true },
        [],
      ],
      [
        "a trial on its plan",
        { ...oneToOne, status: null, onOrgPlan: true },
        [],
      ],
    ])("%s", (_case, booking, roles) => {
      expect(rolesThatCancel(booking)).toEqual(roles);
    });

    it("is what the page asks, with ownership read for this organisation", () => {
      expect(src).toMatch(/canCancel=\{mayCancelForOrg\(access\.member, \{/);
      expect(src).toContain("...onOrgPlanWhere(orgId)");
    });
  });

  it("offers Reschedule only to payer-side actors, only on 1:1 bookings", () => {
    // Reschedule and cancel are separate grants.
    expect(src).toContain('const mayCancel = canActForOrg(role, "cancel")');
    expect(src).toContain(
      'const mayReschedule = canActForOrg(role, "reschedule")',
    );
    expect(src).toContain("appointment.consultation ?? appointment.mentorship");
    expect(src).toMatch(
      /canReschedule=\{\s*mayReschedule &&\s*status !== null &&\s*fundedByOrg &&/,
    );
  });

  it("orders the org check before the participation check", () => {
    // Cheap scalar comparison before the ownership walk; also means a
    // cross-org id never reaches the participation logic at all.
    const orgCheck = src.indexOf("appointment.organizationId !== orgId");
    const ownsCheck = src.indexOf("const owns =");
    expect(orgCheck).toBeGreaterThan(-1);
    expect(ownsCheck).toBeGreaterThan(orgCheck);
  });

  it("is a server component, so the checks run before anything streams", () => {
    expect(src.slice(0, 200)).not.toContain('"use client"');
  });
});
