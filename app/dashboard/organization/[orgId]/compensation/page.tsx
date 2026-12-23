/**
 * /dashboard/organization/[orgId]/compensation — EXPERT's per-org view.
 *
 * The org's RateCard governs WHO gets paid WHAT for sessions hosted via
 * this org's brand. An EXPERT must be able to confirm:
 *   1. Where their share of sessions actually goes — `payoutRecipient`
 *      (`SELF` flows to their personal account; `ORGANIZATION` is
 *      absorbed by the org and they get a cut later via internal split).
 *   2. The exact bps split that applies to them right now — their
 *      membership override, else the org default, else the platform
 *      default (#1851: their own split only, never the card list).
 *   3. Their recent earnings via this org so they can reconcile the
 *      personal earnings dashboard against the org-routed flow.
 *
 * Read-only but for the expert's own exit. Mutations (changing payout
 * arrangement, accepting a new RateCard) live on operator pages — an EXPERT
 * can't self-flip those.
 */

import { redirect } from "next/navigation";
import Link from "next/link";

import { requireOrgAccess } from "@/lib/auth-helpers";
import { deliversForOrg } from "@/lib/dashboard/nav/organization";
import { ENABLE_LIVE_PAYOUTS } from "@/lib/feature-flags";
import { formatCurrencyAmount } from "@/utils/formatting";
import { getMyArrangementData } from "@/lib/data/org-member-arrangement";
import {
  DashboardHeader,
  DashboardContent,
} from "@/components/dashboard/PageScaffold";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { humanizeEnum } from "@/lib/ui/tone";
import { COVERED_PLAN_TYPE_LABEL } from "@/lib/labels/org-labels";
import { AWAITING_ORG_LABEL } from "@/lib/dashboard/hold-copy";

import { LeaveOrganization } from "../LeaveOrganization";
import { OrgScopedEarnings } from "./OrgScopedEarnings";

const PAYOUT_RECIPIENT_LABEL: Record<string, string> = {
  SELF: "You — paid directly",
  ORGANIZATION: "The organisation — they distribute internally",
};

// #777 §D.5 — humanise the raw EarningStatus enum. Payout disbursement is
// gated by ENABLE_LIVE_PAYOUTS, so even a READY earning is "earned, not yet
// paid out" — the note below the table says so honestly.
const EARNING_STATUS_LABEL: Record<string, string> = {
  READY: "Ready to settle",
  HELD: "On hold",
  PENDING: "Pending (hold window)",
  PENDING_TRUST: AWAITING_ORG_LABEL,
  BATCHED: "Processing payout", // #837 — batched, cash not yet disbursed
  PAID: "Paid",
  REFUNDED: "Refunded",
};

// #1851 — says whose split this is; only the expert's own card is read.
const RATE_CARD_SOURCE_COPY: Record<
  "yours" | "orgDefault" | "platformDefault",
  (org: string) => string
> = {
  yours: (org) => `${org} set this split for you.`,
  orgDefault: (org) => `The default split for sessions hosted via ${org}.`,
  platformDefault: (org) =>
    `${org} has no rate card yet, so the platform's default split applies.`,
};

const PAYOUT_RECIPIENT_DESCRIPTION: Record<string, string> = {
  SELF: "Your share of every session hosted via this org flows directly to your personal payout account. Manage that on your personal dashboard.",
  ORGANIZATION:
    "Your share of every session hosted via this org is absorbed by the organisation. They handle the internal distribution to you offline.",
};

export default async function MyArrangementPage({
  params,
  searchParams,
}: {
  params: Promise<{ orgId: string }>;
  searchParams: Promise<{ leaveError?: string | string[] }>;
}) {
  const { orgId } = await params;
  const { leaveError } = await searchParams;
  const access = await requireOrgAccess(orgId, { readOnly: true });
  // Same predicate as the nav item (#1527): the viewer delivers for the org.
  if (access.error || !deliversForOrg(access.member)) {
    redirect(`/dashboard/organization/${orgId}/home`);
  }
  // #1527 — a sponsor-only org hosts nothing: explain instead of a 404.
  if (!access.org.canHost) {
    return (
      <>
        <DashboardHeader title="Compensation" />
        <DashboardContent>
          <EmptyState
            variant="page"
            title="No hosted sessions here"
            description={`${access.org.name} sponsors sessions but doesn't host its own, so there is no compensation to show. Sessions you deliver are in Appointments.`}
            action={
              <Link
                href={`/dashboard/organization/${orgId}/appointments`}
                className="text-sm font-medium underline underline-offset-2"
              >
                Open Appointments
              </Link>
            }
          />
        </DashboardContent>
      </>
    );
  }

  const member = access.member;

  const {
    rateCard,
    scopedRateCards,
    payoutAccount,
    earnings,
    upcomingSessions,
  } = await getMyArrangementData({
    orgId,
    payoutRecipient: member.payoutRecipient,
    expertProfileId: member.expertProfileId,
    rateCardOverrideId: member.rateCardOverrideId,
  });

  // #1166 ORG-7 — the personal appointments page is personal-pinned (ADR 19)
  // and structurally ignores ?orgScope=, so deep-linking there could never
  // show the org-hosted session being joined. The org dashboard's own
  // appointments surface ("mine" scope) has the in-context Join.
  const appointmentsHref = `/dashboard/organization/${orgId}/appointments?scope=mine`;

  return (
    <>
      <DashboardHeader
        title="Compensation"
        description={`How ${access.org.name} compensates you for sessions hosted under their brand.`}
      />
      <DashboardContent>
        {member.expertProfileId && (
          <Section title={`Your earnings under ${access.org.name}`}>
            <OrgScopedEarnings orgId={orgId} orgName={access.org.name} />
          </Section>
        )}

        {/* #754 — upcoming org-hosted sessions */}
        {member.expertProfileId && upcomingSessions.length > 0 && (
          <section>
            <div className="mb-3">
              <h2 className="text-lg font-medium">
                Upcoming sponsored sessions
              </h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Bookings {access.org.name} sponsored for you to host. Personal
                bookings you take from learners outside this org appear on your
                Expert dashboard.
              </p>
            </div>
            <div className="overflow-x-auto rounded-lg border bg-card">
              <table className="w-full min-w-[640px] text-sm">
                <thead className="bg-muted/40 text-left text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium whitespace-nowrap">
                      When
                    </th>
                    <th className="px-4 py-2 font-medium whitespace-nowrap">
                      Learner
                    </th>
                    <th className="px-4 py-2 font-medium whitespace-nowrap">
                      Type
                    </th>
                    <th className="px-4 py-2 font-medium whitespace-nowrap">
                      Status
                    </th>
                    <th className="px-4 py-2 font-medium text-right whitespace-nowrap">
                      Your share
                    </th>
                    <th className="px-4 py-2 font-medium text-right whitespace-nowrap">
                      Join
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {upcomingSessions.map((s) => (
                    <tr key={s.id} className="border-t">
                      <td className="px-4 py-2">
                        {s.startsAt.toLocaleString("en-IN", {
                          timeZone: "Asia/Kolkata", // RSC renders in UTC otherwise
                          day: "2-digit",
                          month: "short",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </td>
                      <td className="px-4 py-2">{s.learner}</td>
                      <td className="px-4 py-2">{humanizeEnum(s.type)}</td>
                      <td className="px-4 py-2 text-xs">
                        {humanizeEnum(s.status)}
                      </td>
                      <td className="px-4 py-2 text-right text-xs">
                        {/* Maps the earning to its session when one exists (#754).
                          Pre-payment sessions show "—". */}
                        {s.earning
                          ? formatCurrencyAmount(
                              s.earning.expertSharePaise,
                              "INR",
                            )
                          : "—"}
                      </td>
                      <td className="px-4 py-2 text-right">
                        {/* Real join lives on the org appointments page (it
                          mounts the Stream client). Gate the link to the
                          10-min window. */}
                        {s.joinable ? (
                          <Link
                            href={appointmentsHref}
                            className="inline-flex rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground"
                          >
                            Join now
                          </Link>
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            Not yet
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              Sessions you host under {access.org.name}. Join from this
              dashboard&apos;s{" "}
              <Link href={appointmentsHref} className="underline text-primary">
                appointments page
              </Link>{" "}
              when the room opens.
            </p>
          </section>
        )}

        {/* Payout arrangement */}
        <section className="rounded-lg border bg-card p-5">
          <div className="flex items-start justify-between">
            <div>
              <h2 className="font-medium">Payout arrangement</h2>
              <p className="mt-1 text-sm">
                {PAYOUT_RECIPIENT_LABEL[member.payoutRecipient] ??
                  member.payoutRecipient}
              </p>
              <p className="mt-2 text-sm text-muted-foreground">
                {PAYOUT_RECIPIENT_DESCRIPTION[member.payoutRecipient]}
              </p>
            </div>
            <StatusBadge
              label={
                member.payoutRecipient === "SELF"
                  ? "Paid to you"
                  : "Paid to the organization"
              }
              tone="neutral"
            />
          </div>

          {member.payoutRecipient === "ORGANIZATION" && payoutAccount && (
            <div className="mt-4 rounded-md border-l-2 border-primary bg-muted/40 p-3 text-sm">
              <p className="font-medium">Organisation payout account</p>
              <p className="mt-1 text-muted-foreground">
                {payoutAccount.bankName} · ••••
                {payoutAccount.accountNumberLast4} · status:{" "}
                {humanizeEnum(payoutAccount.status)}
              </p>
            </div>
          )}

          {member.payoutRecipient === "SELF" && (
            <p className="mt-4 text-xs text-muted-foreground">
              Manage your personal payout account from{" "}
              <Link href="/dashboard" className="underline text-primary">
                your personal dashboard
              </Link>
              .
            </p>
          )}
        </section>

        {/* The split that applies to this expert (#777 §D.16, #1851). */}
        <section className="rounded-lg border bg-card p-5">
          <div className="flex items-center justify-between">
            <h2 className="font-medium">Revenue split</h2>
            <StatusBadge label="In effect" tone="success" />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {RATE_CARD_SOURCE_COPY[rateCard.source](access.org.name)}
            {rateCard.effectiveFrom &&
              ` In effect since ${rateCard.effectiveFrom.toLocaleDateString(
                "en-IN",
                {
                  timeZone: "Asia/Kolkata",
                  day: "2-digit",
                  month: "short",
                  year: "numeric",
                },
              )}.`}
          </p>
          <div className="mt-4 grid grid-cols-1 sm:grid-cols-3 gap-3 text-center">
            <SplitCard label="Platform" bps={rateCard.platformBps} />
            <SplitCard label="Organisation" bps={rateCard.orgBps} />
            <SplitCard label="Your share" bps={rateCard.expertBps} emphasised />
          </div>
          {member.payoutRecipient === "ORGANIZATION" && (
            <p className="mt-3 text-xs text-muted-foreground">
              Your share is paid to {access.org.name}, which distributes it to
              you, as the payout arrangement above explains.
            </p>
          )}
          <p className="mt-3 text-xs text-muted-foreground">
            Illustration on a ₹1,000 session: platform takes{" "}
            {formatCurrencyAmount(Math.round(rateCard.platformBps * 10), "INR")}
            , the organisation takes{" "}
            {formatCurrencyAmount(Math.round(rateCard.orgBps * 10), "INR")},
            your share is{" "}
            {formatCurrencyAmount(Math.round(rateCard.expertBps * 10), "INR")}.
          </p>
        </section>

        {scopedRateCards.length > 0 && (
          <section className="rounded-lg border bg-card p-5">
            <h2 className="font-medium">Other splits that can apply</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              {access.org.name} has also set splits for a contract, a type of
              plan or a single plan. The split used for a booking depends on its
              scope; the split above applies when none of these does.
            </p>
            <ul className="mt-3 divide-y text-sm">
              {scopedRateCards.map((card) => (
                <li
                  key={card.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <span>{scopedCardLabel(card)}</span>
                  <span className="text-xs text-muted-foreground">
                    Platform {bpsPercent(card.platformBps)} · Organisation{" "}
                    {bpsPercent(card.orgBps)} · Your share{" "}
                    {bpsPercent(card.expertBps)}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Recent earnings */}
        {earnings.length > 0 && (
          <section>
            <div className="mb-3">
              <h2 className="text-lg font-medium">Recent panel earnings</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Your share from every session hosted under {access.org.name}'s
                panel — includes both org-sponsored bookings and direct/personal
                bookings learners made with you (per the rate-card panel cut).
              </p>
            </div>
            <div className="overflow-x-auto rounded-lg border bg-card">
              <table className="w-full min-w-[720px] text-sm">
                <thead className="bg-muted/40 text-left text-xs uppercase text-muted-foreground">
                  <tr>
                    <th className="px-4 py-2 font-medium whitespace-nowrap">
                      When
                    </th>
                    <th className="px-4 py-2 font-medium whitespace-nowrap">
                      Type
                    </th>
                    <th className="px-4 py-2 font-medium whitespace-nowrap">
                      Source
                    </th>
                    <th className="px-4 py-2 font-medium text-right whitespace-nowrap">
                      Gross
                    </th>
                    <th className="px-4 py-2 font-medium text-right whitespace-nowrap">
                      Your share
                    </th>
                    <th className="px-4 py-2 font-medium whitespace-nowrap">
                      Status
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {earnings.map((e) => {
                    const isSponsored =
                      e.payment.appointment?.organizationId === orgId;
                    return (
                      <tr key={e.id} className="border-t">
                        <td className="px-4 py-2 whitespace-nowrap">
                          {e.payment.createdAt.toLocaleDateString("en-IN", {
                            timeZone: "Asia/Kolkata",
                            day: "2-digit",
                            month: "short",
                            year: "numeric",
                          })}
                        </td>
                        <td className="px-4 py-2 whitespace-nowrap">
                          {humanizeEnum(
                            e.payment.appointment?.appointmentType,
                          ) || "—"}
                        </td>
                        <td className="px-4 py-2">
                          {isSponsored ? (
                            <StatusBadge
                              label="Sponsored"
                              tone="neutral"
                              size="sm"
                            />
                          ) : (
                            <span className="text-xs text-muted-foreground">
                              Direct booking
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2 text-right whitespace-nowrap">
                          {formatCurrencyAmount(e.grossAmountPaise, "INR")}
                        </td>
                        <td className="px-4 py-2 text-right whitespace-nowrap">
                          {formatCurrencyAmount(e.expertSharePaise, "INR")}
                        </td>
                        <td className="px-4 py-2 text-xs whitespace-nowrap">
                          {EARNING_STATUS_LABEL[e.status] ??
                            humanizeEnum(e.status)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {/* #777 §D.5 — honest "earned, not yet paid out" note while the
              disbursement pipeline is gated. */}
            {!ENABLE_LIVE_PAYOUTS && (
              <p className="mt-2 text-xs text-amber-700">
                Earned — payout pending platform enablement. Your share is
                accrued and reconcilable above; cash disbursement switches on
                once live payouts are enabled for the platform.
              </p>
            )}
            {member.payoutRecipient === "ORGANIZATION" && (
              <p className="mt-2 text-xs text-muted-foreground">
                Your share figures above show the expert cut per the rate card.
                Because your payout is routed to the organisation, the actual
                cash flow to you happens internally — confirm with your org
                administrator.
              </p>
            )}
          </section>
        )}

        {!member.expertProfileId && (
          <div className="rounded-lg border bg-muted/40 p-4 text-sm">
            You don't have an expert profile yet. Once you create one on your
            personal dashboard, sessions you host under this org will show up
            here.
          </div>
        )}

        <LeaveOrganization
          org={access.org}
          page="compensation"
          leaveError={leaveError}
        />
      </DashboardContent>
    </>
  );
}

type ScopedRateCard = Awaited<
  ReturnType<typeof getMyArrangementData>
>["scopedRateCards"][number];

const bpsPercent = (bps: number) =>
  `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%`;

function planScopeLabel(
  planType: ScopedRateCard["planType"],
  planSpecific: boolean,
  planTitle: string | null,
): string {
  const type = planType ? COVERED_PLAN_TYPE_LABEL[planType] : "";
  if (planSpecific) return `${type} plan: ${planTitle ?? "a specific plan"}`;
  return `All ${type.toLowerCase()} plans`;
}

function scopedCardLabel(card: ScopedRateCard): string {
  if (card.scope === "contract") {
    const contract = `Contract effective ${card.contractEffectiveFrom.toLocaleDateString(
      "en-IN",
      {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        year: "numeric",
      },
    )}`;
    return card.planType || card.planSpecific
      ? `${contract}, ${planScopeLabel(card.planType, card.planSpecific, card.planTitle)}`
      : contract;
  }
  return planScopeLabel(card.planType, card.scope === "plan", card.planTitle);
}

function SplitCard({
  label,
  bps,
  emphasised,
}: {
  label: string;
  bps: number;
  emphasised?: boolean;
}) {
  const pct = (bps / 100).toFixed(bps % 100 === 0 ? 0 : 1);
  return (
    <div
      className={
        "rounded-md border p-4 " +
        (emphasised ? "border-primary bg-primary/5" : "border-border bg-card")
      }
    >
      <p className="text-2xl font-semibold">{pct}%</p>
      <p className="text-xs text-muted-foreground mt-1">{label}</p>
    </div>
  );
}
