/**
 * The single model of what an organisation still has to do: the "Get started"
 * checklist of a new organisation and the "Needs you" list of a running one.
 *
 * Every derivation is PURE over an `OrgActivationSnapshot` and the viewer, so it
 * unit-tests without a DB and client components can import it (keep this module
 * free of server-only imports). `resolveActivationSignals` reads the signals the
 * analytics payload doesn't already carry. An item offers only what the viewer's
 * role can do, and otherwise says who can.
 */
import type { OrgStatus } from "@prisma/client";

import { hasOrgPermission, type OrgSurface } from "@/lib/auth/org-permissions";
import {
  canOpenOrgPage,
  type OrganizationNavInput,
} from "@/lib/dashboard/nav/organization";
import { OPERATOR_ZONE } from "@/lib/time/operator-zone";
import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { formatCurrencyAmountDroppingZeroFraction } from "@/utils/formatting";

export interface CappedProgram {
  programId?: string;
  name: string;
  /** Sessions, or paise for a program that gives money. */
  unit: "SESSIONS" | "RUPEES";
  used: number;
  total: number;
  percent: number;
  /** ISO end of the running cycle. */
  periodEnd: string;
}

export interface ExpiringContract {
  id?: string;
  endsAt: string;
  programCount: number;
}

export interface OrgActivationSnapshot {
  status: OrgStatus;
  canSponsor: boolean;
  canHost: boolean;
  memberCount: number;
  activeProgramCount: number;
  activeAssignmentCount: number;
  hasContract: boolean;
  /** The address an invoice must print is complete; null when not readable. */
  buyerAddressComplete: boolean | null;
  // Signals: an item only renders when its datum is present.
  pastDueInvoiceCount: number;
  /** The oldest late invoice, for a viewer who reads Billing. */
  overdueInvoice?: {
    id: string;
    number: string;
    duePaise: number;
    dueDate: string;
  } | null;
  contractExpiringSoonCount: number | null;
  expiringContract?: ExpiringContract | null;
  pendingOverageCount: number | null;
  pendingOveragePaise: number | null;
  /** The program the pending extra sessions are on, when they are on one. */
  overageProgramId?: string | null;
  stuckPayoutCount: number | null;
  walletBalancePaise: number | null; // null = not a wallet org
  /** BillingAccount.minBalancePaise; null = no floor configured, so no alert. */
  walletMinBalancePaise: number | null;
  cappedProgram?: CappedProgram | null;
  suspendedMemberUpcomingCount?: number;
  unsentInvitationCount?: number | null;
  unscheduledPaidCount?: number | null;
  unscheduledOldestAt?: string | null;
  /** Payouts waiting for this organisation's own approval. */
  payoutsAwaitingApproval?: {
    count: number;
    amountPaise: number;
    periodStart: string;
    periodEnd: string;
    /** The payout itself, when only one waits. */
    payoutId: string | null;
  } | null;
}

export interface ActivationStep {
  key: string;
  label: string;
  done: boolean;
  href: string;
  /** Said instead of linking, when the viewer's role can't do the step. */
  who?: string;
}

type ActionSeverity = "critical" | "warning" | "info";

export interface ActionItem {
  key: string;
  severity: ActionSeverity;
  title: string;
  body: string;
  ctaLabel: string;
  ctaHref: string;
}

export type OrgViewer = Omit<OrganizationNavInput, "orgId">;

const CAP_NEAR_PERCENT = 80;
const DAY_MS = 24 * 60 * 60 * 1000;

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;
const money = (paise: number) =>
  formatCurrencyAmountDroppingZeroFraction(paise, "INR");

/** A new organisation has nothing to report yet, only setting up to do. */
export function isNewOrg(s: OrgActivationSnapshot): boolean {
  if (s.memberCount > 1) return false;
  return !s.canSponsor || (!s.hasContract && s.activeProgramCount === 0);
}

/**
 * The activation checklist, by what the organisation does. A sponsor runs
 * about → verify → address → contract → program → invite → assign; a host-only
 * organisation about → verify → invite.
 */
export function deriveActivationChecklist(
  s: OrgActivationSnapshot,
  orgId: string,
  viewer?: OrgViewer,
): ActivationStep[] {
  const base = `/dashboard/organization/${orgId}`;
  const step = (
    key: string,
    label: string,
    done: boolean,
    path: string,
    needs: OrgSurface,
    who: string,
  ): ActivationStep => ({
    key,
    label,
    done,
    href: `${base}/${path}`,
    ...(viewer && !done && !hasOrgPermission(viewer, needs) ? { who } : {}),
  });
  const owner = "An owner does this";
  const governance = "An owner or maintainer does this";

  const steps: ActivationStep[] = [
    step(
      "about",
      "Tell us about the organisation",
      true,
      "settings/general",
      "settings.manage",
      governance,
    ),
    step(
      "verify",
      "Our team verifies it",
      s.status === "ACTIVE",
      "settings/general",
      "settings.manage",
      governance,
    ),
  ];
  if (s.canSponsor) {
    steps.push(
      step(
        "address",
        "Add your registered address and GST state",
        s.buyerAddressComplete === true,
        "settings/tax",
        "settings.ownerFields",
        owner,
      ),
      step(
        "contract",
        "Create a contract",
        s.hasContract,
        "contracts",
        "contracts.manage",
        owner,
      ),
      step(
        "program",
        "Create your first program",
        s.activeProgramCount > 0,
        "programs",
        "programs.manage",
        governance,
      ),
    );
  }
  steps.push(
    step(
      "invite",
      s.canHost && !s.canSponsor ? "Invite your experts" : "Invite people",
      s.memberCount > 1,
      "members?tab=invitations",
      "invitations.manage",
      governance,
    ),
  );
  if (s.canSponsor) {
    steps.push(
      step(
        "assign",
        "Add people to the program",
        s.activeAssignmentCount > 0,
        "programs",
        "programs.assign",
        governance,
      ),
    );
  }
  return steps;
}

/** True once every applicable activation step is done. */
export function isOrgActivated(s: OrgActivationSnapshot, orgId = "_"): boolean {
  return deriveActivationChecklist(s, orgId).every((step) => step.done);
}

const programHref = (base: string, programId: string | null | undefined) =>
  programId ? `${base}/programs/${programId}` : `${base}/programs`;

/** One contract opens its renewal for who can renew, else its own page. */
function contractHref(base: string, id: string | undefined, renews: boolean) {
  if (!id) return `${base}/contracts`;
  return `${base}/contracts/${id}${renews ? "/renew" : ""}`;
}

/**
 * "Needs you": what the viewer should act on now, most urgent first, filtered
 * to pages the viewer can open. Organisation status is not repeated here: the
 * dashboard shell banner owns it on every page.
 */
export function deriveActionCenter(
  s: OrgActivationSnapshot,
  orgId: string,
  viewer: OrgViewer,
  { zone = "Asia/Kolkata", now = new Date() } = {},
): ActionItem[] {
  const base = `/dashboard/organization/${orgId}`;
  const can = (surface: OrgSurface) => hasOrgPermission(viewer, surface);
  const date = (iso: string) => formatInViewerZone(iso, zone, "d MMMM");
  // The server takes no payment or top-up until the organisation is active.
  const active = s.status === "ACTIVE";
  const pays = can("billing.manage") && active;
  let payNote = "";
  if (!can("billing.manage")) payNote = "An owner or finance can";
  else if (s.status === "SUSPENDED") {
    payNote = "Payments are paused while the organisation is suspended.";
  } else if (!active) {
    payNote = "Payments open once the organisation is verified.";
  }
  const whoPays = (verb: string) =>
    payNote === "An owner or finance can" ? `${payNote} ${verb}.` : payNote;
  const items: ActionItem[] = [];

  if (s.pastDueInvoiceCount > 0) {
    const one = s.pastDueInvoiceCount === 1 ? s.overdueInvoice : null;
    let title = `${count(s.pastDueInvoiceCount, "invoice")} ${s.pastDueInvoiceCount === 1 ? "is" : "are"} late`;
    let body = "Bookings can stop while an invoice is unpaid.";
    if (one) {
      const days = Math.max(
        1,
        Math.floor((now.getTime() - Date.parse(one.dueDate)) / DAY_MS),
      );
      title = `Invoice ${one.number} is ${count(days, "day")} late`;
      // An invoice's dates are the supplier's India dates on every screen.
      const due = formatInViewerZone(one.dueDate, OPERATOR_ZONE, "d MMMM");
      body = `${money(one.duePaise)}, due ${due}.`;
    }
    const href = `${base}/billing`;
    items.push({
      key: "past-due-invoices",
      severity: "critical",
      title,
      body: pays ? body : `${body} ${whoPays("pay it")}`,
      ctaLabel: pays ? "Pay it" : "See it",
      ctaHref: one ? `${href}/invoices/${one.id}` : `${href}?tab=invoices`,
    });
  }

  // Strictly below the floor, the same predicate as the wallet-low bell.
  if (
    s.walletBalancePaise !== null &&
    s.walletMinBalancePaise !== null &&
    s.walletBalancePaise < s.walletMinBalancePaise
  ) {
    const body = "Add money so bookings don’t stop when it runs out.";
    items.push({
      key: "wallet-low",
      severity: "warning",
      title: "Your wallet is running low",
      body: pays ? body : `${body} ${whoPays("add it")}`,
      ctaLabel: pays ? "Add money" : "See it",
      ctaHref: `${base}/billing?tab=wallet`,
    });
  }

  const expiring = s.contractExpiringSoonCount ?? 0;
  if (expiring > 0) {
    const contract = s.expiringContract;
    const one = expiring === 1 && contract;
    const renews = can("contracts.manage");
    const onIt = contract?.programCount
      ? `${count(contract.programCount, "program")} ${contract.programCount === 1 ? "is" : "are"} on it. `
      : "";
    items.push({
      key: "contract-expiring",
      severity: "warning",
      title: one
        ? `Your contract ends on ${date(contract.endsAt)}`
        : `${count(expiring, "contract")} end within 30 days`,
      body: `${one ? onIt : ""}${renews ? "Renew it so bookings carry on." : "An owner can renew it."}`,
      ctaLabel: renews ? "Renew" : "See it",
      ctaHref: contractHref(base, one ? contract.id : undefined, renews),
    });
  }

  const capped = s.cappedProgram;
  if (capped && capped.percent >= CAP_NEAR_PERCENT) {
    const days = Math.ceil(
      (Date.parse(capped.periodEnd) - now.getTime()) / DAY_MS,
    );
    let used = `${Math.round(capped.percent)}% used`;
    if (capped.total > 0) {
      used =
        capped.unit === "SESSIONS"
          ? `${capped.used} of ${capped.total} sessions booked`
          : `${money(capped.used)} of ${money(capped.total)} used`;
    }
    items.push({
      key: "credit-pool-near-cap",
      severity: "warning",
      title: `${capped.name} is almost used up`,
      body: days > 0 ? `${used}, and ${count(days, "day")} left.` : `${used}.`,
      ctaLabel: "Open",
      ctaHref: programHref(base, capped.programId),
    });
  }

  const unscheduled = s.unscheduledPaidCount ?? 0;
  if (unscheduled > 0 && can("appointments.unscheduled.read")) {
    const waited = s.unscheduledOldestAt
      ? Math.floor((now.getTime() - Date.parse(s.unscheduledOldestAt)) / DAY_MS)
      : 0;
    const sets = can("appointments.allocate.calendarRead");
    const age =
      waited > 0
        ? `The oldest has waited ${count(waited, "day")}.`
        : "The oldest was asked for today.";
    items.push({
      key: "unscheduled-bookings",
      severity: "warning",
      title: `${count(unscheduled, "paid booking")} ${unscheduled === 1 ? "has" : "have"} no time yet`,
      body: sets ? age : `${age} An owner or maintainer can set the times.`,
      ctaLabel: sets ? "Set times" : "See them",
      ctaHref: `${base}/appointments?tab=unscheduled`,
    });
  }

  const unsent = s.unsentInvitationCount ?? 0;
  if (unsent > 0 && can("invitations.manage") && s.status !== "SUSPENDED") {
    items.push({
      key: "unsent-invitations",
      severity: "warning",
      title: `${count(unsent, "invitation")} ${unsent === 1 ? "wasn’t" : "weren’t"} emailed`,
      body: "Send them again, or copy the link and share it yourself.",
      ctaLabel: "Send",
      ctaHref: `${base}/members?tab=invitations`,
    });
  }

  const suspended = s.suspendedMemberUpcomingCount ?? 0;
  if (suspended > 0 && can("operations.read")) {
    // Suspension keeps these bookings; the organisation decides.
    const decides =
      can("appointments.actForOrg.cancel") && can("members.manage");
    const it = suspended === 1 ? "it" : "them";
    items.push({
      key: "suspended-member-sessions",
      severity: "warning",
      title:
        suspended === 1
          ? "A suspended member still has a session booked"
          : `${suspended} sessions are booked for suspended members`,
      body: decides
        ? `Keep ${it}, cancel ${it} or restore the member.`
        : `An owner or maintainer can cancel ${it} or restore the member.`,
      ctaLabel: "Look",
      ctaHref: `${base}/appointments?tab=everyone&members=suspended`,
    });
  }

  const payouts = s.payoutsAwaitingApproval;
  if (payouts && payouts.count > 0 && can("payouts.approve")) {
    const one = payouts.count === 1;
    items.push({
      key: "payout-approval",
      severity: "warning",
      title: one
        ? "A payout is waiting for approval"
        : `${payouts.count} payouts are waiting for approval`,
      body: one
        ? `${money(payouts.amountPaise)} for ${date(payouts.periodStart)} to ${date(payouts.periodEnd)}.`
        : `${money(payouts.amountPaise)} in total.`,
      ctaLabel: "Review",
      ctaHref: payouts.payoutId
        ? `${base}/payouts/${payouts.payoutId}`
        : `${base}/payouts?state=waiting`,
    });
  }

  const overages = s.pendingOverageCount ?? 0;
  if (overages > 0) {
    const changes = can("programs.manage");
    const beyond = s.pendingOveragePaise ?? 0;
    const amount =
      beyond > 0 ? `${money(beyond)} beyond what the programs cover. ` : "";
    items.push({
      key: "pending-overages",
      severity: "info",
      title: `${count(overages, "session")} went past a program’s limit`,
      body: `${amount}${changes ? "Giving more on the program usually costs less." : "An owner or maintainer can change what it gives."}`,
      ctaLabel: changes ? "Review allocation" : "See programs",
      ctaHref: programHref(base, s.overageProgramId),
    });
  }

  const stuck = s.stuckPayoutCount ?? 0;
  if (stuck > 0) {
    items.push({
      key: "stuck-payouts",
      severity: "info",
      title: `${count(stuck, "payout")} held until payouts are switched on`,
      body: "Sending money isn’t switched on yet. These are held, not failed.",
      ctaLabel: "See payouts",
      ctaHref: `${base}/payouts`,
    });
  }

  const rank: Record<ActionSeverity, number> = {
    critical: 0,
    warning: 1,
    info: 2,
  };
  return items
    .filter((item) => canOpenOrgPage(viewer, item.ctaHref))
    .sort((a, b) => rank[a.severity] - rank[b.severity]);
}
