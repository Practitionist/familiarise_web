/**
 * My program: what the organisation covers for this member, what is left, and
 * the sessions counted against it. Money owed is read fresh on every request.
 */
import Link from "next/link";
import { redirect } from "next/navigation";

import { EmptyState } from "@/components/dashboard/EmptyState";
import { Note } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { KeyValueList } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { UsageMeter } from "@/components/dashboard/UsageMeter";
import { Button } from "@/components/ui/button";
import { requireOrgAccess } from "@/lib/auth-helpers";
import { hasOrgPermission } from "@/lib/auth/org-permissions";
import { getOrgMemberCatalog } from "@/lib/data/org-member-catalog";
import { getMyProgramData } from "@/lib/data/org-member-program";
import { daysUntil, longDay, rupees } from "@/lib/dashboard/org-commerce/days";
import { splitUse } from "@/lib/enterprise/program-usage";
import { SESSION_TYPE_LABEL } from "@/lib/labels/org-labels";

import { LeaveOrganization } from "../LeaveOrganization";
import {
  coversWords,
  sentenceCase,
  STATE,
  usedOutOf,
} from "../programs/program-words";

type Data = Awaited<ReturnType<typeof getMyProgramData>>;
type Place = Data["assignments"][number];
type Use = Data["utilizations"][number];

/** Plan family to its public detail page. */
const CATALOG_PATH: Record<string, string> = {
  CONSULTATION: "consultations",
  MENTORSHIP: "mentorships",
  WEBINAR: "webinars",
  CLASS: "classes",
};

const iso = (day: Date | string) => new Date(day).toISOString();

function titleOf(use: Use): string {
  const a = use.payment.appointment;
  return (
    a?.consultation?.consultationPlan.title ??
    a?.mentorship?.mentorshipPlan.title ??
    a?.webinar?.webinarPlan.title ??
    a?.class?.classPlan.title ??
    (a ? SESSION_TYPE_LABEL[a.appointmentType] : "Session")
  );
}

function runsOut(behaviour: string, orgName: string): string {
  if (behaviour === "CHARGE_ORG") return `${orgName} pays for extra sessions`;
  if (behaviour === "CHARGE_MEMBER") return "You pay for extra sessions";
  return "Booking stops until it starts again";
}

function PlacePanel({
  place,
  uses,
  orgName,
}: Readonly<{ place: Place; uses: Use[]; orgName: string }>) {
  const { program } = place;
  // A pool is metered in money, a licensed place in sessions.
  const pool = program.type === "CREDIT_POOL";
  const config = pool ? program.creditPoolConfig : program.licensedSeatConfig;
  const total = pool
    ? (program.creditPoolConfig?.creditBudgetPaise ?? null)
    : (program.licensedSeatConfig?.coveredEngagementsPerCycle ?? null);
  const used = pool ? Number(place.consumedPaise) : place.engagementsUsed;
  const { included, extra } = splitUse(used, total);
  const [state, tone] = STATE[program.status];
  const left = daysUntil(iso(place.periodEnd));
  return (
    <Panel
      title={program.name}
      action={<StatusBadge label={state} tone={tone} />}
    >
      <div className="space-y-4 p-4 sm:p-5">
        <div className="[&>span]:sm:w-full">
          <UsageMeter
            used={included}
            total={total}
            label={`${usedOutOf(pool ? "RUPEES" : "SESSIONS", included, total, extra)} used`}
          />
        </div>
        <KeyValueList
          items={[
            {
              label: "Covers",
              value: sentenceCase(coversWords(program.coveredPlanTypes)),
            },
            {
              label: "This period ends",
              value: `${longDay(iso(place.periodEnd))}${left > 0 ? `, in ${left === 1 ? "1 day" : `${left} days`}` : ""}`,
            },
            ...(config && total !== null
              ? [
                  program.contract.billingAccount.fundingSource === "PERSONAL"
                    ? {
                        label: "Who pays",
                        value:
                          "You pay for your own bookings, so none are counted here",
                      }
                    : {
                        label: "When it runs out",
                        value: runsOut(config.overageBehavior, orgName),
                      },
                ]
              : []),
          ]}
        />
      </div>
      {uses.length > 0 && (
        <PanelRows className="border-t border-border">
          {uses.map((use) => (
            <PanelRow
              key={use.id}
              title={titleOf(use)}
              detail={[
                `Booked ${longDay(iso(use.createdAt))}`,
                use.wasOverage ? "an extra session" : null,
                use.reversedAt ? "given back" : null,
              ]
                .filter(Boolean)
                .join(" · ")}
              status={
                <span className="text-sm font-semibold tabular-nums">
                  {rupees(use.priceAtBookingPaise)}
                </span>
              }
            />
          ))}
        </PanelRows>
      )}
    </Panel>
  );
}

export default async function MyProgramPage({
  params,
}: Readonly<{ params: Promise<{ orgId: string }> }>) {
  const { orgId } = await params;
  const access = await requireOrgAccess(orgId, { readOnly: true });
  // Same grant as the menu item: the sponsored member's own page.
  if (access.error || !hasOrgPermission(access.member, "myProgram.read")) {
    redirect(`/dashboard/organization/${orgId}/home`);
  }
  const { org, member } = access;
  const header = (action?: React.ReactNode) => (
    <DashboardHeader
      title="My program"
      description={`What ${org.name} covers for you.`}
      actions={action}
    />
  );
  const leave = (
    <LeaveOrganization
      orgId={org.id}
      name={org.name}
      effect="You lose your places on programs today. Sessions you finished and your receipts stay with you."
    />
  );
  if (!org.canSponsor) {
    return (
      <>
        {header()}
        <DashboardContent>
          <Panel>
            <EmptyState
              className="px-5"
              title="No sponsored programs here"
              description={`${org.name} doesn’t pay for sessions, so there is no program to show. Sessions you attend under it are in Appointments.`}
              action={
                <Link
                  href={`/dashboard/organization/${orgId}/appointments`}
                  className="text-sm font-medium underline underline-offset-4"
                >
                  Open Appointments
                </Link>
              }
            />
          </Panel>
          {leave}
        </DashboardContent>
      </>
    );
  }

  const [data, catalog] = await Promise.all([
    getMyProgramData({
      orgId,
      orgMembershipId: member.id,
      userId: member.userId,
    }),
    // Members-only offerings have no other place a member can find them.
    getOrgMemberCatalog(orgId),
  ]);
  const { assignments, utilizations, outstandingOveragePaise } = data;
  const first = assignments[0]?.program.id;

  return (
    <>
      {header(
        <Button asChild variant="outline" className="min-h-10">
          <Link
            href={
              first ? `/explore/experts?program=${first}` : "/explore/experts"
            }
          >
            {first ? "Find a covered expert" : "Find an expert"}
          </Link>
        </Button>,
      )}
      <DashboardContent>
        {outstandingOveragePaise > 0 && (
          <Note
            action={
              <Button asChild variant="outline" className="min-h-10">
                <Link href="/dashboard/overage">Pay it</Link>
              </Button>
            }
          >
            <strong className="font-semibold">
              You owe {rupees(outstandingOveragePaise)} for extra sessions.
            </strong>{" "}
            Pay it to keep booking on your program.
          </Note>
        )}

        {assignments.length === 0 ? (
          <Panel>
            <EmptyState
              className="px-5"
              title="You’re not on a program yet"
              description={`When someone at ${org.name} adds you to one, you’ll see what it covers and what’s left.`}
            />
          </Panel>
        ) : (
          assignments.map((place) => (
            <PlacePanel
              key={place.id}
              place={place}
              orgName={org.name}
              uses={utilizations.filter(
                (u) => u.programAssignmentId === place.id,
              )}
            />
          ))
        )}

        {catalog.length > 0 && (
          <Panel title="Made for members" id="org-catalog">
            <PanelRows>
              {catalog.map((plan) => (
                <PanelRow
                  key={`${plan.planType}-${plan.id}`}
                  title={plan.title}
                  detail={[
                    sentenceCase(plan.planType.toLowerCase()),
                    rupees(Number(plan.pricePaise)),
                    plan.isMembersOnly ? "members only" : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  actions={
                    <Button asChild variant="outline" className="min-h-10">
                      <Link
                        href={`/explore/programs/plans/${CATALOG_PATH[plan.planType]}/${plan.id}`}
                        aria-label={`View ${plan.title}`}
                      >
                        View
                      </Link>
                    </Button>
                  }
                />
              ))}
            </PanelRows>
          </Panel>
        )}

        {data.eligiblePrograms.length > 0 && (
          <Panel title="Other programs here">
            <PanelRows>
              {data.eligiblePrograms.map((p) => (
                <PanelRow
                  key={p.id}
                  title={p.name}
                  detail="Ask an owner or manager to add you."
                />
              ))}
            </PanelRows>
          </Panel>
        )}

        <p className="text-[13px] leading-5 text-muted-foreground">
          Your session recordings, chat messages, session notes, and individual
          ratings remain strictly private between you and your expert.{" "}
          {org.name} administrators can see your program seat assignment,
          session count and attendance status, and sponsor or reimbursement
          ledger entries, as described in our{" "}
          <Link href="/privacy" className="underline underline-offset-2">
            Privacy Notice
          </Link>
          .
        </p>
        {leave}
      </DashboardContent>
    </>
  );
}
