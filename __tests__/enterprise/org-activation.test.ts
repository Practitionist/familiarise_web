/**
 * @vitest-environment node
 */

/**
 * #777 §A + #779 §F — the pure activation checklist + action-center derivation.
 * Pins the capability-aware step list and the condition banners so the home
 * surface stays driven by real state, not hardcoded copy.
 */

import { describe, expect, it } from "vitest";
import {
  deriveActivationChecklist,
  deriveActionCenter,
  isOrgActivated,
  isNewOrg,
  type OrgActivationSnapshot,
  type OrgViewer,
} from "@/lib/enterprise/org-activation";

const ORG = "org_1";

const viewer = (
  role: OrgViewer["role"],
  persona: OrgViewer["persona"] = null,
): OrgViewer => ({
  role,
  persona,
  canSponsor: true,
  canHost: true,
  expertProfileId: null,
});
const OWNER = viewer("OWNER");
const NOW = new Date("2027-01-12T06:00:00Z");

const fresh: OrgActivationSnapshot = {
  status: "PENDING_VERIFICATION",
  canSponsor: true,
  canHost: false,
  memberCount: 1,
  activeProgramCount: 0,
  activeAssignmentCount: 0,
  hasContract: false,
  buyerAddressComplete: false,
  pastDueInvoiceCount: 0,
  contractExpiringSoonCount: 0,
  pendingOverageCount: 0,
  pendingOveragePaise: 0,
  stuckPayoutCount: 0,
  walletBalancePaise: null,
  walletMinBalancePaise: null,
};

const programAt = (percent: number) => ({
  name: "Mentorship for new managers",
  unit: "SESSIONS" as const,
  used: percent,
  total: 100,
  percent,
  periodEnd: "2027-01-31T18:29:59Z",
});

describe("deriveActivationChecklist", () => {
  it("a sponsor gets about→verify→address→contract→program→invite→assign", () => {
    const steps = deriveActivationChecklist(fresh, ORG);
    expect(steps.map((s) => s.key)).toEqual([
      "about",
      "verify",
      "address",
      "contract",
      "program",
      "invite",
      "assign",
    ]);
    // Only the form that created the organisation is behind them.
    expect(steps.filter((s) => s.done).map((s) => s.key)).toEqual(["about"]);
  });

  it("a host-only org collapses to about→verify→invite", () => {
    const host: OrgActivationSnapshot = {
      ...fresh,
      canSponsor: false,
      canHost: true,
    };
    expect(deriveActivationChecklist(host, ORG).map((s) => s.key)).toEqual([
      "about",
      "verify",
      "invite",
    ]);
  });

  it("the address step is done when an invoice's address is complete", () => {
    const step = (buyerAddressComplete: boolean) =>
      deriveActivationChecklist({ ...fresh, buyerAddressComplete }, ORG).find(
        (s) => s.key === "address",
      );
    expect(step(false)).toMatchObject({
      label: "Add your registered address and GST state",
      done: false,
    });
    expect(step(true)?.done).toBe(true);
  });

  it("says who does a step the viewer can't, instead of linking it", () => {
    const who = (v: OrgViewer) =>
      Object.fromEntries(
        deriveActivationChecklist(fresh, ORG, v).flatMap((s) =>
          s.who ? [[s.key, s.who]] : [],
        ),
      );
    expect(who(OWNER)).toEqual({});
    expect(who(viewer("MAINTAINER"))).toEqual({
      address: "An owner does this",
      contract: "An owner does this",
    });
  });

  it("isOrgActivated true only when every applicable step is done", () => {
    const done: OrgActivationSnapshot = {
      ...fresh,
      status: "ACTIVE",
      buyerAddressComplete: true,
      hasContract: true,
      activeProgramCount: 1,
      memberCount: 5,
      activeAssignmentCount: 3,
    };
    expect(isOrgActivated(done, ORG)).toBe(true);
    expect(isOrgActivated(fresh, ORG)).toBe(false);
  });

  it("an organisation is new while it has nothing and nobody", () => {
    expect(isNewOrg(fresh)).toBe(true);
    expect(isNewOrg({ ...fresh, memberCount: 2 })).toBe(false);
    expect(isNewOrg({ ...fresh, hasContract: true })).toBe(false);
  });
});

describe("deriveActionCenter", () => {
  it("a healthy active org has no action items", () => {
    const healthy: OrgActivationSnapshot = { ...fresh, status: "ACTIVE" };
    expect(deriveActionCenter(healthy, ORG, OWNER)).toHaveLength(0);
  });

  it("surfaces only banners whose data exists; org status is the shell banner's job", () => {
    const keys = deriveActionCenter(
      {
        ...fresh,
        status: "PENDING_VERIFICATION",
        pastDueInvoiceCount: 2,
        cappedProgram: programAt(91),
        contractExpiringSoonCount: 1,
        pendingOverageCount: 3,
        stuckPayoutCount: 4,
        walletBalancePaise: 50_00,
        walletMinBalancePaise: 100_00,
      },
      ORG,
      OWNER,
    ).map((a) => a.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "past-due-invoices",
        "credit-pool-near-cap",
        "contract-expiring",
        "pending-overages",
        "stuck-payouts",
        "wallet-low",
      ]),
    );
    expect(keys).not.toContain("pending-verification");
  });

  it("credit-pool banner only fires at ≥80%", () => {
    const under = deriveActionCenter(
      { ...fresh, status: "ACTIVE", cappedProgram: programAt(79) },
      ORG,
      OWNER,
    );
    expect(under.find((a) => a.key === "credit-pool-near-cap")).toBeUndefined();
  });

  it("past-due invoices is critical severity", () => {
    const item = deriveActionCenter(
      { ...fresh, status: "ACTIVE", pastDueInvoiceCount: 1 },
      ORG,
      OWNER,
    ).find((a) => a.key === "past-due-invoices");
    expect(item?.severity).toBe("critical");
  });

  describe("wallet-low banner", () => {
    const keysFor = (walletBalancePaise: number | null, min: number | null) =>
      deriveActionCenter(
        {
          ...fresh,
          status: "ACTIVE",
          walletBalancePaise,
          walletMinBalancePaise: min,
        },
        ORG,
        OWNER,
      ).map((a) => a.key);

    it("fires only when strictly below the configured floor, like the bell cron", () => {
      expect(keysFor(99_99, 100_00)).toContain("wallet-low");
      expect(keysFor(100_00, 100_00)).not.toContain("wallet-low");
      expect(keysFor(500_00, 100_00)).not.toContain("wallet-low");
    });

    it("stays quiet with no floor configured or for a non-wallet org", () => {
      expect(keysFor(0, null)).not.toContain("wallet-low");
      expect(keysFor(null, null)).not.toContain("wallet-low");
    });
  });
});

describe("needs per role", () => {
  const busy: OrgActivationSnapshot = {
    ...fresh,
    status: "ACTIVE",
    pastDueInvoiceCount: 1,
    overdueInvoice: {
      id: "inv_1",
      number: "NA/26-27/014",
      duePaise: 18_460_000,
      dueDate: "2027-01-06T06:00:00Z",
    },
    walletBalancePaise: 1,
    walletMinBalancePaise: 2,
    contractExpiringSoonCount: 1,
    expiringContract: { endsAt: "2027-01-28T06:00:00Z", programCount: 3 },
    cappedProgram: programAt(86),
    unscheduledPaidCount: 3,
    unscheduledOldestAt: "2027-01-08T06:00:00Z",
    unsentInvitationCount: 2,
    suspendedMemberUpcomingCount: 1,
    pendingOverageCount: 3,
    pendingOveragePaise: 945_000,
    stuckPayoutCount: 1,
    payoutsAwaitingApproval: {
      count: 1,
      amountPaise: 9_684_000,
      periodStart: "2026-12-01T06:00:00Z",
      periodEnd: "2026-12-31T06:00:00Z",
      payoutId: "op_1",
    },
  };
  const needs = (v: OrgViewer, s: OrgActivationSnapshot = busy) =>
    deriveActionCenter(s, ORG, v, { now: NOW });
  const actions = (v: OrgViewer, s?: OrgActivationSnapshot) =>
    Object.fromEntries(needs(v, s).map((a) => [a.key, a.ctaLabel]));

  it("an owner is offered every action", () => {
    expect(actions(OWNER)).toEqual({
      "past-due-invoices": "Pay it",
      "wallet-low": "Add money",
      "contract-expiring": "Renew",
      "credit-pool-near-cap": "Open",
      "unscheduled-bookings": "Set times",
      "unsent-invitations": "Send",
      "suspended-member-sessions": "Look",
      "payout-approval": "Review",
      "pending-overages": "Review allocation",
      "stuck-payouts": "See payouts",
    });
    expect(needs(OWNER)[0]).toMatchObject({
      title: "Invoice NA/26-27/014 is 6 days late",
      body: "₹1,84,600, due 6 January.",
    });
  });

  it("opens the one payout that waits, or the list of them", () => {
    const href = (payoutId: string | null) =>
      needs(OWNER, {
        ...busy,
        payoutsAwaitingApproval: {
          count: payoutId ? 1 : 2,
          amountPaise: 1,
          periodStart: "2026-12-01T06:00:00Z",
          periodEnd: "2026-12-31T06:00:00Z",
          payoutId,
        },
      }).find((a) => a.key === "payout-approval")?.ctaHref;
    expect(href("op_1")).toMatch(/\/payouts\/op_1$/);
    expect(href(null)).toMatch(/\/payouts\?state=waiting$/);
  });

  it("a maintainer sees who pays and who renews", () => {
    expect(actions(viewer("MAINTAINER"))).toMatchObject({
      "past-due-invoices": "See it",
      "wallet-low": "See it",
      "contract-expiring": "See it",
      "unscheduled-bookings": "Set times",
    });
    expect(actions(viewer("MAINTAINER"))).not.toHaveProperty("payout-approval");
    const bodies = needs(viewer("MAINTAINER")).map((a) => a.body);
    expect(bodies).toContain(
      "₹1,84,600, due 6 January. An owner or finance can pay it.",
    );
    expect(bodies).toContain("3 programs are on it. An owner can renew it.");
  });

  it("a manager is offered nothing their role can't do", () => {
    expect(actions(viewer("MANAGER"))).toEqual({
      "past-due-invoices": "See it",
      "wallet-low": "See it",
      "credit-pool-near-cap": "Open",
      "unscheduled-bookings": "See them",
      "suspended-member-sessions": "Look",
      "pending-overages": "See programs",
    });
  });

  it("finance pays and approves, and is offered no operations", () => {
    expect(actions(viewer("BILLING_ADMIN"))).toEqual({
      "past-due-invoices": "Pay it",
      "wallet-low": "Add money",
      "contract-expiring": "See it",
      "credit-pool-near-cap": "Open",
      "payout-approval": "Review",
      "pending-overages": "See programs",
      "stuck-payouts": "See payouts",
    });
  });

  it("support sees only the sessions it can open", () => {
    expect(actions(viewer("SUPPORT"))).toEqual({
      "suspended-member-sessions": "Look",
    });
  });

  it.each(["PENDING_VERIFICATION", "SUSPENDED"] as const)(
    "a %s organisation is not offered a payment",
    (status) => {
      expect(actions(OWNER, { ...busy, status })).toMatchObject({
        "past-due-invoices": "See it",
        "wallet-low": "See it",
      });
    },
  );

  it("a program that bills members for extra sessions is not a fault", () => {
    const snapshot = {
      ...fresh,
      status: "ACTIVE" as const,
      memberBilledOverageProgramNames: ["Summer interns 2026"],
    };
    expect(needs(OWNER, snapshot)).toEqual([]);
  });

  it("adding money opens the wallet tab", () => {
    expect(needs(OWNER).find((a) => a.key === "wallet-low")?.ctaHref).toBe(
      "/dashboard/organization/org_1/billing?tab=wallet",
    );
  });

  it("no item puts a stored code on screen", () => {
    for (const role of ["OWNER", "MANAGER", "BILLING_ADMIN"] as const) {
      for (const item of needs(viewer(role))) {
        expect(`${item.title} ${item.body} ${item.ctaLabel}`).not.toMatch(
          /[A-Z]+_[A-Z]+|\bBLOCK\b/,
        );
      }
    }
  });
});
